// "New session with…" (sidebar, top bar, palette) and the welcome screen's agent switcher.
import { h, menu, toast, errorMessage } from "../core/dom.js";
import { loadDraft, localText, saveDraft } from "../core/drafts.js";
import { t } from "../core/i18n.js";
import { app } from "../core/state.js";
import { agentById, agentLabel, agentOf, availableAgents, defaultAgentId, driverIcon, isUntouchedSession } from "../core/agents.js";
import { effectiveMeta, isScratchCwd, newSession } from "../session.js";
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

/** Replace an untouched empty session on the welcome screen with one of `agentId`, carrying over its composer draft. */
export async function switchSessionAgent(agentId) {
  const fromId = app.currentId;
  if (!isUntouchedSession(fromId) || !agentById(agentId)?.available || agentId === agentOf(fromId)) return;
  const conv = app.convs.get(fromId);
  const cwd = conv?.cwd || app.currentCwd || app.config?.defaultCwd;
  const scratch = Boolean(effectiveMeta(fromId).scratch || isScratchCwd(cwd));
  const draft = await loadDraft(fromId);
  if (app.currentId !== fromId || !isUntouchedSession(fromId)) return;
  try {
    await newSession({
      cwd: scratch ? undefined : cwd,
      meta: scratch ? { agentId, scratch: true } : { agentId },
      replace: true,
      onCreated: (newId) => {
        const text = localText(fromId) || draft.text || "";
        const images = draft.images || [];
        if (text || images.length) {
          saveDraft(fromId, { text: "", images: [] });
          saveDraft(newId, { text, images });
        }
        if (fromId !== newId && fromId !== app.splitId) {
          app.convs.delete(fromId);
          app.live.delete(fromId);
        }
      },
    });
  } catch (error) {
    toast(errorMessage(error), "error");
  }
}

export function openWelcomeAgentMenu(anchor, { placement = "bottom-start" } = {}) {
  const current = app.currentId ? agentOf() : defaultAgentId();
  const fallback = defaultAgentId();
  menu(anchor, [
    ...availableAgents().map((agent) => ({
      label: h("bdi", { dir: "auto" }, agentLabel(agent.id)),
      icon: driverIcon(agent.driver),
      checked: agent.id === current,
      hint: agent.id === fallback ? t("Default") : "",
      onClick: () => switchSessionAgent(agent.id),
    })),
    "-",
    { label: t("Choose the default agent…"), icon: "settings", onClick: () => openSettings("agents") },
  ], { placement, width: 280 });
}
