import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentEnv, applyProfile, loadConfig } from "../server/lib/config.mjs";
import { UiStore } from "../server/lib/ui-store.mjs";
import { createAgentRegistry, parseSessionId } from "../server/lib/agents.mjs";

const RM_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 };
function tmp(t, beforeRemove) {
  const dir = mkdtempSync(join(tmpdir(), "any-agent-gui-agents-"));
  t.after(async () => {
    await beforeRemove?.();
    rmSync(dir, RM_OPTS);
  });
  return dir;
}

function makeFakeBin(dir, name) {
  const isWin = process.platform === "win32";
  const file = join(dir, isWin ? `${name}.cmd` : name);
  writeFileSync(file, isWin ? "@echo off\r\n" : "#!/bin/sh\nexit 0\n");
  if (!isWin) chmodSync(file, 0o755);
  return file;
}

function stubDriver(caps = {}) {
  const fn = () => ({
    capabilities: { images: false, files: false, interrupt: true, ...caps },
    createSession: () => ({}),
    listSessions: async () => [],
    history: async () => [],
    info: async () => null,
    catalog: async () => ({ models: [] }),
    test: async () => ({ ok: true, version: "1.2.3" }),
    shutdown: async () => {},
  });
  return fn;
}

test("loadConfig parses agents, defaultAgent and agentIdleMinutes with interpolation and reserved-id checks", (t) => {
  const dir = tmp(t);
  const cfgPath = join(dir, "any-agent-gui.config.json");
  writeFileSync(cfgPath, JSON.stringify({
    defaultAgent: "codex",
    agentIdleMinutes: 30,
    profiles: {
      default: { env: { PROFILE_ONLY: "from-claude-profile" } },
    },
    agents: {
      codex: {
        driver: "codex",
        label: "Codex Work",
        command: "~/bin/codex",
        args: ["app-server", "--token=${CODEX_TOKEN:-fallback}"],
        env: { CODEX_HOME: "~/.codex-work", API_KEY: "${SECRET_KEY}" },
        unset: ["STRIP_ME"],
        options: { profile: "work" },
      },
    },
  }));

  const config = loadConfig({
    argv: ["--config", cfgPath],
    env: { SECRET_KEY: "s3cr3t", STRIP_ME: "gone", KEEP_ME: "stay", PATH: "" },
    home: dir,
    cwd: dir,
  });

  assert.equal(config.defaultAgent, "codex");
  assert.equal(config.agentIdleMinutes, 30);
  assert.equal(config.agents.codex.command, join(dir, "bin", "codex"));
  assert.deepEqual(config.agents.codex.args, ["app-server", "--token=fallback"]);
  assert.deepEqual(config.agents.codex.options, { profile: "work" });

  // agentEnv layers on config.baseline without mutating process.env or inheriting Claude profile variables.
  const beforeEnv = { ...process.env };
  try {
    applyProfile(config, "default");
    assert.equal(process.env.PROFILE_ONLY, "from-claude-profile");
    const env = agentEnv(config, config.agents.codex);
    assert.equal(env.CODEX_HOME, join(dir, ".codex-work"));
    assert.equal(env.API_KEY, "s3cr3t");
    assert.equal(env.KEEP_ME, "stay");
    assert.equal(env.STRIP_ME, undefined);
    assert.equal(env.PROFILE_ONLY, undefined);
    assert.equal(process.env.CODEX_HOME, undefined);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in beforeEnv)) delete process.env[key];
    Object.assign(process.env, beforeEnv);
  }

  // Bad entries under `agents` never stop startup: one warning each, invalid/reserved ids skipped,
  // valid ids with non-object values listed as unavailable with a clear problem.
  const badEntries = join(dir, "bad-entries.json");
  writeFileSync(badEntries, JSON.stringify({
    agents: {
      claude: { driver: "acp", command: "agy" },
      "a~b": { driver: "acp", command: "agy" },
      badString: "not-an-object",
      badArray: ["x"],
      good: { driver: "fake" },
    },
  }));
  const warnings = [];
  const warn = (msg) => warnings.push(msg);
  const badCfg = loadConfig({ argv: ["--config", badEntries], env: { PATH: "" }, home: dir, cwd: dir, warn });
  const fakeDriver = stubDriver();
  fakeDriver.inProcess = true;
  const badReg = createAgentRegistry(badCfg, { warn, drivers: { fake: fakeDriver } });
  assert.equal(warnings.length, 4, "exactly one warning per bad entry (no duplicate warnings from registry)");
  assert.ok(warnings.some((w) => /claude.*reserved/i.test(w)));
  assert.ok(warnings.some((w) => /a~b.*invalid agent id/i.test(w)));
  assert.ok(warnings.some((w) => /badString.*expected an object/i.test(w)));
  assert.ok(warnings.some((w) => /badArray.*expected an object/i.test(w)));

  const listed = badReg.list();
  assert.deepEqual(listed.map((a) => a.id), ["claude", "badString", "badArray", "good"]);
  assert.equal(listed.find((a) => a.id === "claude").available, true);
  assert.equal(listed.find((a) => a.id === "badString").available, false);
  assert.match(listed.find((a) => a.id === "badString").problem, /expected an object/i);
  assert.equal(listed.find((a) => a.id === "badArray").available, false);
  assert.match(listed.find((a) => a.id === "badArray").problem, /expected an object/i);
  assert.equal(listed.find((a) => a.id === "good").available, true);

  // A broken top-level `agents` value that is not an object logs one warning and loads no agents from config.
  const brokenTop = join(dir, "broken-top.json");
  writeFileSync(brokenTop, JSON.stringify({ agents: ["not", "an", "object"] }));
  const topWarnings = [];
  const brokenCfg = loadConfig({
    argv: ["--config", brokenTop],
    env: { PATH: "" },
    home: dir,
    cwd: dir,
    warn: (msg) => topWarnings.push(msg),
  });
  const brokenReg = createAgentRegistry(brokenCfg, { warn: (msg) => topWarnings.push(msg) });
  assert.equal(topWarnings.length, 1);
  assert.match(topWarnings[0], /ignoring "agents" in config: expected an object/i);
  assert.deepEqual(brokenReg.list().map((a) => a.id), ["claude"]);
});

test("defaults when agents is absent and PATH is empty: only claude is listed, defaultAgent=claude, idle=15m", (t) => {
  const dir = tmp(t);
  const config = loadConfig({ argv: [], env: { PATH: dir }, home: dir, cwd: dir });
  assert.equal(config.agents, null);
  assert.equal(config.defaultAgent, "claude");
  assert.equal(config.agentIdleMinutes, 15);

  const registry = createAgentRegistry(config);
  assert.equal(registry.defaultAgent, "claude");
  assert.equal(registry.idleMs, 15 * 60_000);
  const list = registry.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, "claude");
  assert.equal(list[0].driver, "claude");
  assert.equal(list[0].available, true);
  assert.equal(list[0].capabilities.claudeOnly, true);
});

test("PATH detection discovers codex, agy and zcode with DRIVERS.md defaults when agents is omitted", (t) => {
  const dir = tmp(t);
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  makeFakeBin(binDir, "codex");
  makeFakeBin(binDir, "agy");
  makeFakeBin(binDir, "zcode");

  const config = loadConfig({ argv: [], env: { PATH: binDir }, home: dir, cwd: dir });
  // Every built-in driver is implemented: the detected agents are all available.
  const withoutDrivers = createAgentRegistry(config);
  const rawList = withoutDrivers.list();
  assert.deepEqual(rawList.map((a) => a.id), ["claude", "codex", "antigravity", "zcode"]);
  for (const id of ["codex", "antigravity"]) {
    const item = rawList.find((a) => a.id === id);
    assert.equal(item.available, true);
    assert.equal(item.problem, undefined);
  }
  const zcodeItem = rawList.find((a) => a.id === "zcode");
  assert.equal(zcodeItem.available, true);
  assert.equal(zcodeItem.problem, undefined);
  assert.equal(zcodeItem.capabilities.claudeOnly, false);

  // With stub drivers provided, the detected commands and default arguments from DRIVERS.md are wired and available.
  const withDrivers = createAgentRegistry(config, {
    drivers: { codex: stubDriver(), acp: stubDriver(), zcode: stubDriver() },
  });
  assert.deepEqual(withDrivers.get("codex").args, ["app-server"]);
  assert.equal(withDrivers.get("antigravity").command, "agy");
  assert.deepEqual(withDrivers.get("antigravity").args, ["acp", "--disable-telemetry"]);
  assert.deepEqual(withDrivers.get("zcode").args, ["app-server", "--stdio"]);
  assert.ok(withDrivers.list().every((a) => a.available));

  // Defining `"agents": {}` turns PATH detection off completely.
  const explicitFile = join(dir, "explicit.json");
  writeFileSync(explicitFile, JSON.stringify({ agents: {}, defaultAgent: "nonexistent" }));
  const explicitCfg = loadConfig({ argv: ["--config", explicitFile], env: { PATH: binDir }, home: dir, cwd: dir });
  const explicitReg = createAgentRegistry(explicitCfg, {
    drivers: { codex: stubDriver(), acp: stubDriver(), zcode: stubDriver() },
  });
  assert.deepEqual(explicitReg.list().map((a) => a.id), ["claude"]);
  assert.equal(explicitReg.defaultAgent, "claude", "unknown defaultAgent falls back to claude");
});

test("unknown driver or missing executable reports problem without crashing", (t) => {
  const dir = tmp(t);
  const file = join(dir, "c.json");
  writeFileSync(file, JSON.stringify({
    agents: {
      mystery: { driver: "quantum-rpc", label: "Mystery", command: process.execPath },
      missingBin: { driver: "fake", label: "Missing Bin", command: join(dir, "does-not-exist") },
    },
  }));
  const config = loadConfig({ argv: ["--config", file], env: { PATH: "" }, home: dir, cwd: dir });
  const registry = createAgentRegistry(config, { drivers: { fake: stubDriver() } });
  const mystery = registry.get("mystery");
  assert.equal(mystery.available, false);
  assert.match(mystery.problem, /Unknown driver: quantum-rpc/);

  const missing = registry.get("missingBin");
  assert.equal(missing.available, false);
  assert.match(missing.problem, /not found/i);
  assert.equal(missing.instance, null);
});

test("session id resolution handles Claude ids, <agentId>~<nativeId>, live sessions and UiStore meta", async (t) => {
  let store;
  let registry;
  const dir = tmp(t, async () => {
    await registry?.shutdown();
    await store?.writing;
  });
  store = await new UiStore(join(dir, "ui-state.json")).load();
  const fakeManager = {
    sessions: new Map(),
    get(id) { return this.sessions.get(id); },
  };
  const file = join(dir, "c.json");
  writeFileSync(file, JSON.stringify({
    agents: {
      codex: { driver: "fake", label: "Codex", command: process.execPath },
    },
  }));
  const config = loadConfig({ argv: ["--config", file], env: {}, home: dir, cwd: dir });
  registry = createAgentRegistry(config, {
    store,
    manager: fakeManager,
    drivers: { fake: stubDriver() },
  });

  assert.deepEqual(parseSessionId("0b6f3c1e-1234"), { prefixed: false, agentId: null, nativeId: "0b6f3c1e-1234" });
  assert.deepEqual(parseSessionId("codex~thr_42"), { prefixed: true, agentId: "codex", nativeId: "thr_42" });

  // 1. Unknown plain UUID defaults to Claude.
  const plain = registry.forSession("claude-uuid-1");
  assert.equal(plain.agentId, "claude");
  assert.equal(plain.id, "claude-uuid-1");
  assert.equal(plain.nativeId, "claude-uuid-1");

  // 2. External terminal session `<agentId>~<nativeId>` never seen by the GUI.
  assert.equal(registry.publicId("codex", "thr_ext"), "codex~thr_ext");
  const ext = registry.forSession("codex~thr_ext");
  assert.equal(ext.agentId, "codex");
  assert.equal(ext.id, "codex~thr_ext");
  assert.equal(ext.nativeId, "thr_ext");

  // 3. GUI-created draft whose nativeId was later saved in UiStore: both forms resolve to the GUI id.
  await store.patchSessionMeta("gui-draft-1", { agentId: "codex", nativeId: "thr_99" });
  assert.equal(registry.publicId("codex", "thr_99"), "gui-draft-1");
  const byGui = registry.forSession("gui-draft-1");
  assert.equal(byGui.agentId, "codex");
  assert.equal(byGui.id, "gui-draft-1");
  assert.equal(byGui.nativeId, "thr_99");

  const byTilde = registry.forSession("codex~thr_99");
  assert.equal(byTilde.agentId, "codex");
  assert.equal(byTilde.id, "gui-draft-1");
  assert.equal(byTilde.nativeId, "thr_99");

  // 4. Live in-memory session not yet flushed to disk.
  fakeManager.sessions.set("live-draft-2", { id: "live-draft-2", agentId: "codex", nativeId: "thr_live", meta: { agentId: "codex", nativeId: "thr_live" } });
  const byLive = registry.forSession("live-draft-2");
  assert.equal(byLive.agentId, "codex");
  assert.equal(byLive.nativeId, "thr_live");
  assert.equal(registry.forSession("codex~thr_live").id, "live-draft-2");

  // Prototype keys never leak Object.prototype properties.
  assert.equal(registry.get("constructor"), null);
  assert.equal(registry.get("__proto__"), null);
});
