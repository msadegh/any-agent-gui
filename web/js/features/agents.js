// Settings → Agents: the coding agents sessions can use (Claude Code, Codex, Antigravity, ZCode, …), whether each one is
// ready, a test, and the agent new sessions start with. The palette gets "New session with another agent…".
// The server side is docs/DRIVERS.md; agents are configured under "agents" in the config file.
import { h, errorMessage } from "../core/dom.js";
import { icon } from "../core/icons.js";
import { t } from "../core/i18n.js";
import { setPrefs } from "../core/state.js";
import { api } from "../core/api.js";
import { registerCommand, registerSettingsSection } from "../core/registry.js";
import { CLAUDE, agentBadge, agentLabel, agentList, availableAgents, defaultAgentId, loadAgents, multiAgent } from "../core/agents.js";

const DOCS = "https://github.com/msadegh/any-agent-gui/blob/main/docs/CONFIGURATION.md#agents";

// What a session of the agent can do, in the order a person cares about.
const FEATURES = [
  ["models", "Model choice"],
  ["effort", "Reasoning effort"],
  ["permissionModes", "Permission modes"],
  ["images", "Pictures"],
  ["files", "Attached files"],
  ["interrupt", "Stop"],
  ["steer", "Messages while it works"],
  ["resume", "Resume"],
  ["fork", "Fork"],
  ["rewind", "Rewind files"],
  ["askUser", "Questions"],
  ["planMode", "Plan mode"],
  ["subagents", "Sub-agents"],
  ["todos", "To-do list"],
  ["contextUsage", "Context window"],
  ["commands", "Slash commands"],
  ["mcpStatus", "MCP status"],
  ["skills", "Skills"],
];

const supported = (caps, key) => {
  const value = caps?.[key];
  return Array.isArray(value) ? value.length > 0 : Boolean(value) && value !== "none";
};

registerCommand({
  id: "new-with-agent",
  title: "New session with another agent…",
  icon: "plus",
  keywords: ["agent", "codex", "antigravity", "zcode", "gemini", "claude"],
  when: () => multiAgent(),
  run: () => import("../ui/agent-menu.js").then((m) => {
    const anchor = [...document.querySelectorAll(".sb-new-group, .tb-title")].find((el) => el.offsetParent) || document.body;
    m.openAgentMenu(anchor);
  }),
});

function testLine(result) {
  if (!result) return null;
  if (result.testing) return h("div.banner.info", icon("loader", 14), h("span", t("Testing…")));
  if (!result.ok) return h("div.banner.error", icon("alert", 14), h("span", { dir: "auto" }, result.error || t("Could not run the agent.")));
  const bits = [result.version, result.loggedIn === true ? t("signed in") : result.loggedIn === false ? t("not signed in") : null].filter(Boolean);
  return h("div.banner.info", icon("check-circle", 14), h("span", { dir: "ltr" }, bits.join(" · ") || t("Ready")));
}

registerSettingsSection({
  id: "agents", title: "Agents", icon: "bot", order: 1,
  async render(el) {
    const host = h("div");
    el.append(
      h("h2", t("Agents")),
      h("p.lead", t("The coding agents Any Agent GUI can run. Every session belongs to one of them: the New session button starts the default one, and the arrow next to it the others.")),
      host,
    );
    const tests = new Map();

    function draw() {
      const ready = availableAgents();
      const select = h("select.input", { "aria-label": t("Default agent"), disabled: ready.length < 2 },
        ...ready.map((agent) => h("option", { value: agent.id, selected: agent.id === defaultAgentId() }, agentLabel(agent.id))));
      select.addEventListener("change", () => setPrefs({ defaultAgent: select.value }));

      const rows = agentList().map((agent) => {
        const out = h("div", testLine(tests.get(agent.id)));
        const caps = agent.capabilities;
        const run = async () => {
          tests.set(agent.id, { testing: true });
          out.replaceChildren(testLine(tests.get(agent.id)));
          try { tests.set(agent.id, await api.testAgent(agent.id)); } catch (error) { tests.set(agent.id, { ok: false, error: errorMessage(error) }); }
          out.replaceChildren(testLine(tests.get(agent.id)));
        };
        return h("div.list-row.agent-row",
          h("div.agent-row-head",
            agentBadge(agent.id, { size: 14 }),
            h("div.grow", h("strong", { dir: "auto" }, agentLabel(agent.id)), h("span.muted.agent-driver", { dir: "ltr" }, agent.driver)),
            agent.available ? h("span.badge.ok", t("Ready")) : h("span.badge.danger", t("Not available")),
            h("button.btn.small", { type: "button", onclick: run }, t("Test"))),
          agent.problem ? h("div.banner.error", icon("alert", 14), h("span", { dir: "auto" }, agent.problem)) : null,
          caps?.approvals === "auto" ? h("div.banner.warn", icon("shield", 14), h("span", t("This agent approves every action by itself (its own settings), so no approval cards appear."))) : null,
          agent.available && caps
            ? h("div.agent-caps", ...FEATURES.filter(([key]) => supported(caps, key)).map(([, label]) => h("span.badge", t(label))))
            : null,
          agent.id === CLAUDE ? h("div.muted.small", t("Claude Code runs through the connection profile chosen under Connection.")) : null,
          out);
      });

      host.replaceChildren(
        h("div.group", h("h3", t("Default for new sessions")),
          h("div.setting-row", h("div.grow", h("strong", t("Default agent")), h("small", t("Used by the New session button and the + next to a project."))), select)),
        h("div.group", h("h3", t("Status")), ...rows),
        h("div.group", h("h3", t("Adding agents")),
          h("p.muted", t("Agents are set under \"agents\" in the config file: an ACP agent such as Antigravity (agy acp) or Gemini CLI, Codex (codex app-server) and ZCode (zcode app-server). Without that key, the ones found on your PATH are offered.")),
          h("div.row-inline",
            h("a.btn", { href: DOCS, target: "_blank", rel: "noreferrer noopener" }, icon("book", 14), t("How to add agents")),
            h("button.btn", { type: "button", onclick: async () => { await loadAgents(); draw(); } }, icon("refresh", 14), t("Reload")))),
      );
    }

    draw();
    // A list that was read before the agents changed on the server: read it again when this page opens.
    loadAgents().then(draw).catch(() => {});
  },
});
