import test from "node:test";
import assert from "node:assert/strict";
import { Catalog } from "../server/lib/catalog.mjs";

const BIN = "/opt/claude-code/node_modules/.bin/claude";
const CWD = "/work/project";

function fakeInit(version, models) {
  return {
    claude_code_version: version,
    models,
    commands: [{ name: "compact" }],
    agents: [{ name: "general" }],
    account: { email: "dev@example.com" },
    output_style: "default",
    available_output_styles: ["default"],
    current_permission_mode: "default",
    fast_mode_state: "off",
    capabilities: [],
  };
}

function fakeQuery(init, onCall = () => {}) {
  return {
    closed: false,
    async initializationResult() { onCall("init"); return init; },
    async mcpServerStatus() { onCall("mcp"); return []; },
    async supportedAgents() { onCall("agents"); return init.agents; },
    async supportedCommands() { onCall("commands"); return init.commands; },
    close() { this.closed = true; },
  };
}

function liveSession(version, models, extra = {}) {
  const init = fakeInit(version, models);
  let calls = 0;
  return {
    agentId: "claude",
    alive: true,
    cwd: CWD,
    bin: BIN,
    initResult: init,
    query: fakeQuery(init, () => { calls += 1; }),
    get calls() { return calls; },
    ...extra,
  };
}

test("catalog does not run --version when there is no live candidate", async () => {
  let versionRuns = 0;
  let spawned = 0;
  let lastQuery = null;
  const otherCwd = liveSession("2.1.311", [{ value: "old" }], { cwd: "/work/other" });
  const otherAgent = liveSession("2.1.311", [{ value: "codex" }], { agentId: "codex" });
  const closed = liveSession("2.1.311", [{ value: "closed" }], { alive: false });
  const manager = {
    sessions: new Map([["a", otherCwd], ["b", otherAgent], ["c", closed]]),
  };
  const catalog = new Catalog(
    { claudeBin: BIN, defaultCwd: CWD },
    manager,
    {
      run: async () => {
        versionRuns += 1;
        return { code: 0, stdout: "2.1.358 (Claude Code)\n", stderr: "" };
      },
      query: () => {
        spawned += 1;
        lastQuery = fakeQuery(fakeInit("2.1.358", [{ value: "claude-sonnet-4-6" }]));
        return lastQuery;
      },
    },
  );

  const data = await catalog.get(CWD);
  assert.equal(versionRuns, 0, "no --version check without a live candidate");
  assert.equal(spawned, 1);
  assert.equal(lastQuery.closed, true);
  assert.equal(data.claudeCodeVersion, "2.1.358");
  assert.deepEqual(data.models, [{ value: "claude-sonnet-4-6" }]);
});

test("catalog reuses a live session whose version matches the executable at config.claudeBin", async () => {
  let versionRuns = 0;
  let spawned = 0;
  const live = liveSession("2.1.358", [{ value: "claude-sonnet-4-6" }]);
  const catalog = new Catalog(
    { claudeBin: BIN, defaultCwd: CWD },
    { sessions: new Map([["live", live]]) },
    {
      run: async (file, args) => {
        assert.equal(file, BIN);
        assert.deepEqual(args, ["--version"]);
        versionRuns += 1;
        return { code: 0, stdout: "2.1.358 (Claude Code)\n", stderr: "" };
      },
      query: () => {
        spawned += 1;
        return fakeQuery(fakeInit("2.1.358", []));
      },
    },
  );

  const first = await catalog.get(CWD);
  assert.equal(versionRuns, 1);
  assert.equal(spawned, 0, "answered from the matching live session");
  assert.ok(live.calls > 0);
  assert.equal(first.claudeCodeVersion, "2.1.358");
  assert.deepEqual(first.models, [{ value: "claude-sonnet-4-6" }]);

  // Cached per cwd until invalidated or forced.
  await catalog.get(CWD);
  assert.equal(versionRuns, 1);
});

test("catalog skips live sessions on an older version after an in-place update, running --version at most once per load", async () => {
  let reportedVersion = "2.1.311";
  let versionRuns = 0;
  let spawned = 0;
  const oldA = liveSession("2.1.311", [{ value: "old-model" }]);
  const oldB = liveSession("2.1.311", [{ value: "old-model" }]);
  const sessions = new Map([["1", oldA], ["2", oldB]]);
  const catalog = new Catalog(
    { claudeBin: BIN, defaultCwd: CWD },
    { sessions },
    {
      run: async () => {
        versionRuns += 1;
        return { code: 0, stdout: `${reportedVersion} (Claude Code)\n`, stderr: "" };
      },
      query: () => {
        spawned += 1;
        return fakeQuery(fakeInit(reportedVersion, [{ value: "new-model" }]));
      },
    },
  );

  // Before the update: live session on 2.1.311 matches the binary.
  const before = await catalog.get(CWD);
  assert.equal(before.claudeCodeVersion, "2.1.311");
  assert.deepEqual(before.models, [{ value: "old-model" }]);
  assert.equal(versionRuns, 1);
  assert.equal(spawned, 0);

  // In-place update (`claude install` or external `npm install`): same path, newer binary, old sessions still alive.
  reportedVersion = "2.1.358";
  const oldCallsBefore = oldA.calls + oldB.calls;
  catalog.invalidate();
  const after = await catalog.get(CWD, { force: true });
  assert.equal(versionRuns, 2, "at most one --version run for the load despite two live candidates");
  assert.equal(oldA.calls + oldB.calls, oldCallsBefore, "stale live sessions were not asked");
  assert.equal(spawned, 1, "fell back to a fresh idle SDK session");
  assert.equal(after.claudeCodeVersion, "2.1.358");
  assert.deepEqual(after.models, [{ value: "new-model" }]);

  // Once a new session on 2.1.358 exists alongside the old 2.1.311 ones, it is picked without spawning again.
  const fresh = liveSession("2.1.358", [{ value: "new-model" }]);
  sessions.set("3", fresh);
  const picked = await catalog.get(CWD, { force: true });
  assert.equal(versionRuns, 3);
  assert.equal(spawned, 1, "reused the live session on 2.1.358");
  assert.ok(fresh.calls > 0);
  assert.equal(picked.claudeCodeVersion, "2.1.358");
});
