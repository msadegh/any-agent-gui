// "New session with…": a menu of the agents that can run a session, used by the sidebar, the top bar and the palette.
import { menu } from "../core/dom.js";
import { t } from "../core/i18n.js";
import { agentLabel, availableAgents, defaultAgentId, driverIcon } from "../core/agents.js";
import { newSession } from "../session.js";
import { openSettings } from "./settings.js";

export function openAgentMenu(anchor, { cwd, placement = "bottom-start" } = {}) {
  const fallback = defaultAgentId();
  menu(anchor, [
    ...availableAgents().map((agent) => ({
      label: t("New {agent} session", { agent: agentLabel(agent.id) }),
      icon: driverIcon(agent.driver),
      checked: agent.id === fallback,
      onClick: () => newSession({ cwd, meta: { agentId: agent.id } }),
    })),
    "-",
    { label: t("Choose the default agent…"), icon: "settings", onClick: () => openSettings("agents") },
  ], { placement, width: 280 });
}
