import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../server/lib/config.mjs";
import { UiStore } from "../server/lib/ui-store.mjs";
import { SessionManager } from "../server/lib/session-manager.mjs";
import { createAgentRegistry } from "../server/lib/agents.mjs";
import { createAgentRoutes } from "../server/lib/agent-routes.mjs";
import { UnsupportedError } from "../server/lib/drivers/agent-session.mjs";
import {
  CODEX_PERMISSION_MODES,
  CODEX_UNSANDBOXED_PERMISSION_MODES,
  buildCodexArgs,
  encodeTomlValue,
  parseProfileToml,
} from "../server/lib/drivers/codex.mjs";
import { applyMessage, createConversation, loadHistory } from "../web/js/chat/reducer.js";

const fakeServerPath = fileURLToPath(new URL("./fixtures/fake-codex-server.mjs", import.meta.url));
const makeTmp = () => mkdtempSync(join(tmpdir(), "any-agent-gui-codex-test-"));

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

async function waitFor(predicate, { timeoutMs = 4_000, stepMs = 15, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function setupCodexHarness({
  brokenSandbox = false,
  profileToml = null,
  profileName = "work",
  agentOptions = {},
  agentEnvExtra = {},
  seededThreads = {},
  idleMs = 60_000,
} = {}) {
  const dir = makeTmp();
  const projectDir = join(dir, "project");
  const codexHome = join(dir, "codex-home");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(codexHome, { recursive: true });

  if (profileToml !== null) {
    writeFileSync(join(codexHome, `${profileName}.config.toml`), profileToml, "utf8");
  }

  const stateFile = join(dir, "fake-codex-state.json");
  if (Object.keys(seededThreads).length) {
    writeFileSync(stateFile, JSON.stringify({
      spawns: 0,
      nextThreadSeq: 100,
      nextTurnSeq: 100,
      threads: seededThreads,
      calls: [],
    }));
  }

  const serverArgs = [fakeServerPath, "--codex-server", `--state-file=${stateFile}`];
  if (brokenSandbox) serverArgs.push("--broken-sandbox");

  const cfgFile = join(dir, "any-agent-gui.config.json");
  writeFileSync(cfgFile, JSON.stringify({
    defaultAgent: "codex",
    agents: {
      codex: {
        driver: "codex",
        label: "Codex",
        command: process.execPath,
        args: serverArgs,
        env: {
          CODEX_HOME: codexHome,
          ...agentEnvExtra,
        },
        options: {
          idleMs,
          ...(profileToml !== null ? { profile: profileName } : {}),
          ...agentOptions,
        },
      },
    },
  }));

  const config = loadConfig({ argv: ["--config", cfgFile], env: { PATH: "" }, home: dir, cwd: projectDir });
  const store = await new UiStore(join(dir, "ui-state.json")).load();
  const manager = new SessionManager(config, { prefs: () => store.data.prefs, query: () => { throw new Error("no claude"); } });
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
    listTimeoutMs: 2_000,
    listCacheMs: 0,
    catalogCacheMs: 0,
  });

  const readState = () => (existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : null);

  const cleanup = async () => {
    await agents.shutdown();
    rmSync(dir, { recursive: true, force: true });
  };

  return { dir, projectDir, codexHome, stateFile, config, store, manager, agents, routes, readState, cleanup };
}

test("TOML profile reader and buildCodexArgs flatten keys, skip tui.*, and merge options.config", () => {
  const dir = makeTmp();
  try {
    const codexHome = join(dir, ".codex");
    mkdirSync(codexHome, { recursive: true });
    const toml = [
      "# Example Codex profile",
      'model_provider = "example-provider" # trailing comment',
      'model = "gpt-5.6-codex"',
      "model_context_window = 872_000",
      "temperature = 0.25",
      "hide_agent_reasoning = false",
      'project_root_markers = [".git", "package.json",]',
      "features.web_search = true",
      "",
      "[tui]",
      "animations = true",
      'theme = "solarized"',
      "",
      "[tui.effects]",
      "shimmer = false",
      "",
      "[model_providers.example-provider]",
      'name = "Example Gateway"',
      "supports_websockets = true",
      'wire_api = \'responses\'',
      "",
      '[projects."/tmp/project"]',
      'trust_level = "trusted"',
    ].join("\n");

    const parsed = parseProfileToml(toml);
    assert.equal(parsed.model_provider, "example-provider");
    assert.equal(parsed.model_context_window, 872000);
    assert.equal(parsed.temperature, 0.25);
    assert.equal(parsed.hide_agent_reasoning, false);
    assert.deepEqual(parsed.project_root_markers, [".git", "package.json"]);
    assert.equal(parsed.features.web_search, true);
    assert.equal(parsed.tui.animations, true);
    assert.equal(parsed.model_providers["example-provider"].wire_api, "responses");
    assert.equal(parsed.projects["/tmp/project"].trust_level, "trusted");
    assert.equal(encodeTomlValue(["a", 2, true]), '["a",2,true]');

    writeFileSync(join(codexHome, "work.config.toml"), toml, "utf8");
    const args = buildCodexArgs(
      {
        args: ["app-server"],
        options: {
          profile: "work",
          config: {
            model: "gpt-5.6-mini",
            extra_flag: 42,
          },
        },
      },
      { CODEX_HOME: codexHome },
      { home: dir },
    );

    assert.equal(args[0], "app-server");
    const pairs = [];
    for (let i = 1; i < args.length; i += 2) {
      assert.equal(args[i], "-c");
      pairs.push(args[i + 1]);
    }
    assert.ok(pairs.includes('model_provider="example-provider"'));
    assert.ok(pairs.includes('model="gpt-5.6-mini"'), "options.config overrides profile value");
    assert.ok(pairs.includes("model_context_window=872000"));
    assert.ok(pairs.includes("temperature=0.25"));
    assert.ok(pairs.includes("hide_agent_reasoning=false"));
    assert.ok(pairs.includes('project_root_markers=[".git","package.json"]'));
    assert.ok(pairs.includes("features.web_search=true"));
    assert.ok(pairs.includes('model_providers.example-provider.name="Example Gateway"'));
    assert.ok(pairs.includes('projects."/tmp/project".trust_level="trusted"'));
    assert.ok(pairs.includes("extra_flag=42"));
    assert.equal(pairs.some((p) => p.startsWith("tui.")), false, "tui table is excluded");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lazy startup, idle process shutdown, catalog (models, efforts, skills, mcp, presets), broken Linux sandbox warning, and test()", async () => {
  // 1. Working sandbox + short idle timer + profile TOML flattening
  const h1 = await setupCodexHarness({
    brokenSandbox: false,
    idleMs: 120,
    profileToml: 'model_provider = "example-provider"\n[tui]\nanimations = true\n',
    agentOptions: { config: { custom_limit: 500 } },
  });
  try {
    // No child process spawned before first use.
    assert.equal(h1.readState(), null);

    // Health check runs `--print-startup-config` without starting the persistent RPC server or calling a model.
    const check = await h1.routes.testAgent("codex");
    assert.equal(check.ok, true);
    assert.match(check.version, /0\.166\.0-fake/);

    const cat = await h1.routes.getCatalog({ cwd: h1.projectDir, agent: "codex" });
    const stateAfterCatalog = h1.readState();
    assert.equal(stateAfterCatalog.spawns, 1);
    assert.deepEqual(stateAfterCatalog.lastConfigFlags, [
      'model_provider="example-provider"',
      "custom_limit=500",
    ]);

    // initialize was called with experimentalApi: true, followed by initialized notification.
    const initCall = stateAfterCatalog.calls.find((c) => c.method === "initialize");
    assert.equal(initCall.params.capabilities.experimentalApi, true);
    assert.ok(stateAfterCatalog.calls.some((c) => c.method === "initialized"));

    // Models (hidden excluded), efforts, skills, MCP status, and all 4 permission presets.
    assert.deepEqual(cat.models.map((m) => m.value), ["gpt-5.6-codex", "gpt-5.6-mini"]);
    assert.deepEqual(cat.models[0].supportedEffortLevels, ["low", "medium", "high", "xhigh"]);
    assert.equal(cat.models[0].supportedReasoningEfforts.length, 4);
    assert.equal(cat.skills.length, 1);
    assert.equal(cat.skills[0].name, "repo-check");
    assert.equal(cat.mcp.length, 1);
    assert.equal(cat.mcp[0].name, "docs_srv");
    assert.equal(cat.mcp[0].status, "connected");
    assert.equal(cat.mcp[0].tools.length, 2);
    assert.deepEqual(cat.permissionModes, CODEX_PERMISSION_MODES);
    assert.equal(cat.capabilities.steer, true);
    assert.equal(cat.capabilities.rewind, false);
    assert.equal(cat.capabilities.commands, false);
    assert.equal(cat.capabilities.cost, false);
    assert.equal(cat.capabilities.rateLimits, false);
    assert.equal(cat.capabilities.alwaysAllow, "native");
    assert.equal(cat.capabilities.denyWithReason, true);

    // Wait for idleMs to elapse with no live session: child process stops; next request spawns #2.
    await new Promise((r) => setTimeout(r, 260));
    await h1.routes.listSessions({ cwd: h1.projectDir, force: true });
    assert.equal(h1.readState().spawns, 2, "idle child stopped and restarted on next request");
  } finally {
    await h1.cleanup();
  }

  // 2. Broken Linux sandbox (`configWarning` about bubblewrap / user namespaces):
  // `read-only` preset is omitted and presets use `danger-full-access`.
  const h2 = await setupCodexHarness({ brokenSandbox: true });
  try {
    const cat = await h2.routes.getCatalog({ cwd: h2.projectDir, agent: "codex" });
    assert.deepEqual(cat.permissionModes, CODEX_UNSANDBOXED_PERMISSION_MODES);
    assert.equal(cat.permissionModes.some((m) => m.id === "read-only"), false);

    const created = await h2.routes.createSession({
      cwd: h2.projectDir,
      meta: { agentId: "codex", permissionMode: "ask" },
    });
    const live = h2.manager.get(created.id);
    const done = new Promise((resolve) => {
      live.on("event", ({ msg }) => {
        if (msg.type === "result") resolve();
      });
    });
    await live.sendUser({ text: "hello unsandboxed" });
    await done;

    const calls = h2.readState().calls;
    const threadStart = calls.find((c) => c.method === "thread/start");
    assert.equal(threadStart.params.approvalPolicy, "untrusted");
    assert.equal(threadStart.params.sandbox, "danger-full-access");
    const turnStart = calls.find((c) => c.method === "turn/start");
    assert.deepEqual(turnStart.params.sandboxPolicy, { type: "dangerFullAccess" });
  } finally {
    await h2.cleanup();
  }
});

test("streamed rich turn (thinking, Bash output replacement, Write, ApplyPatch, WebSearch/WebFetch, subagent Task, usage/context) matches history()", async () => {
  const h = await setupCodexHarness();
  try {
    const created = await h.routes.createSession({ cwd: h.projectDir, meta: { agentId: "codex" } });
    const live = h.manager.get(created.id);
    const liveConv = createConversation(created.id);
    let sawStreamingText = false;
    let sawPartialCommandOutput = false;

    const turnDone = new Promise((resolve) => {
      live.on("event", ({ msg }) => {
        applyMessage(liveConv, msg);
        if (msg.type === "stream_event" && msg.event?.delta?.type === "text_delta") {
          sawStreamingText = true;
        }
        for (const tool of liveConv.tools.values()) {
          if (tool.name === "Bash" && tool.result?.text === "line2\n") {
            sawPartialCommandOutput = true;
          }
        }
        if (msg.type === "result") resolve();
      });
    });

    await live.sendUser({ text: "Run [rich-turn]" });
    await turnDone;

    assert.equal(sawStreamingText, true, "reply text streamed incrementally");
    assert.equal(sawPartialCommandOutput, true, "command outputDelta streamed before completion");
    assert.equal(live.state, "idle");
    assert.equal(liveConv.state, "idle");

    // Verify usage on result and via `context` / `usage` controls.
    assert.equal(live.lastResult.is_error, false);
    assert.equal(live.lastResult.usage.input_tokens, 4000);
    assert.equal(live.lastResult.usage.cache_read_input_tokens, 1400);
    assert.equal(live.lastResult.usage.output_tokens, 120);

    const ctxUsage = await live.control("context");
    assert.equal(ctxUsage.totalTokens, 5520);
    assert.equal(ctxUsage.maxTokens, 258400);
    assert.ok(ctxUsage.percentage > 0);

    const sessionUsage = await live.control("usage");
    assert.ok(sessionUsage.session.model_usage["gpt-5.6-codex"]);

    // Verify every card in liveConv!
    const liveTools = [...liveConv.tools.values()];
    const mainBash = liveTools.find((t) => t.name === "Bash" && !t.parentToolUseId);
    assert.equal(mainBash.input.command, "printf 'line1\\nline2\\nline3\\n'", "unwrapped commandActions[].command shown");
    assert.equal(mainBash.status, "done");
    assert.equal(mainBash.result.text, "line1\nline2\nline3\n", "streamed output replaced with full aggregatedOutput");

    const writeTool = liveTools.find((t) => t.name === "Write");
    assert.deepEqual(writeTool.input, { file_path: "/tmp/project/created.txt", content: "hello world\n" });
    assert.equal(writeTool.status, "done");

    const patchTool = liveTools.find((t) => t.name === "ApplyPatch");
    assert.deepEqual(patchTool.input, {
      files: [
        { file_path: "/tmp/project/a.js", kind: "update", diff: "@@ -1 +1 @@\n-old\n+new\n" },
        { file_path: "/tmp/project/old.js", kind: "move", move_path: "/tmp/project/new.js", diff: "@@ -1 +1 @@\n-x\n+y\n" },
      ],
    });
    assert.equal(patchTool.status, "done");

    const webSearch = liveTools.find((t) => t.name === "WebSearch");
    assert.equal(webSearch.input.query, "codex protocol");
    const webFetch = liveTools.find((t) => t.name === "WebFetch");
    assert.equal(webFetch.input.url, "https://example.com/docs");

    const taskTool = liveTools.find((t) => t.name === "Task");
    assert.equal(taskTool.input.description, "helper_agent");
    assert.equal(taskTool.status, "done");
    assert.equal(taskTool.children.length, 1);
    assert.deepEqual(taskTool.notes, ["Checked src folder."]);
    const childBash = liveConv.tools.get(taskTool.children[0]);
    assert.equal(childBash.name, "Bash");
    assert.equal(childBash.input.command, "ls src");
    assert.equal(childBash.result.text, "index.mjs\n");

    // Now load history via GET /api/sessions/:id and fold through loadHistory():
    // must contain no stream_events and produce the exact same conversation structure!
    const snap = await h.routes.getSession(created.id, { cwd: h.projectDir });
    assert.equal(snap.history.some((m) => m.type === "stream_event"), false, "no stream_events in history");

    const histConv = createConversation(created.id);
    loadHistory(histConv, snap.history);

    const summarizeConv = (conv) => ({
      kinds: conv.items.map((item) => item.kind),
      userTexts: conv.items.filter((i) => i.kind === "user").map((i) => i.text),
      assistantBlocks: conv.items
        .filter((i) => i.kind === "assistant")
        .map((i) =>
          i.blocks.map((b) =>
            b.type === "tool"
              ? { type: "tool", id: b.toolUseId, name: conv.tools.get(b.toolUseId)?.name }
              : { type: b.type, text: b.text, streaming: b.streaming },
          ),
        ),
      tools: [...conv.tools.values()].map((t) => ({
        id: t.id,
        name: t.name,
        input: t.input,
        status: t.status,
        output: t.result?.text ?? "",
        children: t.children,
        notes: t.notes || [],
      })),
      results: conv.items.filter((i) => i.kind === "result").map((r) => ({ isError: r.isError, subtype: r.subtype })),
    });

    assert.deepEqual(summarizeConv(histConv), summarizeConv(liveConv));

    // A brand-new thread with zero turns answers -32601 on turns/list and items/list -> empty history [].
    const codexDriver = h.agents.get("codex").instance;
    const emptyHist = await codexDriver.history("thr_nonexistent_empty");
    assert.deepEqual(emptyHist, []);
  } finally {
    await h.cleanup();
  }
});

test("approvals: allow, allow-for-session (acceptForSession), deny, deny-with-reason (decline + turn/steer), and serverRequest/resolved", async () => {
  const h = await setupCodexHarness();
  try {
    const created = await h.routes.createSession({ cwd: h.projectDir, meta: { agentId: "codex" } });
    const live = h.manager.get(created.id);
    const conv = createConversation(created.id);
    let pendingReq = null;
    let resolvedEvents = [];
    let turnFinished = null;

    live.on("event", ({ msg }) => {
      applyMessage(conv, msg);
      if (msg.type === "wh_request") pendingReq = msg.request;
      if (msg.type === "wh_request_resolved") {
        resolvedEvents.push(msg);
        if (pendingReq?.id === msg.id) pendingReq = null;
      }
      if (msg.type === "result" && turnFinished) turnFinished();
    });

    const nextResult = () => new Promise((resolve) => { turnFinished = resolve; });

    // 1. Allow once -> `accept`
    let done = nextResult();
    await live.sendUser({ text: "first [approve-cmd]" });
    await waitFor(() => pendingReq, { label: "first command approval" });
    assert.equal(pendingReq.toolName, "Bash");
    assert.equal(pendingReq.input.command, "echo approved > out.txt");
    assert.equal(conv.tools.get(pendingReq.toolUseID).awaiting, pendingReq.id);
    const req1Id = pendingReq.id;
    const tool1Id = pendingReq.toolUseID;
    pendingReq = null;
    live.respond(req1Id, { behavior: "allow" });
    await done;
    assert.equal(conv.tools.get(tool1Id).status, "done");
    assert.equal(conv.tools.get(tool1Id).result.text, "approved\n");

    // 2. Deny without custom reason -> `decline` (no turn/steer)
    done = nextResult();
    await live.sendUser({ text: "second [approve-cmd]" });
    await waitFor(() => pendingReq, { label: "deny approval" });
    const req2Id = pendingReq.id;
    const tool2Id = pendingReq.toolUseID;
    pendingReq = null;
    live.respond(req2Id, { behavior: "deny" });
    await done;
    assert.equal(conv.tools.get(tool2Id).status, "denied");

    // 3. Deny WITH reason -> `decline` followed by `turn/steer` with the reason!
    done = nextResult();
    await live.sendUser({ text: "third [approve-cmd] [expect-reason]" });
    await waitFor(() => pendingReq, { label: "deny-with-reason approval" });
    const req3Id = pendingReq.id;
    const tool3Id = pendingReq.toolUseID;
    pendingReq = null;
    live.respond(req3Id, { behavior: "deny", message: "Write to /tmp/safe.txt instead" });
    await done;
    assert.equal(conv.tools.get(tool3Id).status, "denied");
    const lastAssistant = conv.items.filter((i) => i.kind === "assistant").at(-1);
    assert.match(lastAssistant.blocks.find((b) => b.type === "text").text, /Understood reason: Write to \/tmp\/safe\.txt instead/);

    // 4. External resolution (`serverRequest/resolved`) clears pending request automatically.
    resolvedEvents = [];
    done = nextResult();
    await live.sendUser({ text: "fourth [approve-cmd] [external-resolve]" });
    await waitFor(() => pendingReq, { label: "external-resolve pending request" });
    const extReqId = pendingReq.id;
    const extToolId = pendingReq.toolUseID;
    await done;
    assert.ok(resolvedEvents.some((e) => e.id === extReqId));
    assert.equal(conv.tools.get(extToolId).status, "done");
    assert.equal(pendingReq, null);
    assert.equal(conv.requests.size, 0);
    assert.equal(live.pending.size, 0);

    // 5. Allow for session (`updatedPermissions`) -> `acceptForSession`; subsequent command runs without prompting.
    done = nextResult();
    await live.sendUser({ text: "fifth [approve-cmd]" });
    await waitFor(() => pendingReq, { label: "allow-for-session approval" });
    const req5 = pendingReq;
    pendingReq = null;
    live.respond(req5.id, { behavior: "allow", updatedPermissions: req5.suggestions });
    await done;
    assert.equal(conv.tools.get(req5.toolUseID).status, "done");

    done = nextResult();
    await live.sendUser({ text: "sixth [approve-cmd]" });
    await done;
    assert.equal(pendingReq, null, "acceptForSession cached approval natively in codex app-server");
  } finally {
    await h.cleanup();
  }
});

test("interactive suite: TodoWrite (turn/plan/updated), AskUserQuestion (requestUserInput), fileChange approval, MCP elicitation, and ExitPlanMode (plan)", async () => {
  const h = await setupCodexHarness();
  try {
    const created = await h.routes.createSession({ cwd: h.projectDir, meta: { agentId: "codex" } });
    const live = h.manager.get(created.id);
    const conv = createConversation(created.id);

    const done = new Promise((resolve) => {
      live.on("event", ({ msg }) => {
        applyMessage(conv, msg);
        if (msg.type === "wh_request") {
          const req = msg.request;
          if (req.kind === "permission" && req.toolName === "AskUserQuestion") {
            live.respond(req.id, {
              behavior: "allow",
              updatedInput: {
                ...req.input,
                answers: { "Which config format should we use?": "TOML (Recommended)" },
              },
              toolUseID: req.toolUseID,
            });
          } else if (req.kind === "permission" && req.toolName === "Write") {
            live.respond(req.id, { behavior: "allow", toolUseID: req.toolUseID });
          } else if (req.kind === "elicitation") {
            live.respond(req.id, { action: "accept", content: {} });
          }
        }
        if (msg.type === "result") resolve();
      });
    });

    await live.sendUser({ text: "Run [interactive-suite]" });
    await done;

    // 1. TodoWrite updated conv.todos
    assert.deepEqual(
      conv.todos.map((t) => ({ content: t.content, status: t.status })),
      [
        { content: "Inspect config", status: "completed" },
        { content: "Update files", status: "in_progress" },
        { content: "Run checks", status: "pending" },
      ],
    );

    const tools = [...conv.tools.values()];
    // 2. AskUserQuestion answered and structured answers recorded
    const askTool = tools.find((t) => t.name === "AskUserQuestion");
    assert.equal(askTool.status, "done");
    assert.equal(askTool.structured.answers["Which config format should we use?"], "TOML (Recommended)");

    // 3. FileChange approved -> Write card with answer interpolated
    const writeTool = tools.find((t) => t.name === "Write");
    assert.equal(writeTool.status, "done");
    assert.equal(writeTool.input.content, "format=TOML (Recommended)\n");

    // 4. MCP tool approved via elicitation -> mcp__docs_srv__save_note
    const mcpTool = tools.find((t) => t.name === "mcp__docs_srv__save_note");
    assert.equal(mcpTool.status, "done");
    assert.equal(mcpTool.result.text, "note stored");

    // 5. Plan streamed into ExitPlanMode
    const planTool = tools.find((t) => t.name === "ExitPlanMode");
    assert.equal(planTool.status, "done");
    assert.equal(planTool.input.plan, "# Proposed Plan\n1. Ship driver\n");
  } finally {
    await h.cleanup();
  }
});

test("steer while busy, interrupt, localImage temp file cleanup & inline text files, and api_retry + failed turn", async () => {
  const h = await setupCodexHarness();
  try {
    const created = await h.routes.createSession({ cwd: h.projectDir, meta: { agentId: "codex" } });
    const live = h.manager.get(created.id);
    const conv = createConversation(created.id);
    let resolveTurn = null;
    live.on("event", ({ msg }) => {
      applyMessage(conv, msg);
      if (msg.type === "result" && resolveTurn) resolveTurn(msg);
    });
    const nextResult = () => new Promise((resolve) => { resolveTurn = resolve; });

    // 1. Steer while turn is running (`turn/steer`)
    let done = nextResult();
    await live.sendUser({ text: "start [wait-steer]" });
    await waitFor(() => live.activeTurnId, { label: "active turn id" });
    await live.sendUser({ text: "extra instruction" });
    await done;
    assert.ok(h.readState().calls.some((c) => c.method === "turn/steer"));
    const steeredReply = conv.items.filter((i) => i.kind === "assistant").at(-1);
    assert.equal(steeredReply.blocks[0].text, "Steered with: extra instruction");

    // 2. Interrupt a running turn (`turn/interrupt`)
    done = nextResult();
    await live.sendUser({ text: "please [hang]" });
    await waitFor(() => [...conv.tools.values()].some((t) => t.input?.command === "sleep 60"), { label: "running sleep command" });
    const intRes = await live.interrupt();
    assert.equal(intRes.interrupted, true);
    await done;
    assert.equal(live.state, "idle");
    assert.equal(conv.state, "idle");
    assert.ok(h.readState().calls.some((c) => c.method === "turn/interrupt"));

    // 3. Pasted image (`localImage` temp file written, read by server, then removed on turn completion) + attached text file inline
    done = nextResult();
    const tinyPngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const noteBase64 = Buffer.from("hello from note", "utf8").toString("base64");
    await live.sendUser({
      text: "Inspect attachments",
      images: [
        { mediaType: "image/png", name: "shot.png", data: tinyPngBase64 },
        { mediaType: "text/plain", name: "notes.txt", data: noteBase64 },
      ],
    });
    await done;
    const checks = h.readState().lastImageChecks;
    assert.equal(checks.length, 1);
    assert.equal(checks[0].exists, true, "temp localImage file existed during turn/start");
    assert.ok(checks[0].bytes > 20);
    await waitFor(() => !existsSync(checks[0].path), { label: "temp localImage cleanup" });
    const attachTurn = h.readState().calls.filter((c) => c.method === "turn/start").at(-1);
    const sentText = attachTurn.params.input.find((p) => p.type === "text").text;
    assert.match(sentText, /<file name="notes\.txt">\nhello from note\n<\/file>/);

    // 4. `willRetry: true` errors fold into a single `api_retry` notice; `status: "failed"` produces an error result.
    done = nextResult();
    await live.sendUser({ text: "trigger [retry-fail]" });
    const failResult = await done;
    assert.equal(failResult.is_error, true);
    const retryNotices = conv.items.filter((i) => i.kind === "notice" && i.subtype === "retry");
    assert.equal(retryNotices.length, 1, "multiple api_retry events folded into one notice");
    assert.equal(retryNotices[0].text, "API retry 2/3 (HTTP 503)");
    const lastResItem = conv.items.at(-1);
    assert.equal(lastResItem.kind, "result");
    assert.equal(lastResItem.isError, true);
    assert.match(lastResItem.text, /503 Service Unavailable/);
  } finally {
    await h.cleanup();
  }
});

test("session listing with pagination, rename/fork/delete, controls persisted across resume, 501 for unsupported ops, and crash recovery", async () => {
  const folderA = "/tmp/project-a";
  const folderB = "/tmp/project-b";
  const mkSeed = (id, cwd, updatedAt, preview, name = null) => ({
    thread: {
      id,
      sessionId: id,
      preview,
      cwd,
      name,
      source: "cli",
      modelProvider: "example-provider",
      model: "gpt-5.6-codex",
      reasoningEffort: "medium",
      createdAt: updatedAt - 10,
      updatedAt,
      seeded: true,
    },
    turns: [],
    items: [],
  });

  const h = await setupCodexHarness({
    seededThreads: {
      thr_a1: mkSeed("thr_a1", folderA, 1797257100, "First prompt A1"),
      thr_a2: mkSeed("thr_a2", folderA, 1797257200, "Second prompt A2", "Named A2"),
      thr_a3: mkSeed("thr_a3", folderA, 1797257300, "Third prompt A3"),
      thr_b1: mkSeed("thr_b1", folderB, 1797257400, "Other folder B1"),
    },
  });

  try {
    // 1. Listing filters by folder and pages across 2-item pages up to `limit`.
    const allA = await h.routes.listSessions({ cwd: folderA, limit: 10 });
    assert.deepEqual(
      allA.sessions.map((s) => ({ id: s.id, title: s.title })),
      [
        { id: "codex~thr_a3", title: "Third prompt A3" },
        { id: "codex~thr_a2", title: "Named A2" },
        { id: "codex~thr_a1", title: "First prompt A1" },
      ],
    );
    const cappedA = await h.routes.listSessions({ cwd: folderA, limit: 2 });
    assert.equal(cappedA.sessions.length, 2);

    const listCall = h.readState().calls.find((c) => c.method === "thread/list");
    assert.deepEqual(listCall.params.modelProviders, []);
    assert.deepEqual(listCall.params.sourceKinds, ["cli", "vscode", "exec"]);
    assert.equal(listCall.params.sortKey, "updated_at");

    // 2. Rename, fork, and delete dispatch to Codex RPCs.
    await h.routes.renameSession("codex~thr_a1", { title: "Renamed A1", cwd: folderA });
    const afterRename = await h.routes.listSessions({ cwd: folderA });
    assert.equal(afterRename.sessions.find((s) => s.id === "codex~thr_a1").title, "Renamed A1");

    const forked = await h.routes.forkSession("codex~thr_a1", { cwd: folderA, title: "Forked A1" });
    assert.match(forked.sessionId, /^codex~thr_/);

    await h.routes.deleteSession("codex~thr_a2", { cwd: folderA });
    const afterDelete = await h.routes.listSessions({ cwd: folderA });
    assert.equal(afterDelete.sessions.some((s) => s.id === "codex~thr_a2"), false);

    // 3. Controls (`setModel`, `setEffort`, `setPermissionMode`), unsupported ops → 501, and re-applying after resume.
    const created = await h.routes.createSession({ cwd: h.projectDir, meta: { agentId: "codex" } });
    const live = h.manager.get(created.id);
    const waitResult = (session) =>
      new Promise((resolve) => {
        const onEvent = ({ msg }) => {
          if (msg.type === "result") {
            session.off("event", onEvent);
            resolve(msg);
          }
        };
        session.on("event", onEvent);
      });

    let done = waitResult(live);
    await live.sendUser({ text: "Initial turn" });
    await done;
    const nativeId = live.nativeId;
    assert.ok(nativeId);

    await live.control("setModel", { model: "gpt-5.6-mini" });
    await live.control("setEffort", { effort: "high" });
    await live.control("setPermissionMode", { mode: "auto" });
    await h.store.patchSessionMeta(created.id, {
      model: live.meta.model,
      effort: live.meta.effort,
      permissionMode: live.meta.permissionMode,
    });

    // Unsupported controls answer 501 UnsupportedError.
    await assert.rejects(
      live.control("rewind", { userMessageId: "u1" }),
      (err) => err instanceof UnsupportedError && err.status === 501,
    );
    await assert.rejects(
      live.control("commands"),
      (err) => err instanceof UnsupportedError && err.status === 501,
    );

    // Close and reopen/resume the session: model, effort, and permissionMode must be re-applied!
    await live.close();
    h.manager.sessions.delete(created.id);

    const resumed = h.manager.open({
      id: created.id,
      cwd: h.projectDir,
      persisted: true,
      meta: h.store.sessionMeta(created.id),
    });
    done = waitResult(resumed);
    await resumed.sendUser({ text: "Turn after resume" });
    await done;

    const stateAfterResume = h.readState();
    const resumeCall = stateAfterResume.calls.filter((c) => c.method === "thread/resume").at(-1);
    assert.equal(resumeCall.params.threadId, nativeId);
    assert.equal(resumeCall.params.model, "gpt-5.6-mini");
    assert.deepEqual(resumeCall.params.config, { model_reasoning_effort: "high" });
    assert.equal(resumeCall.params.approvalPolicy, "on-request");
    assert.equal(resumeCall.params.sandbox, "workspace-write");

    const turnAfterResume = stateAfterResume.calls.filter((c) => c.method === "turn/start").at(-1);
    assert.equal(turnAfterResume.params.model, "gpt-5.6-mini");
    assert.equal(turnAfterResume.params.effort, "high");
    assert.equal(turnAfterResume.params.approvalPolicy, "on-request");
    assert.equal(turnAfterResume.params.sandboxPolicy.type, "workspaceWrite");

    // 4. Child process exiting unexpectedly: reports `wh_error` + `wh_closed`; next message starts a new process and resumes!
    const crashConv = createConversation(created.id);
    let sawProcessError = false;
    let sawClosed = false;
    resumed.on("event", ({ msg }) => {
      applyMessage(crashConv, msg);
      if (msg.type === "wh_error" && msg.where === "process") sawProcessError = true;
      if (msg.type === "wh_closed") sawClosed = true;
    });

    const spawnsBeforeCrash = h.readState().spawns;
    await resumed.sendUser({ text: "trigger [crash]" });
    await waitFor(() => sawClosed, { label: "unexpected exit wh_closed" });
    assert.equal(sawProcessError, true);
    assert.equal(resumed.alive, false);
    assert.equal(resumed.state, "closed");
    assert.equal(crashConv.state, "closed");
    const errNotice = crashConv.items.find((i) => i.kind === "notice" && i.level === "error");
    assert.ok(errNotice);
    assert.match(errNotice.detail, /simulated codex panic/);

    // Next message restarts `codex app-server`, resumes the thread, and completes cleanly!
    done = waitResult(resumed);
    await resumed.sendUser({ text: "Recovered after crash" });
    await done;
    assert.equal(h.readState().spawns, spawnsBeforeCrash + 1);
    assert.equal(resumed.alive, true);
    assert.equal(resumed.state, "idle");
    assert.equal(crashConv.state, "idle");
    const recoveredReply = crashConv.items.filter((i) => i.kind === "assistant").at(-1);
    assert.equal(recoveredReply.blocks[0].text, "Reply: Recovered after crash");
  } finally {
    await h.cleanup();
  }
});
