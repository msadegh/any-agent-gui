// Pure helpers for filtering the sidebar session list by agent (no DOM, no app state).
// Tested in test/agent-filter.test.mjs.

export const CLAUDE = "claude";
export const ALL_AGENTS = "";

/** The agent a session summary belongs to; sessions without `agentId` are Claude sessions. */
export function sessionAgent(session) {
  const id = typeof session?.agentId === "string" ? session.agentId.trim() : "";
  return id || CLAUDE;
}

/**
 * Agent ids for the sidebar filter row: available agents in `/api/agents` order first, then any unavailable or
 * unconfigured agent that still owns sessions in `sessions` so old sessions stay reachable.
 */
export function sidebarAgents(agents = [], sessions = []) {
  const list = Array.isArray(agents) ? agents : [];
  const used = new Set();
  for (const session of Array.isArray(sessions) ? sessions : []) {
    if (session) used.add(sessionAgent(session));
  }
  const out = [];
  const seen = new Set();
  const add = (id) => {
    const clean = typeof id === "string" ? id.trim() : "";
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  };
  for (const agent of list) {
    if (agent?.available) add(agent.id);
  }
  for (const agent of list) {
    if (!agent?.available && agent?.id && used.has(agent.id.trim())) add(agent.id);
  }
  for (const id of used) add(id);
  return out;
}

/** Show the agent filter row only when there is more than one agent to choose between. */
export function showAgentFilter(agentIds) {
  return Array.isArray(agentIds) && agentIds.length > 1;
}

/** Keep a remembered agent id while the row is shown and still contains it; fall back to "All" (`""`) otherwise. */
export function resolveAgentFilter(remembered, agentIds) {
  if (!showAgentFilter(agentIds)) return ALL_AGENTS;
  const wanted = typeof remembered === "string" ? remembered.trim() : "";
  return wanted && agentIds.includes(wanted) ? wanted : ALL_AGENTS;
}

/** Whether a session passes the active agent filter (`""` matches every agent). */
export function matchesAgentFilter(session, agentFilter) {
  if (!agentFilter) return true;
  return sessionAgent(session) === agentFilter;
}
