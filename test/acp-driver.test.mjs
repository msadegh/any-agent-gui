import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../server/lib/config.mjs";
import { UiStore } from "../server/lib/ui-store.mjs";
import { SessionManager } from "../server/lib/session-manager.mjs";
import { createAgentRegistry } from "../server/lib/agents.mjs";
import { createAgentRoutes } from "../server/lib/agent-routes.mjs";
import { UnsupportedError } from "../server/lib/drivers/agent-session.mjs";
import { applyMessage, createConversation, loadHistory } from "../web/js/chat/reducer.js";

const fakeAcpScript = fileURLToPath(new URL("./fixtures/fake-acp-agent.mjs", import.meta.url));
const makeTmp = () => mkdtempSync(join(tmpdir(), "any-agent-gui-acp-"));
const RM_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 };

function stubClaudeDriver() {
  const fn = () => ({
    capabilities: { claudeOnly: true, rename: true, delete: true, fork: true },
    createSession: () => { throw new Error("not used"); },
    listSessions: async () => [],
    history: async () => [],
    info: async () => null,
    catalog: async ({ cwd }) => ({ models: [], cwd, agentId: "claude", capabilities: { claudeOnly: true } }),
    test: async () => ({ ok: true, version: "claude-stub" }),
    shutdown: async () => {},
  });
  fn.inProcess = true;
  return fn;
}

async function waitFor(predicate, { timeoutMs = 4000, stepMs = 15 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return predicate();
}

function readAgentState(stateFile) {
  return JSON.parse(readFileSync(stateFile, "utf8"));
}

async function setupAcpHarness({
  agentFlags = [],
  agentOptions = {},
  initialState = null,
  agentIdleMinutes = 15,
} = {}) {
  const dir = makeTmp();
  const projectA = join(dir, "project-a");
  const projectB = join(dir, "project-b");
  mkdirSync(projectA, { recursive: true });
  mkdirSync(projectB, { recursive: true });

  const stateFile = join(dir, "acp-state.json");
  if (initialState) {
    writeFileSync(stateFile, JSON.stringify(initialState, null, 2));
  }

  const cfgFile = join(dir, "any-agent-gui.config.json");
  writeFileSync(cfgFile, JSON.stringify({
    defaultAgent: "antigravity",
    agentIdleMinutes,
    agents: {
      antigravity: {
        driver: "acp",
        label: "Antigravity",
        command: process.execPath,
        args: [fakeAcpScript, "--acp-agent", `--state-file=${stateFile}`, ...agentFlags],
        options: agentOptions,
      },
    },
  }));

  const config = loadConfig({ argv: ["--config", cfgFile], env: { PATH: "" }, home: dir, cwd: projectA });
  const store = await new UiStore(join(dir, "ui-state.json")).load();
  const manager = new SessionManager(config, { prefs: () => store.data.prefs });
  clearInterval(manager.reaper);

  const agents = createAgentRegistry(config, {
    store,
    manager,
    drivers: { claude: stubClaudeDriver() },
  });
  manager.agents = agents;

  const routes = createAgentRoutes({
    config,
    agents,
    manager,
    store,
    listTimeoutMs: 4000,
    listCacheMs: 0,
    catalogCacheMs: 0,
  });

  return {
    dir,
    projectA,
    projectB,
    stateFile,
    config,
    store,
    manager,
    agents,
    routes,
    cleanup: async () => {
      await Promise.allSettled([...manager.sessions.values()].map((s) => s.close()));
      manager.closeAll();
      await agents.shutdown();
      await store.writing;
      rmSync(dir, RM_OPTS);
    },
  };
}

function summarizeConv(conv) {
  return conv.items
    .filter((item) => item.kind !== "result")
    .map((item) => {
      if (item.kind === "user") {
        return { kind: "user", text: item.text, imageCount: (item.images || []).length };
      }
      if (item.kind === "assistant") {
        return {
          kind: "assistant",
          blocks: item.blocks.map((b) => {
            if (b.type === "tool") {
              const t = conv.tools.get(b.toolUseId);
              return {
                type: "tool",
                name: t.name,
                input: t.input,
                status: t.status,
                resultText: t.result?.text ?? "",
              };
            }
            return { type: b.type, text: b.text, streaming: Boolean(b.streaming) };
          }),
        };
      }
      return { kind: item.kind, text: item.text };
    });
}

test("acp: lazy process start, initialize handshake, streamed thinking + reply, title update, usage and contextUsage", async (t) => {
  const h = await setupAcpHarness();
  t.after(h.cleanup);

  // Creating a draft session must NOT spawn the ACP child process yet.
  const created = await h.routes.createSession({ cwd: h.projectA, meta: { agentId: "antigravity" } });
  assert.equal(created.agentId, "antigravity");
  assert.equal(created.driver, "acp");
  assert.throws(() => readAgentState(h.stateFile), "no child process spawned before first use");

  const testRes = await h.routes.testAgent("antigravity");
  assert.equal(testRes.ok, true);
  assert.equal(testRes.version, "Example ACP Server 1.5.30");

  const live = h.manager.get(created.id);
  const conv = createConversation(created.id);
  const rawEvents = [];
  live.on("event", ({ msg }) => {
    rawEvents.push(msg);
    applyMessage(conv, msg);
  });

  await live.sendUser({ text: "stream-reply" });
  await live.turnDone;

  const state = readAgentState(h.stateFile);
  assert.equal(state.spawnCount, 1, "one shared child process reused across test() and session");
  assert.equal(state.authViolation, false, "never called authenticate or logout");
  const initCall = state.calls.find((c) => c.method === "initialize");
  assert.deepEqual(initCall.params.clientCapabilities, {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
    elicitation: { form: {} },
  });

  assert.ok(live.nativeId?.startsWith("sess-acp-"), "nativeId recorded from session/new");
  assert.equal(h.store.sessionMeta(created.id).nativeId, live.nativeId);
  assert.equal(live.meta.title, "Example Streamed Conversation");
  assert.ok(rawEvents.some((m) => m.type === "stream_event"), "emitted live stream_events");

  assert.equal(conv.state, "idle");
  const assistant = conv.items.find((i) => i.kind === "assistant");
  assert.equal(assistant.streaming, false);
  assert.deepEqual(
    assistant.blocks.map((b) => ({ type: b.type, text: b.text, streaming: b.streaming })),
    [
      { type: "thinking", text: "Analyzing request... Formulating answer.", streaming: false },
      { type: "text", text: "سلام! Here is the streamed reply.", streaming: false },
    ],
  );

  const resItem = conv.items.at(-1);
  assert.equal(resItem.kind, "result");
  assert.equal(resItem.isError, false);
  assert.equal(resItem.cost, null);
  assert.equal(resItem.usage.input_tokens, 420);
  assert.equal(resItem.usage.output_tokens, 55);
  assert.equal(resItem.usage.cache_read_input_tokens, 100);

  const ctx = await live.control("context");
  assert.equal(ctx.totalTokens, 2048);
  assert.equal(ctx.maxTokens, 1_048_576);
  assert.equal(Array.isArray(ctx.categories), true);
  assert.equal(ctx.apiUsage.input_tokens, 420);

  const usageInfo = await live.control("usage");
  assert.equal(usageInfo.rate_limits_available, false);
  assert.equal(usageInfo.session.model_usage["gemini-4-neon"].inputTokens, 420);
});

test("acp: tool call + approvals (allow, emulated allow-always, deny) and session/load history replay equivalence", async (t) => {
  const h = await setupAcpHarness();
  t.after(h.cleanup);

  // 1. Live session with Write + Bash approval answered allow + Always allow (emulated for session).
  const created = await h.routes.createSession({ cwd: h.projectA, meta: { agentId: "antigravity" } });
  const live = h.manager.get(created.id);
  const liveConv = createConversation(created.id);
  const seenRequests = [];
  live.on("event", ({ msg }) => {
    applyMessage(liveConv, msg);
    if (msg.type === "wh_request") seenRequests.push(msg.request);
  });

  await live.sendUser({ text: "run-workflow-turn first" });
  const req1 = await waitFor(() => seenRequests[0]);
  assert.ok(req1, "emitted permission wh_request");
  assert.equal(req1.kind, "permission");
  assert.equal(req1.toolName, "Bash");
  assert.equal(req1.input.command, "cat hello.txt");
  assert.equal(live.state, "requires_action");
  assert.equal(liveConv.state, "requires_action");
  assert.equal(liveConv.tools.get(req1.toolUseID).awaiting, req1.id);

  // Answer with Always allow (emulated by AgentSession since agent only offers allow_once / reject_once).
  live.respond(req1.id, {
    behavior: "allow",
    updatedPermissions: req1.suggestions,
  });
  await live.turnDone;

  const writeTool = [...liveConv.tools.values()].find((tool) => tool.name === "Write");
  assert.equal(writeTool.status, "done");
  assert.equal(writeTool.input.content, "hello\n");

  const bashTool1 = liveConv.tools.get(req1.toolUseID);
  assert.equal(bashTool1.name, "Bash");
  assert.equal(bashTool1.status, "done");
  assert.equal(bashTool1.result.text, "hello\n", "stripped PTY exit header and normalised CRLF");
  assert.equal(bashTool1.result.isError, false);

  // 2. Second `run-workflow-turn` in the same session auto-approves without prompting the user again.
  await live.sendUser({ text: "run-workflow-turn second" });
  await live.turnDone;
  assert.equal(seenRequests.length, 1, "emulated always-allow auto-answered second Bash approval");

  // Verify loadConversation overlap (history + live.buffer) produces no duplicate bubbles while session is still in memory.
  const whileLiveSnap = await h.routes.getSession(created.id, { cwd: h.projectA });
  assert.equal(whileLiveSnap.history.some((m) => m.type === "stream_event"), false);
  const overlapConv = createConversation(created.id);
  loadHistory(overlapConv, whileLiveSnap.history);
  for (const entry of whileLiveSnap.buffer) {
    if (entry.msg.type === "stream_event") continue;
    applyMessage(overlapConv, entry.msg, { live: true });
  }
  assert.deepEqual(summarizeConv(overlapConv), summarizeConv(liveConv));

  // 3. Shut down the process and reload via `session/load` in a fresh ACP child process.
  const nativeId = live.nativeId;
  h.manager.remove(created.id);
  await h.agents.shutdown();

  const reloadedSnap = await h.routes.getSession(created.id, { cwd: h.projectA });
  assert.equal(reloadedSnap.meta.nativeId, nativeId);
  assert.equal(reloadedSnap.history.some((m) => m.type === "stream_event"), false, "no stream_events in history");
  const histConv = createConversation(created.id);
  loadHistory(histConv, reloadedSnap.history);
  assert.deepEqual(summarizeConv(histConv), summarizeConv(liveConv), "loaded session matches live conversation");

  // 4. Separate session testing explicit `allow` (once) and `deny`.
  const denyCreated = await h.routes.createSession({ cwd: h.projectA, meta: { agentId: "antigravity" } });
  const denyLive = h.manager.get(denyCreated.id);
  const denyConv = createConversation(denyCreated.id);
  let denyReq = null;
  denyLive.on("event", ({ msg }) => {
    applyMessage(denyConv, msg);
    if (msg.type === "wh_request") denyReq = msg.request;
  });

  // First allow once (without updatedPermissions), so the next turn still asks!
  await denyLive.sendUser({ text: "run-workflow-turn allow-once" });
  await waitFor(() => denyReq);
  denyLive.respond(denyReq.id, { behavior: "allow" });
  await denyLive.turnDone;
  assert.equal(denyConv.tools.get(denyReq.toolUseID).status, "done");

  // Next turn asks again because the first answer was allow-once; now answer deny.
  denyReq = null;
  await denyLive.sendUser({ text: "run-workflow-turn deny-now" });
  await waitFor(() => denyReq);
  denyLive.respond(denyReq.id, { behavior: "deny", message: "Do not inspect that file" });
  await denyLive.turnDone;

  const deniedTool = denyConv.tools.get(denyReq.toolUseID);
  assert.equal(deniedTool.status, "denied");
  assert.equal(denyConv.state, "idle");

  const agentState = readAgentState(h.stateFile);
  assert.deepEqual(agentState.permissionOutcomes.at(-1), { outcome: "selected", optionId: "deny" });
});

test("acp: tool mapping (Read, targeted Edit/MultiEdit, WebSearch, TodoWrite, generic kinds), attachments, elicitation and between-prompt updates", async (t) => {
  const h = await setupAcpHarness();
  t.after(h.cleanup);

  const created = await h.routes.createSession({ cwd: h.projectA, meta: { agentId: "antigravity" } });
  const live = h.manager.get(created.id);
  const conv = createConversation(created.id);
  let pendingReq = null;
  live.on("event", ({ msg }) => {
    applyMessage(conv, msg);
    if (msg.type === "wh_request") pendingReq = msg.request;
  });

  // 1. All tool mappings.
  await live.sendUser({ text: "all-tools-turn" });
  await live.turnDone;

  assert.deepEqual(conv.todos, [
    { content: "Inspect module", activeForm: "Inspect module", status: "completed" },
    { content: "Apply targeted edit", activeForm: "Apply targeted edit", status: "in_progress" },
    { content: "Verify output", activeForm: "Verify output", status: "pending" },
  ]);

  const readTool = conv.tools.get("call_read_1");
  assert.equal(readTool.name, "Read");
  assert.equal(readTool.input.offset, 10);
  assert.equal(readTool.input.limit, 10);

  const singleEdit = conv.tools.get("call_edit_single");
  assert.equal(singleEdit.name, "Edit");
  assert.equal(singleEdit.input.old_string, 'const value = "old";', "targeted Target string used instead of whole-file diff");
  assert.equal(singleEdit.input.new_string, 'const value = "new";');

  const multiEdit = conv.tools.get("call_edit_multi");
  assert.equal(multiEdit.name, "MultiEdit");
  assert.deepEqual(multiEdit.input.edits, [
    { old_string: "a = 1", new_string: "a = 2" },
    { old_string: "b = 3", new_string: "b = 4" },
  ]);

  assert.equal(conv.tools.get("call_web_1").name, "WebSearch");
  assert.equal(conv.tools.get("call_web_1").input.query, "Agent Client Protocol v1");
  assert.equal(conv.tools.get("call_task_1").name, "manage_task");
  assert.equal(conv.tools.get("call_generic_search").name, "Grep");
  assert.equal(conv.tools.get("call_generic_search").input.pattern, "TODO");
  assert.equal(conv.tools.get("call_generic_fetch").name, "WebFetch");
  assert.equal(conv.tools.get("call_generic_fetch").input.url, "https://example.com/docs");
  assert.equal(conv.tools.get("call_failed_cmd").name, "Bash");
  assert.equal(conv.tools.get("call_failed_cmd").status, "error");
  assert.equal(conv.tools.get("call_failed_cmd").result.text, "boom\n");
  assert.equal(conv.tools.get("call_generic_write").name, "Write");
  assert.equal(conv.tools.get("call_generic_write").input.content, "created\n");
  assert.equal(conv.tools.get("call_generic_edit").name, "Edit");
  assert.equal(conv.tools.get("call_generic_edit").input.old_string, "before\n");
  assert.equal(conv.tools.get("call_generic_edit").input.new_string, "after\n");

  // 2. Prompt blocks: image + attached text file as embedded `resource` + text (without `<file>` wrapper in text).
  const pngBase64 = Buffer.from("fake-png-bytes").toString("base64");
  const noteBase64 = Buffer.from("line one\nline two").toString("base64");
  await live.sendUser({
    text: "check-blocks",
    images: [
      { mediaType: "image/png", name: "shot.png", data: pngBase64 },
      { mediaType: "text/plain", name: "notes.txt", data: noteBase64 },
    ],
  });
  await live.turnDone;

  const blockAssistant = conv.items.filter((i) => i.kind === "assistant").at(-1);
  const receivedBlocks = JSON.parse(blockAssistant.blocks[0].text);
  assert.equal(receivedBlocks.length, 3);
  assert.equal(receivedBlocks[0].type, "image");
  assert.equal(receivedBlocks[0].mimeType, "image/png");
  assert.equal(receivedBlocks[0].hasData, true);
  assert.equal(receivedBlocks[1].type, "resource");
  assert.equal(receivedBlocks[1].mimeType, "text/plain");
  assert.equal(receivedBlocks[1].resourceText, "line one\nline two");
  assert.match(receivedBlocks[1].uri, /^file:\/\/\/.*notes\.txt$/);
  assert.equal(receivedBlocks[2].type, "text");
  assert.equal(receivedBlocks[2].text, "check-blocks");

  // 3. Elicitation form (`elicitation/create` -> `kind: "elicitation"`).
  pendingReq = null;
  await live.sendUser({ text: "ask-elicitation" });
  const elicitReq = await waitFor(() => pendingReq);
  assert.equal(elicitReq.kind, "elicitation");
  assert.equal(elicitReq.mode, "form");
  assert.equal(elicitReq.message, "Choose target environment");
  live.respond(elicitReq.id, { action: "accept", content: { env: "staging" } });
  await live.turnDone;
  assert.equal(conv.items.filter((i) => i.kind === "assistant").at(-1).blocks[0].text, "Selected: staging");

  // 4. Between-prompts background wakeup and permission request after a prompt turn has already finished.
  pendingReq = null;
  await live.sendUser({ text: "schedule-background-wakeup" });
  await live.turnDone;
  assert.equal(live.state, "idle");

  const bgReq = await waitFor(() => pendingReq);
  assert.ok(bgReq, "received permission request between prompts");
  assert.equal(conv.state, "requires_action");
  live.respond(bgReq.id, { behavior: "allow" });

  await waitFor(() => conv.tools.get("call_bg_1")?.status === "done");
  assert.equal(conv.tools.get("call_bg_1").result.text, "wakeup\n");
  await waitFor(() => live.state === "idle");
  assert.equal(live.state, "idle");
});

test("acp: interrupt sends session/cancel, answers pending requests with cancelled, and waits for stopReason cancelled", async (t) => {
  const h = await setupAcpHarness();
  t.after(h.cleanup);

  const created = await h.routes.createSession({ cwd: h.projectA, meta: { agentId: "antigravity" } });
  const live = h.manager.get(created.id);
  const conv = createConversation(created.id);
  const stateChanges = [];
  let pendingReq = null;
  live.on("event", ({ msg }) => {
    applyMessage(conv, msg);
    if (msg.type === "wh_request") pendingReq = msg.request;
    if (msg.type === "system" && msg.subtype === "session_state_changed") stateChanges.push(msg.state);
  });

  await live.sendUser({ text: "approval-for-cancel" });
  await waitFor(() => pendingReq);
  assert.equal(live.state, "requires_action");

  const interrupted = await live.interrupt();
  assert.equal(interrupted.interrupted, true);
  await live.turnDone;

  assert.equal(live.state, "idle");
  assert.equal(conv.state, "idle");
  assert.equal(live.lastResult.stop_reason, "cancelled");
  assert.deepEqual(
    stateChanges,
    ["idle", "running", "requires_action", "running", "idle"],
    "exact state transitions without duplicate state messages",
  );

  const state = readAgentState(h.stateFile);
  assert.ok(state.calls.some((c) => c.method === "session/cancel" && c.params?.sessionId === live.nativeId));
  assert.deepEqual(state.permissionOutcomes.at(-1), { outcome: "cancelled" });
});

test("acp: session/list filters by cwd, sorts by updatedAt descending, hides unprompted sessions, and serves info()", async (t) => {
  const h = await setupAcpHarness();
  t.after(h.cleanup);

  // Seed state file with unsorted sessions across two folders plus an unprompted session.
  writeFileSync(h.stateFile, JSON.stringify({
    spawnCount: 0,
    pids: [],
    calls: [],
    authViolation: false,
    permissionOutcomes: [],
    nextSessionNum: 10,
    sessions: {
      "sess-older-a": {
        sessionId: "sess-older-a",
        cwd: h.projectA,
        title: "Older Task In A",
        updatedAt: "2026-12-10T08:00:00Z",
        prompted: true,
        turns: [],
      },
      "sess-other-b": {
        sessionId: "sess-other-b",
        cwd: h.projectB,
        title: "Task In Folder B",
        updatedAt: "2026-12-14T11:00:00Z",
        prompted: true,
        turns: [],
      },
      "sess-newer-a": {
        sessionId: "sess-newer-a",
        cwd: h.projectA,
        title: "Newer Task In A",
        updatedAt: "2026-12-13T18:30:00Z",
        prompted: true,
        turns: [],
      },
      "sess-empty-a": {
        sessionId: "sess-empty-a",
        cwd: h.projectA,
        title: "",
        updatedAt: "2026-12-14T12:00:00Z",
        prompted: false,
        turns: [],
      },
    },
  }, null, 2));

  const listA = await h.routes.listSessions({ cwd: h.projectA });
  assert.deepEqual(
    listA.sessions.map((s) => ({ id: s.id, title: s.title })),
    [
      { id: "antigravity~sess-newer-a", title: "Newer Task In A" },
      { id: "antigravity~sess-older-a", title: "Older Task In A" },
    ],
  );

  const listB = await h.routes.listSessions({ cwd: h.projectB });
  assert.deepEqual(listB.sessions.map((s) => s.id), ["antigravity~sess-other-b"]);

  const snap = await h.routes.getSession("antigravity~sess-newer-a", { cwd: h.projectA });
  assert.equal(snap.info.title, "Newer Task In A");
  assert.equal(snap.cwd, h.projectA);

  // Fallback rename in UiStore overrides the ACP list summary without needing `session/set_title`.
  await h.routes.renameSession("antigravity~sess-newer-a", { title: "Custom Local Title", cwd: h.projectA });
  const afterRename = await h.routes.listSessions({ cwd: h.projectA });
  assert.equal(afterRename.sessions[0].title, "Custom Local Title");

  // Sending a prompt to a session that `getSession` already opened via `session/load` reuses the open native session.
  const extSession = h.manager.open({
    id: "antigravity~sess-newer-a",
    cwd: h.projectA,
    persisted: true,
    meta: { agentId: "antigravity", nativeId: "sess-newer-a", model: "gemini-4-hydrogen" },
  });
  const extConv = createConversation(extSession.id);
  extSession.on("event", ({ msg }) => applyMessage(extConv, msg));
  await extSession.sendUser({ text: "echo-config after-load" });
  await extSession.turnDone;
  assert.equal(extConv.items.filter((i) => i.kind === "assistant").at(-1).blocks.at(-1).text, "config=gemini-4-hydrogen/high/default");
  const resumeCalls = readAgentState(h.stateFile).calls.filter((c) => c.method === "session/resume" && c.params.sessionId === "sess-newer-a");
  assert.equal(resumeCalls.length, 0, "reused session already opened by session/load without redundant session/resume");
});

test("acp: catalog probes via ephemeral session/new + session/close, reuses live session when open, and falls back to legacy models/modes", async (t) => {
  const h = await setupAcpHarness({ agentOptions: { approvals: "auto" } });
  t.after(h.cleanup);

  // 1. Cold catalog: opens probe session with `session/new` and closes it with `session/close`.
  const cat = await h.routes.getCatalog({ cwd: h.projectA, agent: "antigravity", force: true });
  assert.equal(cat.capabilities.approvals, "auto");
  assert.equal(cat.capabilities.alwaysAllow, "emulated");
  assert.equal(cat.capabilities.denyWithReason, false);
  assert.equal(cat.capabilities.cost, false);
  assert.equal(cat.capabilities.rateLimits, false);
  assert.deepEqual(cat.models.map((m) => m.value), ["gemini-4-neon", "gemini-4-hydrogen", "orchestrator-pro"]);
  assert.deepEqual(cat.models[0].supportedEffortLevels, ["low", "medium", "high", "xhigh"]);
  assert.deepEqual(cat.models[1].supportedEffortLevels, ["low", "medium", "high"]);
  assert.equal(cat.models[2].supportsEffort, false);
  assert.deepEqual(cat.efforts.map((e) => e.id), ["low", "medium", "high", "xhigh"]);
  assert.deepEqual(cat.permissionModes.map((m) => m.id), ["default", "accept-edits", "plan"]);
  assert.deepEqual(cat.commands.map((c) => c.name), ["goal", "compact", "plan"]);

  const afterCold = readAgentState(h.stateFile);
  assert.equal(afterCold.calls.filter((c) => c.method === "session/new").length, 1);
  assert.equal(afterCold.calls.filter((c) => c.method === "session/close").length, 1);

  // Probe session never received a prompt, so `session/list` remains empty.
  const listed = await h.routes.listSessions({ cwd: h.projectA });
  assert.equal(listed.sessions.length, 0);

  // 2. Warm catalog while a session is live: reuses the open session without another `session/new`.
  await h.routes.createSession({ cwd: h.projectA, meta: { agentId: "antigravity" }, start: true });
  const newCountBefore = readAgentState(h.stateFile).calls.filter((c) => c.method === "session/new").length;
  const catWarm = await h.routes.getCatalog({ cwd: h.projectA, agent: "antigravity", force: true });
  const newCountAfter = readAgentState(h.stateFile).calls.filter((c) => c.method === "session/new").length;
  assert.equal(newCountAfter, newCountBefore, "reused live session for catalog");
  assert.equal(catWarm.models.length, 3);

  // 3. Legacy fallback (`--legacy-only`) + restricted promptCapabilities (`--no-images --no-files`).
  const legacy = await setupAcpHarness({ agentFlags: ["--legacy-only", "--no-images", "--no-files"] });
  t.after(legacy.cleanup);
  const legacyCat = await legacy.routes.getCatalog({ cwd: legacy.projectA, agent: "antigravity", force: true });
  assert.equal(legacyCat.capabilities.images, false);
  assert.equal(legacyCat.capabilities.files, false);
  assert.equal(legacyCat.capabilities.effort, false);
  assert.ok(legacyCat.models.some((m) => m.value === "gemini-4-hydrogen-low"));
  assert.deepEqual(legacyCat.permissionModes.map((m) => m.id), ["default", "accept-edits", "plan"]);

  const legacySession = await legacy.routes.createSession({ cwd: legacy.projectA, meta: { agentId: "antigravity" }, start: true });
  const legacyLive = legacy.manager.get(legacySession.id);
  await legacyLive.control("setModel", { model: "gemini-4-hydrogen-low" });
  await legacyLive.control("setPermissionMode", { mode: "plan" });
  const legacyState = readAgentState(legacy.stateFile);
  assert.ok(legacyState.calls.some((c) => c.method === "session/set_model" && c.params.modelId === "gemini-4-hydrogen-low"));
  assert.ok(legacyState.calls.some((c) => c.method === "session/set_mode" && c.params.modeId === "plan"));

  await assert.rejects(
    legacyLive.sendUser({ text: "img", images: [{ mediaType: "image/png", name: "a.png", data: "AA==" }] }),
    (err) => err instanceof UnsupportedError && err.status === 501,
  );
});

test("acp: setModel, setEffort and setPermissionMode persist and are re-applied after idle timeout and session/resume", async (t) => {
  const h = await setupAcpHarness({ agentOptions: { idleMs: 90 } });
  t.after(h.cleanup);

  const created = await h.routes.createSession({ cwd: h.projectA, meta: { agentId: "antigravity" }, start: true });
  const live = h.manager.get(created.id);
  const conv = createConversation(created.id);
  const errors = [];
  live.on("event", ({ msg }) => {
    applyMessage(conv, msg);
    if (msg.type === "wh_error") errors.push(msg);
  });

  await live.control("setModel", { model: "gemini-4-hydrogen" });
  await live.control("setEffort", { effort: "low" });
  await live.control("setPermissionMode", { mode: "accept-edits" });

  await live.sendUser({ text: "echo-config turn-1" });
  await live.turnDone;
  const firstReply = conv.items.filter((i) => i.kind === "assistant").at(-1);
  assert.equal(firstReply.blocks.at(-1).text, "config=gemini-4-hydrogen/low/accept-edits");

  // Wait for the agent process idle timer (90 ms) to stop the child process cleanly without errors.
  await waitFor(() => !live.alive, { timeoutMs: 2000 });
  assert.equal(errors.length, 0, "idle shutdown emits no wh_error");

  // Sending the next message spawns a second child process, calls `session/resume` (which resets
  // model/effort/mode to defaults in the fake agent), and re-applies all three stored controls!
  await live.sendUser({ text: "echo-config turn-2" });
  await live.turnDone;

  const state = readAgentState(h.stateFile);
  assert.equal(state.spawnCount, 2, "second process started after idle shutdown");
  assert.ok(state.calls.some((c) => c.pid === state.pids[1] && c.method === "session/resume"));

  const secondReply = conv.items.filter((i) => i.kind === "assistant").at(-1);
  assert.equal(secondReply.blocks.at(-1).text, "config=gemini-4-hydrogen/low/accept-edits");
});

test("acp: unsupported mutations and controls throw 501 UnsupportedError", async (t) => {
  const h = await setupAcpHarness();
  t.after(h.cleanup);

  const created = await h.routes.createSession({ cwd: h.projectA, meta: { agentId: "antigravity" }, start: true });
  const live = h.manager.get(created.id);

  for (const op of ["rewind", "setThinking", "applyFlagSettings", "mcpStatus", "agents"]) {
    await assert.rejects(
      live.control(op, {}),
      (err) => err instanceof UnsupportedError && err.status === 501,
      `${op} should reject with 501`,
    );
  }

  await assert.rejects(
    h.routes.forkSession(created.id, { cwd: h.projectA }),
    (err) => err instanceof UnsupportedError && err.status === 501,
  );
  await assert.rejects(
    h.routes.deleteSession(created.id, { cwd: h.projectA }),
    (err) => err instanceof UnsupportedError && err.status === 501,
  );
});

test("acp: unexpected child process exit reports error and closes; next message starts a new process and resumes", async (t) => {
  const h = await setupAcpHarness();
  t.after(h.cleanup);

  const created = await h.routes.createSession({ cwd: h.projectA, meta: { agentId: "antigravity" } });
  const live = h.manager.get(created.id);
  const conv = createConversation(created.id);
  live.on("event", ({ msg }) => applyMessage(conv, msg));

  // First turn establishes the session and sets a non-default model.
  await live.sendUser({ text: "stream-reply" });
  await live.turnDone;
  await live.control("setModel", { model: "gemini-4-hydrogen" });

  // Second turn triggers an unexpected crash in the child process (`process.exit(2)`).
  await live.sendUser({ text: "crash-now" });
  await waitFor(() => !live.alive && conv.state === "closed");

  const errorNotices = conv.items.filter((i) => i.kind === "notice" && i.level === "error");
  assert.equal(errorNotices.length, 1);
  assert.match(errorNotices[0].text, /exited unexpectedly/);
  assert.match(errorNotices[0].detail, /simulated agent crash/);
  assert.equal(live.state, "closed");
  assert.equal(conv.state, "closed");

  // Third turn transparently starts a new child process, resumes the native session, re-applies model, and replies.
  await live.sendUser({ text: "echo-config recovered" });
  await live.turnDone;

  assert.equal(live.alive, true);
  assert.equal(live.state, "idle");
  assert.equal(conv.state, "idle");
  const recoveredReply = conv.items.filter((i) => i.kind === "assistant").at(-1);
  assert.equal(recoveredReply.blocks.at(-1).text, "config=gemini-4-hydrogen/high/default");
  assert.equal(readAgentState(h.stateFile).spawnCount, 2);
});

test("acp: catalog probes session/new at most once per agent process unless forced, and refreshes from live updates", async (t) => {
  const h = await setupAcpHarness({ agentOptions: { idleMs: 90 } });
  t.after(h.cleanup);

  // 1. Catalog loads without a live session (concurrent across folders and sequential) send only one `session/new`.
  const [cat1, cat2] = await Promise.all([
    h.routes.getCatalog({ cwd: h.projectA, agent: "antigravity" }),
    h.routes.getCatalog({ cwd: h.projectB, agent: "antigravity" }),
  ]);
  const cat3 = await h.routes.getCatalog({ cwd: h.projectA, agent: "antigravity" });
  assert.deepEqual(cat1.models.map((m) => m.value), ["gemini-4-neon", "gemini-4-hydrogen", "orchestrator-pro"]);
  assert.deepEqual(cat2.models.map((m) => m.value), ["gemini-4-neon", "gemini-4-hydrogen", "orchestrator-pro"]);
  assert.deepEqual(cat3.commands.map((c) => c.name), ["goal", "compact", "plan"]);

  const countSessionNew = () => readAgentState(h.stateFile).calls.filter((c) => c.method === "session/new").length;
  assert.equal(countSessionNew(), 1, "two catalog loads without a live session sent one session/new");

  // 2. A forced reload without a live session may probe again.
  await h.routes.getCatalog({ cwd: h.projectA, agent: "antigravity", force: true });
  assert.equal(countSessionNew(), 2, "forced reload probed again when no session was live");

  // 3. Live session `config_option_update` and `available_commands_update` refresh the kept catalog,
  //    even after that live session closes.
  const created = await h.routes.createSession({ cwd: h.projectA, meta: { agentId: "antigravity" }, start: true });
  assert.equal(countSessionNew(), 3, "live session created its own session/new");
  const live = h.manager.get(created.id);
  await live.sendUser({ text: "dynamic-catalog-update" });
  await live.turnDone;

  const catWhileLive = await h.routes.getCatalog({ cwd: h.projectA, agent: "antigravity" });
  assert.ok(catWhileLive.models.some((m) => m.value === "gemini-4-carbon"));
  assert.ok(catWhileLive.commands.some((c) => c.name === "review"));
  assert.equal(countSessionNew(), 3);

  await live.close();
  const catAfterClose = await h.routes.getCatalog({ cwd: h.projectB, agent: "antigravity" });
  assert.ok(catAfterClose.models.some((m) => m.value === "gemini-4-carbon"), "kept refreshed models after session closed");
  assert.ok(catAfterClose.commands.some((c) => c.name === "review"), "kept refreshed commands after session closed");
  assert.equal(countSessionNew(), 3, "no new probe needed for the life of the same agent process");

  // 4. Once that agent process stops on idle timeout, a new agent process probes once for its own lifetime.
  const firstPid = readAgentState(h.stateFile).pids[0];
  assert.ok(firstPid > 0);
  const isProcessGone = (pid) => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  };
  assert.equal(
    await waitFor(() => isProcessGone(firstPid), { timeoutMs: 2000 }),
    true,
    "first agent process exited after idle timeout",
  );
  const catNewProc = await h.routes.getCatalog({ cwd: h.projectA, agent: "antigravity" });
  assert.equal(readAgentState(h.stateFile).spawnCount, 2, "new agent process started after idle shutdown");
  assert.equal(countSessionNew(), 4, "new agent process probed once");
  assert.deepEqual(catNewProc.models.map((m) => m.value), ["gemini-4-neon", "gemini-4-hydrogen", "orchestrator-pro"]);
  await h.routes.getCatalog({ cwd: h.projectB, agent: "antigravity" });
  assert.equal(countSessionNew(), 4, "second catalog load on new process reused its probe");
});
