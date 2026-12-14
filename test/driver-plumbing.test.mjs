import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../server/lib/config.mjs";
import { UiStore } from "../server/lib/ui-store.mjs";
import { SessionManager } from "../server/lib/session-manager.mjs";
import { createAgentRegistry } from "../server/lib/agents.mjs";
import { createAgentRoutes } from "../server/lib/agent-routes.mjs";
import { AgentSession, UnsupportedError } from "../server/lib/drivers/agent-session.mjs";
import * as sdk from "../server/lib/drivers/sdk-shape.mjs";
import { applyMessage, createConversation } from "../web/js/chat/reducer.js";

const tmp = () => mkdtempSync(join(tmpdir(), "any-agent-gui-plumbing-"));
const RM_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 };

/**
 * In-process fake driver exercising every hook of the driver contract:
 * session creation, nativeId assignment on start, streaming reply, tool call + permission round trip,
 * result, history, info, catalog, and configurable rename/remove/fork support.
 */
function makeFakeDriverFactory({
  supportMutations = true,
  supportEffort = false,
  failList = false,
  slowListMs = 0,
  initialSessions = [],
} = {}) {
  const records = new Map(); // nativeId -> { sessionId, cwd, customTitle, firstPrompt, lastModified, createdAt, messages }
  for (const item of initialSessions) {
    records.set(item.sessionId, { ...item, messages: item.messages || [] });
  }
  const calls = { catalog: 0, rename: [], remove: [], fork: [], shutdown: 0, controls: [] };

  const capabilities = Object.freeze({
    images: true,
    files: true,
    interrupt: true,
    steer: false,
    resume: true,
    fork: supportMutations,
    rename: supportMutations,
    delete: supportMutations,
    rewind: false,
    models: true,
    effort: supportEffort,
    permissionModes: [{ id: "default", label: "Ask", description: "Ask before running commands" }],
    approvals: "ask",
    alwaysAllow: "emulated",
    denyWithReason: true,
    askUser: false,
    planMode: false,
    subagents: true,
    todos: true,
    usage: false,
    contextUsage: false,
    rateLimits: false,
    cost: false,
    commands: true,
    mcpStatus: false,
    skills: false,
    claudeOnly: false,
  });

  class FakeSession extends AgentSession {
    async onStart() {
      if (!this.nativeId) {
        await this.setNativeId(`native_${this.id.slice(0, 8)}`);
      }
      if (!records.has(this.nativeId)) {
        const now = Date.now();
        records.set(this.nativeId, {
          sessionId: this.nativeId,
          cwd: this.cwd,
          customTitle: this.meta.title || "",
          firstPrompt: "",
          lastModified: now,
          createdAt: now,
          messages: [],
        });
      }
      this.emitMessage(sdk.init({
        sessionId: this.id,
        model: this.meta.model || "fake-model-1",
        permissionMode: this.meta.permissionMode || "default",
        tools: ["Bash", "Read"],
      }));
    }

    async onControl(op, args) {
      calls.controls.push({ id: this.id, op, args });
      if (op === "models") return [{ value: "fake-model-1", displayName: "Fake Model 1" }];
      if (op === "commands") return [{ name: "help", description: "Show help" }];
      return super.onControl(op, args);
    }

    async onSend({ text, uuid }) {
      const rec = records.get(this.nativeId);
      rec.firstPrompt ||= text;
      rec.lastModified = Date.now();
      rec.messages.push(sdk.userMessage(text, { uuid, sessionId: this.id }));

      // Run the turn asynchronously (like a real CLI stream) so the caller can answer wh_request via respond().
      this.turnDone = (async () => {
        const reply = sdk.createReply({
          id: `msg_${uuid}`,
          model: this.meta.model || "fake-model-1",
          sessionId: this.id,
          emit: (msg) => {
            this.emitMessage(msg);
            if (msg.type !== "stream_event") rec.messages.push(msg);
          },
        });

        reply.thinking("Checking permissions.");
        if (text.includes("needs-approval")) {
          const toolId = `tool_${uuid}`;
          reply.toolUse(toolId, "Bash", { command: "echo approved", description: "Echo test" });
          const decision = await this.requestPermission("Bash", { command: "echo approved" }, { toolUseID: toolId });
          if (decision.behavior === "allow") {
            reply.toolResult(toolId, "approved\n", false);
            reply.text("Command ran.");
          } else {
            reply.toolDenied(toolId, decision.message || "rejected");
            reply.text("Skipped command.");
          }
        } else {
          reply.text(`Echo: ${text}`);
        }
        reply.finish();
        this.emitMessage(sdk.result({
          sessionId: this.id,
          durationMs: 25,
          numTurns: 1,
          usage: { input_tokens: 12, output_tokens: 8 },
        }));
      })();
    }
  }

  function createDriver(agent, deps) {
    return {
      capabilities,
      createSession(manager, meta) {
        return new FakeSession(manager, meta, { agent, store: deps.store });
      },
      async listSessions({ cwd } = {}) {
        if (slowListMs) await new Promise((r) => setTimeout(r, slowListMs));
        if (failList) throw new Error("agent CLI crashed");
        const all = [...records.values()];
        return cwd ? all.filter((r) => r.cwd === cwd) : all;
      },
      async history(nativeId) {
        return records.get(nativeId)?.messages || [];
      },
      async info(nativeId) {
        return records.get(nativeId) || null;
      },
      async catalog({ cwd }) {
        calls.catalog += 1;
        return {
          models: [{ value: "fake-model-1", displayName: "Fake Model 1" }],
          commands: [{ name: "status", description: `Status in ${cwd}` }],
        };
      },
      ...(supportMutations
        ? {
            async rename(nativeId, title) {
              calls.rename.push({ nativeId, title });
              const rec = records.get(nativeId);
              if (!rec) throw new Error("no transcript yet");
              rec.customTitle = title;
            },
            async remove(nativeId) {
              calls.remove.push(nativeId);
              records.delete(nativeId);
            },
            async fork(nativeId) {
              const forkedNative = `${nativeId}_fork`;
              calls.fork.push({ from: nativeId, to: forkedNative });
              const orig = records.get(nativeId);
              records.set(forkedNative, {
                ...(orig || { cwd: process.cwd(), firstPrompt: "fork" }),
                sessionId: forkedNative,
                lastModified: Date.now(),
                messages: [...(orig?.messages || [])],
              });
              return { sessionId: forkedNative };
            },
          }
        : {}),
      async test() {
        return { ok: true, version: "fake 0.1.0" };
      },
      async shutdown() {
        calls.shutdown += 1;
      },
    };
  }
  createDriver.inProcess = true;
  return { createDriver, records, calls };
}

function stubClaudeDriver(claudeSessions = [], { delayMs = 0, failList = false } = {}) {
  const fn = () => ({
    capabilities: { claudeOnly: true, rename: true, delete: true, fork: true },
    createSession: () => { throw new Error("use SessionManager ClaudeSession"); },
    listSessions: async ({ cwd } = {}) => {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      if (failList) throw new Error("claude list failed");
      return (cwd ? claudeSessions.filter((s) => s.cwd === cwd) : claudeSessions).map((s) => ({ ...s, agentId: "claude" }));
    },
    history: async () => [],
    info: async (id) => claudeSessions.find((s) => s.sessionId === id) || null,
    catalog: async ({ cwd }) => ({ models: [{ value: "sonnet" }], cwd, agentId: "claude", capabilities: { claudeOnly: true } }),
    rename: async () => {},
    remove: async () => {},
    fork: async () => ({ sessionId: "claude-fork-1" }),
    test: async () => ({ ok: true, version: "claude-stub" }),
    shutdown: async () => {},
  });
  fn.inProcess = true;
  return fn;
}

function fakeClaudeQueries() {
  return () => {
    let end;
    const ended = new Promise((resolve) => { end = resolve; });
    return {
      closed: false,
      initializationResult: async () => ({ models: [] }),
      close() { this.closed = true; end(); },
      [Symbol.asyncIterator]() {
        return { next: () => ended.then(() => ({ done: true, value: undefined })) };
      },
    };
  };
}

async function setupHarness(t, {
  claudeSessions = [],
  claudeOpts = {},
  fakeOpts = {},
  extraAgents = {},
  extraDrivers = {},
  listTimeoutMs = 80,
  listCacheMs = 5_000,
} = {}) {
  const dir = tmp();
  let store;
  let manager;
  let agents;
  t.after(async () => {
    if (manager) {
      await Promise.allSettled([...manager.sessions.values()].map((s) => s.close()));
      manager.closeAll();
    }
    if (agents) await agents.shutdown();
    if (store) await store.writing;
    rmSync(dir, RM_OPTS);
  });

  const cfgFile = join(dir, "any-agent-gui.config.json");
  writeFileSync(cfgFile, JSON.stringify({
    agents: {
      fake: { driver: "fake", label: "Fake Agent" },
      ...extraAgents,
    },
  }));
  const config = loadConfig({ argv: ["--config", cfgFile], env: { PATH: "" }, home: dir, cwd: dir });
  store = await new UiStore(join(dir, "ui-state.json")).load();
  manager = new SessionManager(config, { prefs: () => store.data.prefs, query: fakeClaudeQueries() });
  clearInterval(manager.reaper);

  const fake = makeFakeDriverFactory(fakeOpts);
  agents = createAgentRegistry(config, {
    store,
    manager,
    drivers: {
      claude: stubClaudeDriver(claudeSessions, claudeOpts),
      fake: fake.createDriver,
      ...extraDrivers,
    },
  });
  manager.agents = agents;
  const routes = createAgentRoutes({
    config,
    agents,
    manager,
    store,
    listTimeoutMs,
    listCacheMs,
  });
  return { dir, config, store, manager, agents, routes, fake };
}

test("merged session list combines Claude + fake agents, isolates failing/slow agents, and tags every entry with agentId", async (t) => {
  const brokenDriver = makeFakeDriverFactory({ failList: true });
  const slowDriver = makeFakeDriverFactory({ slowListMs: 400 });
  const cwd = "/proj/alpha";

  const { routes, agents } = await setupHarness(t, {
    claudeSessions: [
      { sessionId: "claude-s1", cwd, firstPrompt: "Fix Claude bug", lastModified: 1000, createdAt: 900 },
    ],
    fakeOpts: {
      initialSessions: [
        { sessionId: "ext_42", cwd, customTitle: "Terminal Fake Session", firstPrompt: "hi", lastModified: 2000, createdAt: 1500 },
      ],
    },
    extraAgents: {
      broken: { driver: "broken", label: "Broken Agent" },
      slow: { driver: "slow", label: "Slow Agent" },
      unknownDrv: { driver: "missing-driver", label: "Uninstalled" },
    },
    extraDrivers: {
      broken: brokenDriver.createDriver,
      slow: slowDriver.createDriver,
    },
    listTimeoutMs: 50,
  });

  const agentList = await routes.listAgents();
  assert.equal(agentList.defaultAgent, "claude");
  assert.equal(agentList.agents.find((a) => a.id === "unknownDrv").available, false);

  const { sessions } = await routes.listSessions({ cwd });
  assert.deepEqual(
    sessions.map((s) => ({ id: s.id, agentId: s.agentId, title: s.title })),
    [
      { id: "fake~ext_42", agentId: "fake", title: "Terminal Fake Session" },
      { id: "claude-s1", agentId: "claude", title: "Fix Claude bug" },
    ],
  );

  await agents.shutdown();
});

test("create with agentId, send, approval round trip (wh_request / respond + emulated always-allow), result and history", async (t) => {
  const { dir, manager, routes } = await setupHarness(t);

  const created = await routes.createSession({ cwd: dir, meta: { agentId: "fake" } });
  assert.equal(created.agentId, "fake");
  assert.equal(created.driver, "fake");
  assert.equal(created.capabilities.claudeOnly, false);

  const live = manager.get(created.id);
  assert.ok(live instanceof AgentSession);
  // Claude-only fields must never exist on AgentSession.
  for (const field of ["query", "bin", "initResult", "transcriptCheck"]) {
    assert.equal(field in live, false, `${field} should not exist on AgentSession`);
  }

  // Fold every emitted message into the real browser reducer!
  const conv = createConversation(created.id);
  let pendingReq = null;
  live.on("event", ({ msg }) => {
    applyMessage(conv, msg);
    if (msg.type === "wh_request") pendingReq = msg.request;
  });

  // 1. Send message triggering a tool call + approval request; allow with session-wide rule (emulated alwaysAllow).
  await live.sendUser({ text: "needs-approval first" });
  for (let i = 0; i < 50 && !pendingReq; i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.ok(pendingReq, "approval wh_request was emitted");
  assert.equal(live.state, "requires_action");
  assert.equal(conv.state, "requires_action");

  live.respond(pendingReq.id, {
    behavior: "allow",
    updatedPermissions: pendingReq.suggestions,
  });
  await live.turnDone;

  assert.equal(live.state, "idle");
  assert.equal(conv.state, "idle");
  assert.equal(live.lastResult.is_error, false);
  const firstTool = conv.tools.get(pendingReq.toolUseID);
  assert.equal(firstTool.status, "done");
  assert.equal(firstTool.result.text, "approved\n");

  // 2. Second `needs-approval` turn auto-approves via emulated alwaysAllow without emitting another wh_request!
  pendingReq = null;
  await live.sendUser({ text: "needs-approval second" });
  await live.turnDone;
  assert.equal(pendingReq, null, "emulated always-allow answered automatically");
  assert.equal(live.state, "idle");

  // 3. History & info via GET /api/sessions/:id (and GUI id is preserved in listSessions, not duplicated as fake~native_*).
  const { sessions } = await routes.listSessions({ cwd: dir, force: true });
  assert.equal(sessions.filter((s) => s.agentId === "fake").length, 1);
  assert.equal(sessions.find((s) => s.agentId === "fake").id, created.id);

  const snap = await routes.getSession(created.id, { cwd: dir });
  assert.equal(snap.id, created.id);
  assert.equal(snap.agentId, "fake");
  assert.ok(snap.history.length >= 4);
  assert.equal(snap.info.id, created.id);
});

test("denying a permission request marks the tool denied and completes the turn", async (t) => {
  const { dir, manager, routes } = await setupHarness(t);
  const created = await routes.createSession({ cwd: dir, meta: { agentId: "fake" } });
  const live = manager.get(created.id);
  const conv = createConversation(created.id);
  let req = null;
  live.on("event", ({ msg }) => {
    applyMessage(conv, msg);
    if (msg.type === "wh_request") req = msg.request;
  });

  await live.sendUser({ text: "needs-approval deny-me" });
  for (let i = 0; i < 50 && !req; i += 1) await new Promise((r) => setTimeout(r, 10));
  live.respond(req.id, { behavior: "deny", message: "unsafe" });
  await live.turnDone;

  assert.equal(conv.tools.get(req.toolUseID).status, "denied");
  assert.equal(live.state, "idle");
});

test("catalog caching, rename/fork/delete dispatch & fallbacks, unsupported control → 501, and ZCode sess_<uuid> ids", async (t) => {
  const roDriver = makeFakeDriverFactory({
    supportMutations: false,
    initialSessions: [{ sessionId: "ro_1", cwd: "/tmp", firstPrompt: "Original prompt", lastModified: 500 }],
  });
  const zcodeLike = makeFakeDriverFactory();

  const { dir, manager, routes, fake } = await setupHarness(t, {
    extraAgents: {
      readonly: { driver: "readonly", label: "ReadOnly Agent" },
      zcode: { driver: "zcode", label: "ZCode" },
    },
    extraDrivers: {
      readonly: roDriver.createDriver,
      zcode: zcodeLike.createDriver,
    },
  });

  // ZCode drafts get a `sess_<uuid>` id.
  const zDraft = await routes.createSession({ cwd: dir, meta: { agentId: "zcode" } });
  assert.match(zDraft.id, /^sess_[0-9a-f-]{36}$/);

  // Catalog dispatches to fake driver and caches per (agent, cwd) unless force=true.
  const cat1 = await routes.getCatalog({ cwd: dir, agent: "fake" });
  const cat2 = await routes.getCatalog({ cwd: dir, agent: "fake" });
  assert.equal(cat1.agentId, "fake");
  assert.deepEqual(cat2, cat1);
  assert.equal(cat1.models[0].value, "fake-model-1");
  assert.equal(fake.calls.catalog, 1, "second catalog request served from cache");
  await routes.getCatalog({ cwd: dir, agent: "fake", force: true });
  assert.equal(fake.calls.catalog, 2, "force bypasses cache");

  // Supported control vs unsupported control (→ 501 UnsupportedError).
  const created = await routes.createSession({ cwd: dir, meta: { agentId: "fake" }, start: true });
  const live = manager.get(created.id);
  await live.control("setModel", { model: "fake-model-2" });
  assert.equal(live.meta.model, "fake-model-2");

  await assert.rejects(
    live.control("rewind", { userMessageId: "u1" }),
    (err) => err instanceof UnsupportedError && err.status === 501 && /rewind is not supported by Fake Agent/.test(err.message),
  );
  await assert.rejects(
    live.control("setEffort", { effort: "high" }),
    (err) => err instanceof UnsupportedError && err.status === 501 && /setEffort is not supported by Fake Agent/.test(err.message),
  );

  // Rename, fork, and delete dispatch when the driver supports them.
  await routes.renameSession(created.id, { title: "Renamed via Driver", cwd: dir });
  assert.deepEqual(fake.calls.rename, [{ nativeId: live.nativeId, title: "Renamed via Driver" }]);

  const forked = await routes.forkSession(created.id, { cwd: dir });
  assert.ok(forked.sessionId.startsWith("fake~"));
  assert.equal(fake.calls.fork.length, 1);

  await routes.deleteSession(created.id, { cwd: dir });
  assert.deepEqual(fake.calls.remove, [live.nativeId]);
  assert.equal(manager.get(created.id), undefined);

  // Fallbacks when driver lacks rename / fork / remove:
  // rename stores title in UiStore sessionMeta; fork and delete throw 501 UnsupportedError.
  await routes.renameSession("readonly~ro_1", { title: "Fallback Meta Title", cwd: "/tmp" });
  const roList = await routes.listSessions({ cwd: "/tmp", force: true });
  assert.equal(roList.sessions.find((s) => s.id === "readonly~ro_1").title, "Fallback Meta Title");

  await assert.rejects(
    routes.forkSession("readonly~ro_1", { cwd: "/tmp" }),
    (err) => err instanceof UnsupportedError && err.status === 501,
  );
  await assert.rejects(
    routes.deleteSession("readonly~ro_1", { cwd: "/tmp" }),
    (err) => err instanceof UnsupportedError && err.status === 501,
  );
});

test("switching the Claude profile closes Claude sessions but leaves other agents' sessions open", async (t) => {
  const { dir, manager, routes, agents, fake } = await setupHarness(t);

  const claudeDraft = await routes.createSession({ cwd: dir, start: true });
  const fakeDraft = await routes.createSession({ cwd: dir, meta: { agentId: "fake" }, start: true });

  const claudeLive = manager.get(claudeDraft.id);
  const fakeLive = manager.get(fakeDraft.id);
  assert.equal(claudeLive.alive, true);
  assert.equal(fakeLive.alive, true);

  let claudeDetached = 0;
  let fakeDetached = 0;
  claudeLive.on("detached", () => { claudeDetached += 1; });
  fakeLive.on("detached", () => { fakeDetached += 1; });

  // Profile switch invokes manager.closeSessions().
  manager.closeSessions();

  assert.equal(claudeDetached, 1);
  assert.equal(claudeLive.alive, false);
  assert.equal(manager.get(claudeDraft.id), undefined);

  assert.equal(fakeDetached, 0);
  assert.equal(fakeLive.alive, true);
  assert.equal(manager.get(fakeDraft.id), fakeLive);

  await agents.shutdown();
  assert.equal(fake.calls.shutdown, 1);
});

test("Claude listSessions is never cut short by listTimeoutMs (only error → []), and deleteSession does not await process exit", async (t) => {
  const cwd = "/proj/slow-claude";
  const slowFake = makeFakeDriverFactory({
    slowListMs: 120,
    initialSessions: [{ sessionId: "slow_1", cwd, firstPrompt: "slow fake", lastModified: 3000 }],
  });

  // 1. Claude takes 90ms while listTimeoutMs is 30ms: Claude still returns its full list, slow non-Claude times out to [].
  const { dir, manager, routes } = await setupHarness(t, {
    claudeSessions: [{ sessionId: "claude-slow-1", cwd, firstPrompt: "Large Claude project", lastModified: 2000 }],
    claudeOpts: { delayMs: 90 },
    extraAgents: { slow: { driver: "slow", label: "Slow" } },
    extraDrivers: { slow: slowFake.createDriver },
    listTimeoutMs: 30,
  });
  const listed = await routes.listSessions({ cwd });
  assert.deepEqual(listed.sessions.map((s) => s.id), ["claude-slow-1"]);

  // 2. When Claude's listSessions errors, it falls back cleanly to [].
  const failingClaude = await setupHarness(t, {
    claudeOpts: { failList: true },
    fakeOpts: { initialSessions: [{ sessionId: "ok_1", cwd, firstPrompt: "ok", lastModified: 1000 }] },
  });
  const afterError = await failingClaude.routes.listSessions({ cwd });
  assert.deepEqual(afterError.sessions.map((s) => s.id), ["fake~ok_1"]);

  // 3. deleteSession triggers manager.remove(id) without awaiting slow process exit.
  const created = await routes.createSession({ cwd: dir, meta: { agentId: "fake" }, start: true });
  const live = manager.get(created.id);
  let releaseExit;
  live.onClose = () => new Promise((resolve) => {
    releaseExit = resolve;
    setTimeout(resolve, 2_000).unref();
  });
  let detached = false;
  live.on("detached", () => { detached = true; });

  const t0 = Date.now();
  await routes.deleteSession(created.id, { cwd: dir });
  const elapsed = Date.now() - t0;

  assert.equal(detached, true, "session stream was detached immediately");
  assert.equal(manager.get(created.id), undefined);
  assert.ok(elapsed < 500, `deleteSession did not wait for the 2s process exit (took ${elapsed}ms)`);
  releaseExit?.();
});

test("AgentSession: cancelling the last pending request restores running via setState, and result ends requires_action", async () => {
  const { EventEmitter } = await import("node:events");
  const managerEvents = [];
  const fakeManager = Object.assign(new EventEmitter(), {
    outboxView: () => null,
  });
  fakeManager.on("session.state", (summary) => {
    managerEvents.push({ state: summary.state, pendingCount: summary.pending.length });
  });

  class TestSession extends AgentSession {
    async onSend() {}
  }

  // 1. interrupt() cancels pending approvals and moves requires_action -> running via setState (before turn result).
  const s1 = new TestSession(fakeManager, { id: "base-1", cwd: "/proj" });
  const conv1 = createConversation("base-1");
  const stateMsgs1 = [];
  s1.on("event", ({ msg }) => {
    applyMessage(conv1, msg);
    if (msg.type === "system" && msg.subtype === "session_state_changed") {
      stateMsgs1.push(msg.state);
    }
  });

  await s1.start();
  assert.equal(s1.state, "idle");

  await s1.sendUser({ text: "run command" });
  assert.equal(s1.state, "running");

  const perm1 = s1.requestPermission("Bash", { command: "rm -rf build" }, { requestId: "req-1" });
  assert.equal(s1.state, "requires_action");
  assert.equal(conv1.state, "requires_action");
  assert.equal(s1.pending.size, 1);

  managerEvents.length = 0;
  const interrupted = await s1.interrupt();
  assert.equal(interrupted.interrupted, true);
  assert.deepEqual(await perm1, { behavior: "deny", cancelled: true, message: "Request cancelled" });
  assert.equal(s1.pending.size, 0);
  assert.equal(s1.state, "running", "interrupt moves requires_action back to running while turn winds down");
  assert.equal(conv1.state, "running");
  assert.deepEqual(managerEvents, [{ state: "running", pendingCount: 0 }]);

  s1.emitMessage(sdk.result({ sessionId: s1.id, stopReason: "cancelled" }));
  assert.equal(s1.state, "idle");
  assert.equal(conv1.state, "idle");
  assert.deepEqual(stateMsgs1, ["idle", "running", "requires_action", "running", "idle"]);

  // 2. AbortSignal cancellation only returns to running when the *last* pending request goes away.
  const s2 = new TestSession(fakeManager, { id: "base-2", cwd: "/proj" });
  const stateMsgs2 = [];
  s2.on("event", ({ msg }) => {
    if (msg.type === "system" && msg.subtype === "session_state_changed") stateMsgs2.push(msg.state);
  });
  await s2.start();
  await s2.sendUser({ text: "two approvals" });
  const acA = new AbortController();
  const acB = new AbortController();
  const pA = s2.requestPermission("Bash", { command: "echo a" }, { requestId: "req-a", signal: acA.signal });
  const pB = s2.requestPermission("Bash", { command: "echo b" }, { requestId: "req-b", signal: acB.signal });
  assert.equal(s2.pending.size, 2);
  assert.equal(s2.state, "requires_action");

  acA.abort();
  assert.equal((await pA).cancelled, true);
  assert.equal(s2.pending.size, 1);
  assert.equal(s2.state, "requires_action", "still requires_action while second request remains pending");

  acB.abort();
  assert.equal((await pB).cancelled, true);
  assert.equal(s2.pending.size, 0);
  assert.equal(s2.state, "running", "moves back to running once the last pending request is cancelled");
  assert.equal(stateMsgs2.at(-1), "running");

  // 3. A result message ends requires_action directly (as well as running).
  const s3 = new TestSession(fakeManager, { id: "base-3", cwd: "/proj" });
  const conv3 = createConversation("base-3");
  const stateMsgs3 = [];
  s3.on("event", ({ msg }) => {
    applyMessage(conv3, msg);
    if (msg.type === "system" && msg.subtype === "session_state_changed") stateMsgs3.push(msg.state);
  });
  await s3.start();
  await s3.sendUser({ text: "abrupt end during approval" });
  void s3.requestPermission("Bash", { command: "echo c" }, { requestId: "req-c" });
  assert.equal(s3.state, "requires_action");

  managerEvents.length = 0;
  s3.emitMessage(sdk.result({ sessionId: s3.id, isError: true, subtype: "error_during_execution", result: "turn ended" }));
  assert.equal(s3.state, "idle", "result transitions requires_action to idle");
  assert.equal(conv3.state, "idle");
  assert.equal(stateMsgs3.at(-1), "idle");
  assert.deepEqual(managerEvents, [{ state: "idle", pendingCount: 1 }]);

  // 4. Closing a session while in requires_action cancels pending requests without emitting a transient running state.
  const s4 = new TestSession(fakeManager, { id: "base-4", cwd: "/proj" });
  const stateMsgs4 = [];
  s4.on("event", ({ msg }) => {
    if (msg.type === "system" && msg.subtype === "session_state_changed") stateMsgs4.push(msg.state);
  });
  await s4.start();
  await s4.sendUser({ text: "close during approval" });
  const pClose = s4.requestPermission("Bash", { command: "echo d" }, { requestId: "req-d" });
  assert.equal(s4.state, "requires_action");
  stateMsgs4.length = 0;
  await s4.close();
  assert.equal((await pClose).cancelled, true);
  assert.equal(s4.state, "closed");
  assert.deepEqual(stateMsgs4, [], "close() does not emit a transient running state");
});
