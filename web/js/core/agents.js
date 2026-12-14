// The coding agents the server can run (Claude Code, Codex, Antigravity, ZCode, …) and what each one supports.
// The session controller and the UI ask here instead of assuming Claude; see docs/DRIVERS.md.
import { api } from "./api.js";
import { h } from "./dom.js";
import { icon } from "./icons.js";
import { app, bus, setPrefs } from "./state.js";

export const CLAUDE = "claude";

// One icon per driver; css/features/agents.css colours the badge by driver too.
const DRIVER_ICONS = { claude: "sparkles", codex: "terminal", acp: "bot", zcode: "cpu" };
export const driverIcon = (driver) => DRIVER_ICONS[driver] || "bot";

/** Read the agent list (GET /api/agents) into app.agents. A failure leaves Claude alone, as before agents existed. */
export async function loadAgents() {
  try {
    app.agents = await api.agents();
  } catch {
    app.agents = { defaultAgent: CLAUDE, agents: [] };
  }
  bus.emit("agents");
  return app.agents;
}

export const agentList = () => app.agents?.agents || [];
export const availableAgents = () => agentList().filter((agent) => agent.available);
export const agentById = (id) => agentList().find((agent) => agent.id === (id || CLAUDE)) || null;

/** More than one agent can be used: only then do sessions show which agent they belong to. */
export const multiAgent = () => availableAgents().length > 1;

/** The agent new sessions use: the one picked in Settings, else the server's default, else Claude. */
export function defaultAgentId() {
  for (const id of [app.prefs.defaultAgent, app.agents?.defaultAgent]) if (id && agentById(id)?.available) return id;
  return CLAUDE;
}

/** The agent of a session: its live summary, its conversation, the session list; Claude when nothing says. */
export function agentOf(id = app.currentId) {
  if (!id) return CLAUDE;
  return app.live.get(id)?.agentId || app.convs.get(id)?.agentId || app.sessions.find((entry) => entry.id === id)?.agentId || CLAUDE;
}

export const isClaude = (id = app.currentId) => agentOf(id) === CLAUDE;

/** What the session's agent supports (the `capabilities` of docs/DRIVERS.md), or null when unknown. */
export function capsOf(id = app.currentId) {
  return app.live.get(id)?.capabilities || agentById(agentOf(id))?.capabilities || null;
}

/** Whether the session's agent supports a feature. Unknown means yes, so nothing Claude had goes away. */
export function can(feature, id = app.currentId) {
  const caps = capsOf(id);
  if (!caps || !(feature in caps)) return true;
  const value = caps[feature];
  if (Array.isArray(value)) return value.length > 0;
  return Boolean(value) && value !== "none";
}

export function agentLabel(agentId) {
  return agentById(agentId)?.label || (agentId === CLAUDE || !agentId ? "Claude Code" : agentId);
}

export function driverOf(agentId) {
  return agentById(agentId)?.driver || (agentId === CLAUDE || !agentId ? CLAUDE : "");
}

/** True while a session has never been started, persisted or sent a message (still on the welcome screen). */
export function isUntouchedSession(id = app.currentId) {
  if (!id) return false;
  const conv = app.convs.get(id);
  if (!conv || conv.items.length) return false;
  const live = app.live.get(id);
  if (live?.alive || (live?.state && live.state !== "closed") || live?.init || live?.seq) return false;
  if (live?.meta?.persisted || conv.meta?.persisted || live?.outbox?.items?.length) return false;
  return !app.sessions.some((entry) => entry.id === id && !entry.draft);
}

/** A small round badge with the agent's icon in its colour; with `label`, its name follows. */
export function agentBadge(agentId, { label = false, size = 12 } = {}) {
  const driver = driverOf(agentId);
  return h(
    "span.agent-badge",
    { "data-driver": driver, title: agentLabel(agentId) },
    h("span.agent-dot", icon(driverIcon(driver), size)),
    label ? h("span.agent-name", { dir: "auto" }, agentLabel(agentId)) : null,
  );
}

// Claude's defaults for new sessions live in Settings; for the other agents the last model, effort and mode picked in
// one of their sessions is used again, since Claude's choices mean nothing to them.
export const agentDefaults = (agentId) => app.prefs.agentDefaults?.[agentId] || {};

export function rememberAgentChoice(agentId, patch) {
  if (!agentId || agentId === CLAUDE) return;
  setPrefs({ agentDefaults: { ...app.prefs.agentDefaults, [agentId]: { ...agentDefaults(agentId), ...patch } } });
}
