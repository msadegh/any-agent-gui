import test from "node:test";
import assert from "node:assert/strict";
import { ALL_AGENTS, CLAUDE, matchesAgentFilter, resolveAgentFilter, sessionAgent, showAgentFilter, sidebarAgents } from "../web/js/core/agent-filter.js";

test("sessionAgent treats missing or blank agentId as Claude", () => {
  assert.equal(sessionAgent({ id: "s1" }), CLAUDE);
  assert.equal(sessionAgent({ id: "s1", agentId: "" }), CLAUDE);
  assert.equal(sessionAgent({ id: "s1", agentId: "   " }), CLAUDE);
  assert.equal(sessionAgent({ id: "s1", agentId: null }), CLAUDE);
  assert.equal(sessionAgent(null), CLAUDE);
  assert.equal(sessionAgent({ id: "s2", agentId: "codex" }), "codex");
  assert.equal(sessionAgent({ id: "s3", agentId: " zcode " }), "zcode");
});

test("sidebarAgents lists available agents in /api/agents order and skips unused unavailable ones", () => {
  const agents = [
    { id: "claude", available: true },
    { id: "codex", available: false },
    { id: "antigravity", available: true },
    { id: "zcode", available: true },
  ];
  assert.deepEqual(sidebarAgents(agents, []), ["claude", "antigravity", "zcode"]);
  assert.deepEqual(sidebarAgents([{ id: "claude", available: true }, { id: "codex", available: false }], [{ id: "s1" }]), ["claude"]);
});

test("sidebarAgents appends unavailable and unlisted agents that still have sessions", () => {
  const agents = [
    { id: "claude", available: true },
    { id: "codex", available: false },
    { id: "antigravity", available: true },
    { id: "zcode", available: false },
  ];
  const sessions = [
    { id: "s1", agentId: "zcode", archived: true },
    { id: "s2", agentId: "removed-agent" },
    { id: "s3", agentId: "codex" },
    { id: "s4" }, // Claude session without agentId
  ];
  assert.deepEqual(sidebarAgents(agents, sessions), ["claude", "antigravity", "codex", "zcode", "removed-agent"]);
});

test("sidebarAgents keeps Claude sessions reachable even when Claude is not available", () => {
  const agents = [
    { id: "claude", available: false },
    { id: "antigravity", available: true },
  ];
  assert.deepEqual(sidebarAgents(agents, [{ id: "s1" }]), ["antigravity", "claude"]);
  assert.deepEqual(sidebarAgents(null, undefined), []);
});

test("showAgentFilter requires more than one agent", () => {
  assert.equal(showAgentFilter([]), false);
  assert.equal(showAgentFilter(["claude"]), false);
  assert.equal(showAgentFilter(["claude", "codex"]), true);
  assert.equal(showAgentFilter(null), false);
});

test("resolveAgentFilter keeps a valid remembered agent and falls back to All otherwise", () => {
  const row = ["claude", "codex", "zcode"];
  assert.equal(resolveAgentFilter("codex", row), "codex");
  assert.equal(resolveAgentFilter(" zcode ", row), "zcode");
  assert.equal(resolveAgentFilter("", row), ALL_AGENTS);
  assert.equal(resolveAgentFilter("antigravity", row), ALL_AGENTS);
  for (const bad of [null, undefined, 42, "../bad"]) assert.equal(resolveAgentFilter(bad, row), ALL_AGENTS);
  // Single-agent row is hidden, so a stale remembered agent must not filter silently.
  assert.equal(resolveAgentFilter("claude", ["claude"]), ALL_AGENTS);
  assert.equal(resolveAgentFilter("codex", ["claude"]), ALL_AGENTS);
});

test("matchesAgentFilter combines All, explicit agentId and implicit Claude sessions", () => {
  const claudeImplicit = { id: "s1" };
  const claudeExplicit = { id: "s2", agentId: "claude" };
  const codex = { id: "s3", agentId: "codex" };

  assert.equal(matchesAgentFilter(claudeImplicit, ALL_AGENTS), true);
  assert.equal(matchesAgentFilter(codex, ALL_AGENTS), true);
  assert.equal(matchesAgentFilter(claudeImplicit, "claude"), true);
  assert.equal(matchesAgentFilter(claudeExplicit, "claude"), true);
  assert.equal(matchesAgentFilter(codex, "claude"), false);
  assert.equal(matchesAgentFilter(codex, "codex"), true);
  assert.equal(matchesAgentFilter(claudeImplicit, "codex"), false);
});
