// End-to-end unit tests for the ZCode driver (`server/lib/drivers/zcode.mjs`) against
// the scripted protocol child process (`test/fixtures/fake-zcode.mjs`), folding emitted
// messages through the real browser reducer (`web/js/chat/reducer.js`).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

import { loadConfig } from "../server/lib/config.mjs";
import { UiStore } from "../server/lib/ui-store.mjs";
import { SessionManager } from "../server/lib/session-manager.mjs";
import { createAgentRegistry } from "../server/lib/agents.mjs";
import { createAgentRoutes } from "../server/lib/agent-routes.mjs";
import { UnsupportedError } from "../server/lib/drivers/agent-session.mjs";
import {
  ZCODE_CAPABILITIES,
  ZCODE_PERMISSION_MODES,
  mapZcodeTool,
  parseApplyPatchInput,
} from "../server/lib/drivers/zcode.mjs";
import { applyMessage, createConversation, loadHistory } from "../web/js/chat/reducer.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE_ZCODE = resolve(HERE, "fixtures", "fake-zcode.mjs");

function stubClaudeDriver() {
  const fn = () => ({
    capabilities: { claudeOnly: true, rename: true, delete: true, fork: true },
    createSession: () => {
      throw new Error("Claude session not used in zcode tests");
    },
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

function fakeClaudeQueries() {
  return () => ({
    closed: true,
    initializationResult: async () => ({ models: [] }),
    close() {},
    [Symbol.asyncIterator]() {
      return { next: async () => ({ done: true, value: undefined }) };
    },
  });
}

async function waitFor(predicate, { timeoutMs = 4_000, intervalMs = 10, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function setupZcodeHarness(t, { agentIdleMinutes = 15, staleCas = 0 } = {}) {
  const root = mkdtempSync(join(tmpdir(), "aag-zcode-"));
  const projectDir = join(root, "project-a");
  const secondDir = join(root, "project-b");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(secondDir, { recursive: true });

  const stateFile = join(root, "fake-zcode-state.json");
  const cfgFile = join(root, "any-agent-gui.config.json");
  writeFileSync(
    cfgFile,
    JSON.stringify({
      defaultAgent: "zcode",
      agentIdleMinutes,
      agents: {
        zcode: {
          driver: "zcode",
          label: "ZCode",
          command: process.execPath,
          args: [FAKE_ZCODE, "--zcode-fake"],
          env: {
            FAKE_ZCODE_STATE_FILE: stateFile,
            ...(staleCas ? { FAKE_ZCODE_STALE_CAS: String(staleCas) } : {}),
          },
        },
      },
    }),
  );

  const config = loadConfig({ argv: ["--config", cfgFile], env: { PATH: "" }, home: root, cwd: projectDir });
  const store = await new UiStore(join(root, "ui-state.json")).load();
  const manager = new SessionManager(config, {
    prefs: () => store.data.prefs,
    query: fakeClaudeQueries(),
  });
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
    listTimeoutMs: 3_000,
    listCacheMs: 0,
    catalogCacheMs: 0,
  });

  const readFakeState = () => JSON.parse(readFileSync(stateFile, "utf8"));

  t.after(async () => {
    manager.closeAll();
    await agents.shutdown();
    rmSync(root, { recursive: true, force: true });
  });

  return { root, projectDir, secondDir, stateFile, config, store, manager, agents, routes, readFakeState };
}

/** Snapshot user-visible conversation items & tools for comparing live vs history reducer states. */
function summarizeConversation(conv) {
  const items = conv.items
    .filter((item) => item.kind === "user" || item.kind === "assistant" || item.kind === "result")
    .map((item) => {
      if (item.kind === "user") {
        return {
          kind: "user",
          text: item.text,
          imageCount: (item.images || []).length,
        };
      }
      if (item.kind === "assistant") {
        return {
          kind: "assistant",
          streaming: item.streaming,
          blocks: item.blocks.map((b) => {
            if (b.type === "tool") {
              const tool = conv.tools.get(b.toolUseId);
              return {
                type: "tool",
                name: tool?.name,
                input: tool?.input,
                status: tool?.status,
                resultText: tool?.result?.text ?? (typeof tool?.result?.content === "string" ? tool.result.content : null),
              };
            }
            return {
              type: b.type,
              text: b.text,
              streaming: Boolean(b.streaming),
            };
          }),
        };
      }
      return {
        kind: "result",
        isError: Boolean(item.isError),
        stopReason: item.stopReason || "end_turn",
      };
    });

  return {
    items,
    todos: conv.todos,
  };
}

test("capabilities, ApplyPatch parser, and TodoWrite mapper follow DRIVERS.md", () => {
  assert.equal(ZCODE_CAPABILITIES.images, true);
  assert.equal(ZCODE_CAPABILITIES.files, true);
  assert.equal(ZCODE_CAPABILITIES.interrupt, true);
  assert.equal(ZCODE_CAPABILITIES.steer, true);
  assert.equal(ZCODE_CAPABILITIES.resume, true);
  assert.equal(ZCODE_CAPABILITIES.fork, true);
  assert.equal(ZCODE_CAPABILITIES.rename, true);
  assert.equal(ZCODE_CAPABILITIES.delete, true);
  assert.equal(ZCODE_CAPABILITIES.rewind, false);
  assert.equal(ZCODE_CAPABILITIES.models, true);
  assert.equal(ZCODE_CAPABILITIES.effort, true);
  assert.equal(ZCODE_CAPABILITIES.approvals, "ask");
  assert.equal(ZCODE_CAPABILITIES.alwaysAllow, "native");
  assert.equal(ZCODE_CAPABILITIES.denyWithReason, true);
  assert.equal(ZCODE_CAPABILITIES.askUser, true);
  assert.equal(ZCODE_CAPABILITIES.planMode, true);
  assert.equal(ZCODE_CAPABILITIES.subagents, true);
  assert.equal(ZCODE_CAPABILITIES.todos, true);
  assert.equal(ZCODE_CAPABILITIES.usage, true);
  assert.equal(ZCODE_CAPABILITIES.contextUsage, true);
  assert.equal(ZCODE_CAPABILITIES.cost, false);
  assert.equal(ZCODE_CAPABILITIES.rateLimits, false);
  assert.equal(ZCODE_CAPABILITIES.commands, true);
  assert.equal(ZCODE_CAPABILITIES.mcpStatus, true);
  assert.equal(ZCODE_CAPABILITIES.skills, true);
  assert.equal(ZCODE_CAPABILITIES.claudeOnly, false);
  assert.deepEqual(
    ZCODE_PERMISSION_MODES.map((m) => m.id),
    ["build", "edit", "plan", "guarded", "yolo"],
  );

  const patch = parseApplyPatchInput({
    patch_text: [
      "<<'EOF'",
      "*** Begin Patch",
      "*** Add File: src/hello.js",
      "+export const x = 1;",
      "*** Update File: src/old-name.js",
      "*** Move to: src/new-name.js",
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "*** Delete File: src/dead.js",
      "*** End Patch",
      "EOF",
    ].join("\n"),
  });
  assert.deepEqual(patch.files, [
    { file_path: "src/hello.js", kind: "add", content: "export const x = 1;\n" },
    { file_path: "src/old-name.js", kind: "move", move_path: "src/new-name.js", diff: "@@ -1 +1 @@\n-a\n+b" },
    { file_path: "src/dead.js", kind: "delete" },
  ]);

  const mappedTodo = mapZcodeTool("TodoWrite", {
    todos: [
      { content: "Step A", status: "inProgress", priority: "high" },
      { content: "Step B", status: "completed", priority: "low" },
    ],
  });
  assert.deepEqual(mappedTodo.input.todos, [
    { content: "Step A", status: "in_progress", activeForm: "Step A" },
    { content: "Step B", status: "completed", activeForm: "Step B" },
  ]);
});

test("handshake without jsonrpc, reverse requests, per-folder child reuse, and idle shutdown", async (t) => {
  // 0.001 minutes = 60ms idle timer so we can verify automatic idle process stop cleanly.
  const { projectDir, secondDir, routes, manager, readFakeState } = await setupZcodeHarness(t, {
    agentIdleMinutes: 0.0015,
  });

  const probe = await routes.testAgent("zcode");
  assert.equal(probe.ok, true);
  assert.equal(probe.version, "0.4.0-test");

  // Two sessions in `projectDir` reuse the single folder process; `secondDir` starts its own.
  const s1 = await routes.createSession({ cwd: projectDir, meta: { agentId: "zcode" } });
  const s2 = await routes.createSession({ cwd: projectDir, meta: { agentId: "zcode" } });
  const s3 = await routes.createSession({ cwd: secondDir, meta: { agentId: "zcode" } });
  assert.match(s1.id, /^sess_[0-9a-f-]{36}$/);

  const live1 = manager.get(s1.id);
  const live2 = manager.get(s2.id);
  const live3 = manager.get(s3.id);

  await live1.sendUser({ text: "first in folder A" });
  await waitFor(() => live1.state === "idle", { label: "s1 turn idle" });

  await live2.sendUser({ text: "second in folder A" });
  await waitFor(() => live2.state === "idle", { label: "s2 turn idle" });

  await live3.sendUser({ text: "first in folder B" });
  await waitFor(() => live3.state === "idle", { label: "s3 turn idle" });

  const state = readFakeState();
  assert.deepEqual(state.protocolErrors, [], "no jsonrpc or unknown strict fields were sent");
  assert.equal(
    state.spawns.filter((sp) => resolve(sp.cwd) === resolve(projectDir)).length,
    1,
    "one child process shared across sessions in projectDir",
  );
  assert.equal(
    state.spawns.filter((sp) => resolve(sp.cwd) === resolve(secondDir)).length,
    1,
    "separate child process spawned for secondDir",
  );

  // Reverse requests answered properly from the start:
  assert.ok(state.reverseChecks.prefsReplies.length >= 1);
  assert.ok(state.reverseChecks.prefsReplies.every((r) => r.ok === true));
  assert.deepEqual(state.reverseChecks.languageReplies[0], { language: null });
  assert.equal(state.reverseChecks.unknownMethodErrors[0]?.code, -32601);

  // Close live sessions in secondDir and wait for the idle timer (~90ms) to stop its child process;
  // a subsequent listSessions in secondDir spawns a fresh child process.
  await live3.close();
  await new Promise((r) => setTimeout(r, 180));
  const listedB = await routes.listSessions({ cwd: secondDir, force: true });
  assert.equal(listedB.sessions.length, 1);
  const afterIdleState = readFakeState();
  assert.equal(
    afterIdleState.spawns.filter((sp) => resolve(sp.cwd) === resolve(secondDir)).length,
    2,
    "idle child process stopped and restarted on next folder request",
  );
});

test("streamed reply, fragmented frames, seq-gap resync, and image/file attachments fold cleanly in reducer.js", async (t) => {
  const { projectDir, routes, manager, readFakeState } = await setupZcodeHarness(t);
  const created = await routes.createSession({ cwd: projectDir, meta: { agentId: "zcode" } });
  const live = manager.get(created.id);

  const conv = createConversation(created.id);
  let sawStreamDelta = false;
  live.on("event", ({ msg }) => {
    if (msg.type === "stream_event" && msg.event?.type === "content_block_delta") {
      sawStreamDelta = true;
    }
    applyMessage(conv, msg);
  });

  // Exercise fragmented frame reassembly + seq-gap resync + image & file attachment upload in one session.
  const pngBytes = Buffer.from("fake-png-binary-payload", "utf8");
  const noteBytes = Buffer.from("notes line 1\nnotes line 2\n", "utf8");
  await live.sendUser({
    text: "Check [fragmented] and [seq-gap] stream",
    images: [
      { name: "diagram.png", mediaType: "image/png", data: pngBytes.toString("base64") },
      { name: "spec.txt", mediaType: "text/plain", data: noteBytes.toString("base64") },
    ],
  });
  await waitFor(() => live.state === "idle", { label: "streamed turn idle" });

  assert.equal(sawStreamDelta, true, "stream_event deltas were emitted live");
  assert.equal(conv.state, "idle");

  const userItems = conv.items.filter((i) => i.kind === "user");
  assert.equal(userItems.length, 1);
  assert.match(userItems[0].text, /\[spec\.txt\]/);
  assert.equal(userItems[0].images.length, 1);
  assert.equal(userItems[0].images[0].mediaType, "image/png");

  const asstItems = conv.items.filter((i) => i.kind === "assistant");
  assert.equal(asstItems.length, 1);
  assert.equal(asstItems[0].streaming, false);
  const thinkingBlock = asstItems[0].blocks.find((b) => b.type === "thinking");
  const textBlock = asstItems[0].blocks.find((b) => b.type === "text");
  assert.equal(thinkingBlock?.text, "Analyzing request.");
  assert.equal(
    textBlock?.text,
    `Hello from ZCode! [attachments: diagram.png(${pngBytes.length}b), spec.txt(${noteBytes.length}b)]`,
  );

  assert.ok(conv.lastResult, "turn result emitted with usage");
  assert.equal(conv.lastResult.is_error, false);
  assert.equal(conv.lastResult.usage.input_tokens, 120);
  assert.equal(conv.lastResult.usage.output_tokens, 18);

  const fakeState = readFakeState();
  assert.equal(fakeState.resyncCalls.length, 1, "seq gap triggered v4/conversation/resync");
});

test("tool calls render Bash, TodoWrite, ApplyPatch and subagent Task cards, and history matches live conversation", async (t) => {
  const { projectDir, routes, manager, agents } = await setupZcodeHarness(t);
  const created = await routes.createSession({ cwd: projectDir, meta: { agentId: "zcode" } });
  const live = manager.get(created.id);

  const convLive = createConversation(created.id);
  live.on("event", ({ msg }) => applyMessage(convLive, msg));

  await live.sendUser({ text: "Run [tools] suite" });
  await waitFor(() => live.state === "idle", { label: "tools turn idle" });

  const allTools = [...convLive.tools.values()];
  const bashTool = allTools.find((tool) => tool.name === "Bash");
  assert.ok(bashTool);
  assert.equal(bashTool.status, "done");
  assert.equal(bashTool.result.text, "tool-ok\n");

  const todoTool = allTools.find((tool) => tool.name === "TodoWrite");
  assert.ok(todoTool);
  assert.equal(todoTool.status, "done");
  assert.deepEqual(convLive.todos, [
    { content: "Inspect protocol", status: "completed", activeForm: "Inspect protocol" },
    { content: "Ship driver", status: "in_progress", activeForm: "Ship driver" },
  ]);

  const patchTool = allTools.find((tool) => tool.name === "ApplyPatch");
  assert.ok(patchTool);
  assert.equal(patchTool.status, "done");
  assert.equal(patchTool.input.files.length, 3);
  assert.deepEqual(
    patchTool.input.files.map((f) => ({ path: f.file_path, kind: f.kind })),
    [
      { path: "src/added.txt", kind: "add" },
      { path: "src/app.js", kind: "update" },
      { path: "src/legacy.js", kind: "delete" },
    ],
  );

  const subagentTool = allTools.find((tool) => tool.name === "Task");
  assert.ok(subagentTool);
  assert.equal(subagentTool.status, "done");
  assert.equal(subagentTool.input.subagent_type, "explorer");
  assert.equal(subagentTool.result.text, "Scanned 12 files");

  // 1. Warm history check (while child process is still running): zero stream_events, identical reducer conversation.
  const warmSnap = await routes.getSession(created.id, { cwd: projectDir });
  assert.equal(
    warmSnap.history.some((m) => m.type === "stream_event"),
    false,
    "history never emits stream_event messages",
  );
  const convWarmHist = createConversation(created.id);
  loadHistory(convWarmHist, warmSnap.history);
  assert.deepEqual(summarizeConversation(convWarmHist), summarizeConversation(convLive));

  // 2. Cold history check (stop child process completely, then load from cold start): identical reducer conversation.
  await live.close();
  await agents.get("zcode").instance.shutdown();

  const coldSnap = await routes.getSession(created.id, { cwd: projectDir });
  assert.equal(coldSnap.history.some((m) => m.type === "stream_event"), false);
  const convColdHist = createConversation(created.id);
  loadHistory(convColdHist, coldSnap.history);
  assert.deepEqual(summarizeConversation(convColdHist), summarizeConversation(convLive));
});

test("history pages older rows via v4/conversation/rowsRange when a session exceeds the 60-row snapshot window", async (t) => {
  const { projectDir, routes, manager, readFakeState } = await setupZcodeHarness(t);
  const created = await routes.createSession({ cwd: projectDir, meta: { agentId: "zcode" } });
  const live = manager.get(created.id);

  const convLive = createConversation(created.id);
  live.on("event", ({ msg }) => applyMessage(convLive, msg));

  await live.sendUser({ text: "Generate [many-rows] transcript" });
  await waitFor(() => live.state === "idle", { label: "many-rows turn idle" });

  // Close live session so `history()` reads a fresh 60-row snapshot window and pages rows 1..10 via `rowsRange`.
  await live.close();

  const loaded = await routes.getSession(created.id, { cwd: projectDir });
  const fakeState = readFakeState();
  assert.ok(fakeState.rowsRangeCalls.length >= 1, "rowsRange was called to fetch rows older than window");

  const convHist = createConversation(created.id);
  loadHistory(convHist, loaded.history);
  assert.equal(convHist.tools.size, 34, "all 34 tool calls across >70 rows were reconstructed");
  assert.deepEqual(summarizeConversation(convHist), summarizeConversation(convLive));
});

test("approvals (allow, allowSession, allowAlways fallback, deny with reason) and userInput (AskUserQuestion, ExitPlanMode)", async (t) => {
  const { projectDir, routes, manager, readFakeState } = await setupZcodeHarness(t);
  const created = await routes.createSession({ cwd: projectDir, meta: { agentId: "zcode" } });
  const live = manager.get(created.id);

  const conv = createConversation(created.id);
  let pendingReq = null;
  let reqCount = 0;
  live.on("event", ({ msg }) => {
    applyMessage(conv, msg);
    if (msg.type === "wh_request") {
      pendingReq = msg.request;
      reqCount += 1;
    }
  });

  // 1. Allow once → `allowOnce` (duplicate reverse requestPermission with same requestId is ignored & unanswered).
  await live.sendUser({ text: "First [approval-session] check" });
  await waitFor(() => pendingReq !== null, { label: "first permission request" });
  assert.equal(reqCount, 1, "duplicate reverse announcements did not produce duplicate wh_request");
  assert.equal(conv.state, "requires_action");

  const req1 = pendingReq;
  pendingReq = null;
  live.respond(req1.id, { behavior: "allow" });
  await waitFor(() => live.state === "idle", { label: "allowOnce turn idle" });
  assert.equal(conv.tools.get(req1.toolUseID).status, "done");

  // 2. Deny with reason → `deny` + `freeText`.
  await live.sendUser({ text: "Second [approval-session] deny" });
  await waitFor(() => pendingReq !== null, { label: "deny permission request" });
  const req2 = pendingReq;
  pendingReq = null;
  live.respond(req2.id, { behavior: "deny", message: "Do not delete build artifacts" });
  await waitFor(() => live.state === "idle", { label: "deny turn idle" });
  assert.equal(conv.tools.get(req2.toolUseID).status, "denied");

  // 3. Allow for session → chooses `allowSession` when offered; next turn runs without prompting!
  await live.sendUser({ text: "Third [approval-session] remember" });
  await waitFor(() => pendingReq !== null, { label: "allowSession permission request" });
  const req3 = pendingReq;
  pendingReq = null;
  assert.ok(Array.isArray(req3.suggestions) && req3.suggestions.length > 0);
  live.respond(req3.id, { behavior: "allow", updatedPermissions: req3.suggestions });
  await waitFor(() => live.state === "idle", { label: "allowSession turn idle" });
  assert.equal(conv.tools.get(req3.toolUseID).status, "done");

  const countBeforeAuto = reqCount;
  await live.sendUser({ text: "Fourth [approval-session] auto" });
  await waitFor(() => live.state === "idle", { label: "auto-approved turn idle" });
  assert.equal(reqCount, countBeforeAuto, "session-allowed tool ran without another approval prompt");

  // 4. Separate session where only `allowAlways` (no `allowSession`) is offered → falls back to `allowAlways`.
  const s2 = await routes.createSession({ cwd: projectDir, meta: { agentId: "zcode" } });
  const live2 = manager.get(s2.id);
  let reqAlways = null;
  live2.on("event", ({ msg }) => {
    if (msg.type === "wh_request") reqAlways = msg.request;
  });
  await live2.sendUser({ text: "Check [approval-always-only]" });
  await waitFor(() => reqAlways !== null, { label: "allowAlways fallback request" });
  live2.respond(reqAlways.id, { behavior: "allow", updatedPermissions: reqAlways.suggestions });
  await waitFor(() => live2.state === "idle", { label: "allowAlways fallback idle" });

  // 5. AskUserQuestion (`userInput` interaction).
  await live.sendUser({ text: "Run [ask-user]" });
  await waitFor(() => pendingReq !== null, { label: "AskUserQuestion request" });
  const askReq = pendingReq;
  pendingReq = null;
  assert.equal(askReq.toolName, "AskUserQuestion");
  assert.equal(askReq.input.questions[0].header, "Target");
  live.respond(askReq.id, {
    behavior: "allow",
    updatedInput: {
      questions: askReq.input.questions,
      answers: { "Which environment should we deploy to?": "Staging" },
    },
  });
  await waitFor(() => live.state === "idle", { label: "AskUserQuestion idle" });
  assert.equal(conv.tools.get(askReq.toolUseID).status, "done");

  // 6. ExitPlanMode (`userInput` interaction) with mode transition.
  await live.sendUser({ text: "Run [plan-approval]" });
  await waitFor(() => pendingReq !== null, { label: "ExitPlanMode request" });
  const planReq = pendingReq;
  pendingReq = null;
  assert.equal(planReq.toolName, "ExitPlanMode");
  assert.match(planReq.input.plan, /Parse V4 frames/);
  live.respond(planReq.id, {
    behavior: "allow",
    updatedPermissions: [{ type: "setMode", mode: "edit", destination: "session" }],
  });
  await waitFor(() => live.state === "idle", { label: "ExitPlanMode idle" });
  assert.equal(conv.tools.get(planReq.toolUseID).status, "done");

  // Verify exact V4 `resolveInteraction` payloads and zero premature reverse RPC replies!
  const fakeState = readFakeState();
  assert.deepEqual(
    fakeState.reverseChecks.prematureInteractionResponses,
    [],
    "reverse interaction/requestPermission and requestUserInput were left unanswered",
  );
  const resolved = fakeState.recordedCommands.filter((c) => c.type === "resolveInteraction");
  assert.deepEqual(
    resolved.map((c) => c.answer),
    [
      { optionId: "allowOnce" },
      { optionId: "deny", freeText: "Do not delete build artifacts" },
      { optionId: "allowSession" },
      { optionId: "allowAlways" },
      { action: "accept", content: { answers: { "Which environment should we deploy to?": "Staging" } } },
      { action: "accept", content: { answer: "approve" } },
    ],
  );
});

test("interrupt sends V4 stop, and mid-turn send steers with requestedDelivery: guide", async (t) => {
  const { projectDir, routes, manager, readFakeState } = await setupZcodeHarness(t);

  // 1. Interrupt (`stop`).
  const s1 = await routes.createSession({ cwd: projectDir, meta: { agentId: "zcode" } });
  const live1 = manager.get(s1.id);
  const conv1 = createConversation(s1.id);
  live1.on("event", ({ msg }) => applyMessage(conv1, msg));

  await live1.sendUser({ text: "Start [slow-turn] to interrupt" });
  await waitFor(() => conv1.tools.size === 1, { label: "slow turn tool started" });

  const intRes = await live1.interrupt();
  assert.equal(intRes.interrupted, true);
  await waitFor(() => live1.state === "idle", { label: "interrupted turn idle" });
  assert.equal(conv1.state, "idle");
  const interruptedTool = [...conv1.tools.values()][0];
  assert.equal(interruptedTool.status, "interrupted");
  assert.equal(conv1.lastResult.stop_reason, "interrupted");

  // 2. Steer (`requestedDelivery: "guide"` while turn is running).
  const s2 = await routes.createSession({ cwd: projectDir, meta: { agentId: "zcode" } });
  const live2 = manager.get(s2.id);
  const conv2 = createConversation(s2.id);
  live2.on("event", ({ msg }) => applyMessage(conv2, msg));

  await live2.sendUser({ text: "Start [slow-turn] to steer" });
  await waitFor(() => conv2.tools.size === 1, { label: "slow turn running before steer" });

  await live2.sendUser({ text: "focus on tests instead" });
  await waitFor(() => live2.state === "idle", { label: "steered turn completed" });

  const timeline = conv2.items.filter((i) => i.kind === "user" || i.kind === "assistant");
  assert.deepEqual(
    timeline.map((i) => i.kind),
    ["user", "assistant", "user", "assistant"],
    "steered user message splits the assistant segments cleanly",
  );
  assert.equal(timeline[2].text, "focus on tests instead");
  assert.equal(
    timeline[3].blocks.find((b) => b.type === "text")?.text,
    "Steered to: focus on tests instead",
  );

  const fakeState = readFakeState();
  const stopCmd = fakeState.recordedCommands.find((c) => c.type === "stop" && c.sessionId === s1.id);
  assert.ok(stopCmd?.expectedForegroundExecutionId, "stop passed expectedForegroundExecutionId");
  const steerCmd = fakeState.recordedCommands.find(
    (c) => c.type === "sendText" && c.sessionId === s2.id && c.text === "focus on tests instead",
  );
  assert.equal(steerCmd?.requestedDelivery, "guide");
});

test("catalog loads models, efforts, 5 modes, commands, skills and MCP status without persisting any session", async (t) => {
  const { projectDir, routes, readFakeState } = await setupZcodeHarness(t);

  const catalog = await routes.getCatalog({ cwd: projectDir, agent: "zcode", force: true });
  assert.equal(catalog.agentId, "zcode");
  assert.equal(catalog.currentModel, "example-provider/model-alpha");
  assert.equal(catalog.permissionMode, "build");
  assert.deepEqual(
    catalog.permissionModes.map((m) => m.id),
    ["build", "edit", "plan", "guarded", "yolo"],
  );

  assert.equal(catalog.models.length, 2);
  assert.equal(catalog.models[0].value, "example-provider/model-alpha");
  assert.equal(catalog.models[0].displayName, "Model Alpha");
  assert.deepEqual(catalog.models[0].supportedEffortLevels, ["disabled", "low", "medium", "high"]);
  assert.equal(catalog.models[0].defaultEffort, "medium");
  assert.equal(catalog.models[0].supportsThinkingOff, true);
  assert.equal(catalog.models[1].value, "alt-provider/model-beta");
  assert.equal(catalog.models[1].supportsPdf, false);

  assert.deepEqual(
    catalog.efforts.map((e) => e.id),
    ["disabled", "low", "medium", "high", "max"],
  );
  assert.deepEqual(
    catalog.commands.map((c) => c.name),
    ["compact", "review"],
  );
  assert.equal(catalog.skills.length, 1);
  assert.equal(catalog.skills[0].name, "unit-testing");
  assert.equal(catalog.mcp.length, 2);
  assert.deepEqual(
    catalog.mcp.map((m) => ({ name: m.name, status: m.status })),
    [
      { name: "docs-mcp", status: "connected" },
      { name: "offline-mcp", status: "failed" },
    ],
  );

  // Temporary V4 draft session must NOT be stored or listed, and must be closed cleanly.
  const listed = await routes.listSessions({ cwd: projectDir, force: true });
  assert.deepEqual(listed.sessions, []);
  const fakeState = readFakeState();
  assert.deepEqual(Object.keys(fakeState.sessions), []);
  assert.deepEqual(fakeState.openDraftIds, []);
  assert.equal(fakeState.recordedReads[0]?.persistence, "deferred");
});

test("session list filters by folder and hides subagent children; rename, fork and delete work end to end", async (t) => {
  const { projectDir, secondDir, routes, manager } = await setupZcodeHarness(t);

  // Create one session with a subagent child in projectDir, and one session in secondDir.
  const sA = await routes.createSession({ cwd: projectDir, meta: { agentId: "zcode" } });
  const liveA = manager.get(sA.id);
  await liveA.sendUser({ text: "Run [tools] in folder A" });
  await waitFor(() => liveA.state === "idle", { label: "sA tools turn idle" });

  const sB = await routes.createSession({ cwd: secondDir, meta: { agentId: "zcode" } });
  const liveB = manager.get(sB.id);
  await liveB.sendUser({ text: "Hello in folder B" });
  await waitFor(() => liveB.state === "idle", { label: "sB turn idle" });

  // Folder list for projectDir contains ONLY `sA` (no folder B session, no hidden `subagent_child`).
  const listA = await routes.listSessions({ cwd: projectDir, force: true });
  assert.deepEqual(
    listA.sessions.map((s) => s.id),
    [sA.id],
  );

  // Rename updates title in ZCode.
  await routes.renameSession(sA.id, { title: "Example Renamed Session", cwd: projectDir });
  const afterRename = await routes.listSessions({ cwd: projectDir, force: true });
  assert.equal(afterRename.sessions[0].title, "Example Renamed Session");

  // Fork creates a child session with `sess_<uuid>` whose history matches the parent up to the forked reply.
  const forked = await routes.forkSession(sA.id, { cwd: projectDir, title: "Example Forked Session" });
  assert.match(forked.sessionId, /^sess_[0-9a-f-]{36}$/);
  assert.notEqual(forked.sessionId, sA.id);

  const listAfterFork = await routes.listSessions({ cwd: projectDir, force: true });
  assert.equal(listAfterFork.sessions.length, 2);
  const forkedEntry = listAfterFork.sessions.find((s) => s.id === forked.sessionId);
  assert.equal(forkedEntry?.title, "Example Forked Session");

  const forkedData = await routes.getSession(forked.sessionId, { cwd: projectDir });
  const forkedConv = createConversation(forked.sessionId);
  loadHistory(forkedConv, forkedData.history);
  assert.equal(
    forkedConv.items.find((i) => i.kind === "assistant")?.blocks.find((b) => b.type === "text")?.text,
    "All tools finished.",
  );

  // Delete removes `sA` from ZCode and live manager; deleting an unpersisted draft also succeeds cleanly.
  await routes.deleteSession(sA.id, { cwd: projectDir });
  const listAfterDelete = await routes.listSessions({ cwd: projectDir, force: true });
  assert.deepEqual(
    listAfterDelete.sessions.map((s) => s.id),
    [forked.sessionId],
  );

  const untouchedDraft = await routes.createSession({ cwd: projectDir, meta: { agentId: "zcode" } });
  await routes.deleteSession(untouchedDraft.id, { cwd: projectDir });
});

test("setModel, setEffort, setPermissionMode (with CAS stale retry + cold resume re-apply), usage/context, and 501 on unsupported ops", async (t) => {
  // Configure `staleCas: 2` so the fake server rejects the first two CAS commands with `status: "stale"`,
  // verifying that `v4CasCommand` retries with `ack.revisionAtDecision` and succeeds!
  const { projectDir, routes, manager, agents, store, readFakeState } = await setupZcodeHarness(t, {
    staleCas: 2,
  });

  const created = await routes.createSession({ cwd: projectDir, meta: { agentId: "zcode" } });
  const live = manager.get(created.id);

  await live.sendUser({ text: "Initial turn before switching settings" });
  await waitFor(() => live.state === "idle", { label: "initial turn idle" });

  await live.control("setModel", { model: "alt-provider/model-beta" });
  await live.control("setEffort", { effort: "max" });
  await live.control("setPermissionMode", { mode: "guarded" });

  // Persist controls in UiStore (mirroring POST /api/sessions/:id/control in server/index.mjs).
  await store.patchSessionMeta(created.id, {
    model: live.meta.model,
    effort: live.meta.effort,
    permissionMode: live.meta.permissionMode,
  });

  assert.equal(live.meta.model, "alt-provider/model-beta");
  assert.equal(live.meta.effort, "max");
  assert.equal(live.meta.permissionMode, "guarded");
  assert.equal(live.summary().init.model, "alt-provider/model-beta");
  assert.equal(live.summary().init.permissionMode, "guarded");
  assert.equal(live.summary().init.effort, "max");

  // Context & usage controls return structured token data without cost or rate limits.
  const ctx = await live.control("context");
  assert.equal(ctx.maxTokens, 200_000);
  assert.ok(ctx.totalTokens > 0);
  assert.ok(ctx.categories.some((c) => c.id === "system_prompt"));

  const usage = await live.control("usage");
  assert.equal(usage.rate_limits_available, false);
  assert.equal(usage.session.total_cost_usd, null);
  assert.ok(usage.session.model_usage["alt-provider/model-beta"].inputTokens > 0);

  // Unsupported controls throw 501 UnsupportedError.
  for (const op of ["rewind", "applyFlagSettings", "nonexistentControl"]) {
    await assert.rejects(
      live.control(op, {}),
      (err) => err instanceof UnsupportedError && err.status === 501,
    );
  }

  // Verify CAS `stale` retries happened and succeeded!
  const beforeResumeState = readFakeState();
  const staleEntries = beforeResumeState.recordedCommands.filter((c) => c.status === "stale");
  assert.equal(staleEntries.length, 2, "two simulated stale CAS responses were retried with revisionAtDecision");

  // Simulate full cold resume: close session, remove from memory manager, shut down child process,
  // then mutate stored ZCode config to old defaults on disk so we can verify `applyStoredControls()`
  // re-applies `model`, `permissionMode` and `effort` over V4 CAS when reopened!
  await live.close();
  manager.sessions.delete(created.id);
  await agents.get("zcode").instance.shutdown();

  const mutated = readFakeState();
  mutated.sessions[created.id].config.provider = "example-provider";
  mutated.sessions[created.id].config.model = "model-alpha";
  mutated.sessions[created.id].config.thought = "low";
  mutated.sessions[created.id].config.mode = "build";
  writeFileSync(join(projectDir, "..", "fake-zcode-state.json"), JSON.stringify(mutated, null, 2));

  const storedMeta = store.sessionMeta(created.id);
  const resumed = manager.open({
    id: created.id,
    cwd: projectDir,
    persisted: true,
    meta: { ...storedMeta, agentId: "zcode" },
  });
  await resumed.start();

  const afterResumeState = readFakeState();
  assert.equal(afterResumeState.sessions[created.id].config.provider, "alt-provider");
  assert.equal(afterResumeState.sessions[created.id].config.model, "model-beta");
  assert.equal(afterResumeState.sessions[created.id].config.thought, "max");
  assert.equal(afterResumeState.sessions[created.id].config.mode, "guarded");
  assert.equal(resumed.summary().init.model, "alt-provider/model-beta");
  assert.equal(resumed.summary().init.permissionMode, "guarded");
  assert.equal(resumed.summary().init.effort, "max");
});

test("unexpected child process exit emits wh_error and wh_closed, and the next message restarts cleanly", async (t) => {
  const { projectDir, routes, manager, readFakeState } = await setupZcodeHarness(t);
  const created = await routes.createSession({ cwd: projectDir, meta: { agentId: "zcode" } });
  const live = manager.get(created.id);

  const conv = createConversation(created.id);
  const events = [];
  live.on("event", ({ msg }) => {
    events.push(msg);
    applyMessage(conv, msg);
  });

  await live.sendUser({ text: "First normal turn" });
  await waitFor(() => live.state === "idle", { label: "normal turn before crash" });

  // Trigger an unexpected process crash (`process.exit(2)` with stderr).
  await live.sendUser({ text: "Trigger [crash] now" });
  await waitFor(() => live.state === "closed" && !live.alive, { label: "session closed on child exit" });

  const errEvent = events.find((m) => m.type === "wh_error" && m.where === "process");
  assert.ok(errEvent, "wh_error with where='process' was emitted");
  assert.match(errEvent.message, /exited unexpectedly/i);
  assert.ok(
    (errEvent.stderr || []).some((line) => line.includes("fatal simulated crash in zcode")),
    "stderr output from crashing child was attached to wh_error",
  );
  assert.ok(events.some((m) => m.type === "wh_closed"), "wh_closed was emitted");
  assert.equal(conv.state, "closed");

  // Sending the next message spawns a new child process and resumes the session cleanly!
  await live.sendUser({ text: "Recover after crash" });
  await waitFor(() => live.state === "idle", { label: "recovered turn idle" });
  assert.equal(live.alive, true);
  assert.equal(conv.state, "idle");

  const asstTexts = conv.items
    .filter((i) => i.kind === "assistant")
    .flatMap((i) => i.blocks.filter((b) => b.type === "text").map((b) => b.text));
  assert.equal(asstTexts[asstTexts.length - 1], "Hello from ZCode!");

  const fakeState = readFakeState();
  assert.equal(fakeState.spawns.length, 2, "second child process spawned automatically after crash");
});

test("state file writes are atomic under concurrent reads and leave no temp files", async (t) => {
  const { root, projectDir, stateFile, routes, manager } = await setupZcodeHarness(t);

  const created = await routes.createSession({ cwd: projectDir, meta: { agentId: "zcode" } });
  const live = manager.get(created.id);
  await live.sendUser({ text: "Initial turn" });
  await waitFor(() => live.state === "idle", { label: "initial turn idle" });

  const stopBuf = new SharedArrayBuffer(4);
  const stopFlag = new Int32Array(stopBuf);
  const workerCode = `
    const { readFileSync } = require("node:fs");
    const { parentPort, workerData } = require("node:worker_threads");
    const stop = new Int32Array(workerData.stopBuf);
    const pause = new Int32Array(new SharedArrayBuffer(4));
    let reads = 0;
    parentPort.postMessage({ ready: true });
    try {
      while (Atomics.load(stop, 0) === 0) {
        const parsed = JSON.parse(readFileSync(workerData.stateFile, "utf8"));
        if (!Array.isArray(parsed.spawns)) throw new Error("corrupt state shape");
        reads += 1;
        if (process.platform === "win32" && reads % 10 === 0) {
          Atomics.wait(pause, 0, 0, 1);
        }
      }
      parentPort.postMessage({ ok: true, reads });
    } catch (error) {
      parentPort.postMessage({ ok: false, error: error.stack || error.message });
    }
  `;

  let isReady = false;
  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => {
    resolveReady = () => {
      isReady = true;
      resolve();
    };
    rejectReady = reject;
  });
  let settledResult = false;
  let resolveResult;
  const done = new Promise((resolve) => {
    resolveResult = (val) => {
      if (settledResult) return;
      settledResult = true;
      resolve(val);
    };
  });
  const reader = new Worker(workerCode, {
    eval: true,
    workerData: { stateFile, stopBuf },
  });
  reader.on("message", (msg) => {
    if (msg?.ready) resolveReady();
    else resolveResult(msg);
  });
  reader.on("error", (err) => {
    resolveResult({ ok: false, error: err.stack || err.message });
    if (!isReady) rejectReady(err);
  });
  reader.on("exit", (code) => {
    const err = new Error(`worker exited before ready (code ${code})`);
    resolveResult({ ok: false, error: err.message });
    if (!isReady) rejectReady(err);
  });

  await ready;
  try {
    for (let i = 0; i < 8; i += 1) {
      await live.sendUser({ text: `Concurrent turn ${i}` });
      await waitFor(() => live.state === "idle", { label: `concurrent turn ${i}` });
      await routes.listSessions({ cwd: projectDir, force: true });
    }
  } finally {
    Atomics.store(stopFlag, 0, 1);
  }

  const result = await done;
  await reader.terminate();
  assert.equal(result.ok, true, result.error || "concurrent state reads should never see partial JSON");
  assert.ok(result.reads > 0, "worker performed concurrent reads while fake server wrote state");
  assert.deepEqual(
    readdirSync(root).filter((name) => name.endsWith(".tmp")),
    [],
    "no temporary state files left behind",
  );
});
