// Chat pane: timeline + welcome screen + docked requests + suggestion chip + composer host.
import { h, toast, errorMessage, baseName, raf } from "../core/dom.js";
import { icon } from "../core/icons.js";
import { t } from "../core/i18n.js";
import { app, bus, currentConv } from "../core/state.js";
import { api } from "../core/api.js";
import { ChatView } from "../chat/view.js";
import { renderRequest } from "../chat/requests.js";
import { isBusy } from "../chat/reducer.js";
import * as session from "../session.js";
import { CLAUDE, agentBadge, agentLabel, agentOf, defaultAgentId, driverIcon, driverOf, multiAgent } from "../core/agents.js";
import { openWelcomeAgentMenu } from "./agent-menu.js";
import { mountComposer } from "./composer.js";

export function mountChat(chatRoot, dockRoot) {
  const view = new ChatView(chatRoot, { onAction: handleAction });
  const welcome = buildWelcome();
  const notice = h("div.welcome-notice.hidden");
  welcome.append(notice);
  api.get("/api/profile/status").then((status) => {
    let banner = null;
    if (!status.ok) banner = h("div.banner.error", icon("alert", 14), h("span", { dir: "auto" }, t("Claude Code could not be started: {error}", { error: status.error || "" })));
    else if (status.loggedIn === false && !app.config?.gateway) banner = h("div.banner.warn", icon("alert", 14), h("span", { dir: "auto" }, t("You are not signed in. Run `{cli} auth login` in a terminal, or point a connection profile at an API key or gateway.", { cli: app.config?.cli || "claude" })));
    if (!banner) return;
    if (status.ok) banner.append(h("button.btn.small.primary", { type: "button", onclick: () => import("./login-dialog.js").then((m) => m.openLoginDialog()) }, t("Sign in")));
    banner.append(h("button.btn.small", { type: "button", onclick: () => import("./settings.js").then((m) => m.openSettings("connection")) }, t("Open connection settings")));
    notice.replaceChildren(banner);
    notice.classList.toggle("hidden", (app.currentId ? agentOf() : defaultAgentId()) !== CLAUDE);
  }).catch(() => {});
  const loadingEl = h("div.chat-loading.hidden", h("span.spinner"));
  chatRoot.append(welcome, loadingEl);

  const requestsHost = h("div.requests");
  const suggestionHost = h("div.suggestion-host");
  const goalHost = h("div.goal-host");
  const composerHost = h("div.composer-host");
  const quickHost = h("div.quick-start");
  const inner = h("div.dock-inner", requestsHost, goalHost, suggestionHost, composerHost, quickHost);
  dockRoot.replaceChildren(inner);
  mountComposer(composerHost);

  const cards = new Map(); // request id -> element

  function renderDock() {
    const conv = currentConv();
    const wanted = conv ? [...conv.requests.values()] : [];
    const ids = new Set(wanted.map((request) => request.id));
    for (const [id, el] of cards) {
      if (!ids.has(id)) {
        el.remove();
        cards.delete(id);
      }
    }
    for (const request of wanted) {
      if (cards.has(request.id)) continue;
      const el = renderRequest(request, { respond: session.respondRequest, conv, toolCard: (tool) => view.cardFor(tool).el });
      cards.set(request.id, el);
      requestsHost.append(el);
      el.scrollIntoView?.({ block: "nearest" });
    }
    const showSuggestion = conv?.suggestion && !isBusy(conv) && !wanted.length;
    suggestionHost.replaceChildren(
      showSuggestion
        ? h("button.suggestion-chip", { type: "button", title: t("Use suggested prompt"), onclick: () => bus.emit("composer:fill", conv.suggestion) }, icon("sparkles", 13), h("span", { dir: "auto" }, conv.suggestion))
        : null,
    );
    renderGoal(conv);
  }

  // /goal: the active completion condition, how many turns it has taken and why the last check said "not yet".
  let shownGoal = null;
  function renderGoal(conv) {
    const goal = conv?.goal || null;
    const key = goal ? `${conv.id}|${goal.condition}|${goal.iterations}|${goal.last_reason || ""}` : null;
    if (key === shownGoal) return;
    shownGoal = key;
    if (!goal) {
      goalHost.replaceChildren();
      return;
    }
    const clear = h("button.btn.small.ghost", { type: "button", title: t("Stop working toward this goal (/goal clear)") }, icon("x", 12), t("Clear"));
    clear.onclick = async () => {
      clear.disabled = true;
      try {
        await session.sendMessage("/goal clear");
      } catch {
        clear.disabled = false; // sendMessage already showed the error
      }
    };
    goalHost.replaceChildren(
      h(
        "div.goal-chip",
        h("span.goal-icon", icon("circle-dot", 14)),
        h(
          "div.goal-text",
          h("div.goal-line", h("strong", t("Goal")), h("span.goal-condition", { dir: "auto", title: goal.condition }, goal.condition)),
          goal.iterations || goal.last_reason
            ? h("div.goal-line.muted", goal.iterations ? h("span", t("{n} turns so far", { n: goal.iterations })) : null, goal.last_reason ? h("span.goal-reason", { dir: "auto", title: goal.last_reason }, goal.last_reason) : null)
            : null,
        ),
        clear,
      ),
    );
  }

  function renderWelcome() {
    const conv = currentConv();
    const empty = !conv?.items.length && !app.loading;
    welcome.classList.toggle("hidden", !empty);
    quickHost.classList.toggle("hidden", !empty);
    document.body.classList.toggle("chat-empty", empty);
    if (empty) fillWelcome();
  }

  // Greeting + project/agent chips + a few starting points; rebuilt on language/project/agent change.
  function fillWelcome() {
    const cwd = app.currentCwd || app.config?.defaultCwd || "";
    const agentId = app.currentId ? agentOf() : defaultAgentId();
    notice.classList.toggle("hidden", !notice.childElementCount || agentId !== CLAUDE);
    const driver = driverOf(agentId);
    const mark = welcome.querySelector(".welcome-mark");
    if (mark) {
      mark.dataset.driver = driver;
      mark.replaceChildren(icon(driverIcon(driver), 30));
    }
    const projectButton = welcome.querySelector(".welcome-project");
    if (projectButton) projectButton.querySelector("span").textContent = session.isScratchCwd(cwd) ? t("New folder") : baseName(cwd);
    const agentButton = welcome.querySelector(".welcome-agent");
    if (agentButton) {
      const several = multiAgent();
      agentButton.classList.toggle("hidden", !several);
      if (several) {
        agentButton.title = t("Choose agent");
        agentButton.setAttribute("aria-label", `${t("Choose agent")}: ${agentLabel(agentId)}`);
        agentButton.replaceChildren(agentBadge(agentId, { label: true, size: 11 }), icon("chevron-down", 12));
      }
    }
    quickHost.replaceChildren(...quickStarts().map((item) => h("button.quick-pill", { type: "button", onclick: () => bus.emit("composer:fill", item.prompt) }, item.label)));
  }

  function switchConversation() {
    const conv = currentConv();
    // "current" is also emitted for a rename, a reload or the window coming back: only another conversation (or a
    // freshly loaded copy of it) rebuilds the timeline, and then the reader keeps their place.
    if (view.conv !== conv) {
      cards.forEach((el) => el.remove());
      cards.clear();
      if (conv) view.setConversation(conv);
    }
    renderDock();
    renderWelcome();
  }

  bus.on("current", switchConversation);
  // conv:update fires for every streamed token: the dock and welcome screen follow at most once per frame.
  const dockSoon = raf(() => {
    renderDock();
    renderWelcome();
  });
  bus.on("conv:update", (id) => {
    if (id !== app.currentId) return;
    view.sync();
    dockSoon();
  });
  bus.on("live", (id) => {
    if (id !== app.currentId) return;
    view.sync();
    renderDock();
  });
  bus.on("loading", (loading) => {
    app.loading = loading;
    loadingEl.classList.toggle("hidden", !loading);
    renderWelcome();
  });
  bus.on("agents", renderWelcome);
  bus.on("meta", (id) => { if (id === app.currentId) renderWelcome(); });
  bus.on("prefs", () => { view.sync(); renderWelcome(); });
  bus.emit("chatview", view); // the split view swaps scroll positions between the two panes
  return view;
}

function quickStarts() {
  return [
    { label: t("Explore this project"), prompt: t("Explore this project and summarize its structure, main modules and how to run it.") },
    { label: t("Review my changes"), prompt: t("Review the current git changes and point out bugs, risks and missing tests.") },
    { label: t("Find and fix a bug"), prompt: t("I have a bug: ") },
    { label: t("Plan a feature"), prompt: t("Plan how to implement: ") },
  ];
}

function buildWelcome() {
  return h(
    "div.welcome",
    h("div.welcome-mark", icon("sparkles", 30)),
    h("h1", t("What should we work on?")),
    h(
      "div.welcome-pills",
      h("button.welcome-project", { type: "button", title: t("Change project folder"), onclick: (event) => { const anchor = event.currentTarget; import("./project-menu.js").then((m) => m.openProjectMenu(anchor, { placement: "bottom-start" })); } }, icon("folder", 14), h("span", ""), icon("chevron-down", 12)),
      h("button.welcome-agent.hidden", { type: "button", title: t("Choose agent"), "aria-label": t("Choose agent"), onclick: (event) => openWelcomeAgentMenu(event.currentTarget) }),
    ),
  );
}

async function handleAction(action, item) {
  try {
    if (action === "fork") await session.forkFrom(app.currentId, item.uuid);
    else if (action === "rewind") await session.rewindTo(item.uuid);
    else if (action === "resend") bus.emit("composer:fill", item.text || "");
  } catch (error) {
    toast(errorMessage(error), "error");
  }
}
