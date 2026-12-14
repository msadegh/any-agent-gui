// Model / effort / permission-mode pickers shared by the composer and the command palette.
import { h, popover, promptDialog, toast } from "../core/dom.js";
import { icon } from "../core/icons.js";
import { t } from "../core/i18n.js";
import { app, bus, setPrefs } from "../core/state.js";
import * as session from "../session.js";
import { isModelId, mergeModels, modelFamily, prettyModelName } from "../chat/model-names.js";
import { capsOf, isClaude } from "../core/agents.js";

// ---- remembered models -------------------------------------------------------------
// Claude Code lists only the models it knows (and for some plans keeps an older one, e.g. Fable 5.1 on Team plans), so a
// model you pick with "Custom model…" or that answered you is remembered and listed with the others. Those are Claude
// models: other agents list their own, and nothing is remembered for them.
const MAX_REMEMBERED = 12;

/** The CLI's models plus remembered ones it does not list. */
export function allModels() {
  if (!isClaude()) return app.catalog?.models || [];
  return mergeModels(app.catalog?.models || [], app.prefs.customModels || []);
}

export function rememberModel(id) {
  if (!isClaude() || !isModelId(id) || id === "default") return;
  const known = (app.catalog?.models || []).some((model) => modelFamily(model.value) === modelFamily(id) || modelFamily(model.resolvedModel) === modelFamily(id));
  if (known) return;
  const current = (app.prefs.customModels || []).find((entry) => entry.id === id);
  if (current && Date.now() - (current.at || 0) < 60 * 60 * 1000) return; // already listed and recent: nothing to change
  const list = (app.prefs.customModels || []).filter((entry) => entry.id !== id);
  list.unshift({ id, at: Date.now() });
  setPrefs({ customModels: list.slice(0, MAX_REMEMBERED) });
  bus.emit("catalog");
}

export function forgetModel(id) {
  setPrefs({ customModels: (app.prefs.customModels || []).filter((entry) => entry.id !== id) });
  bus.emit("catalog");
}

export const PERMISSION_MODES = [
  { id: "default", icon: "shield", title: () => t("Ask permissions"), desc: () => t("Claude asks before editing files or running commands.") },
  { id: "acceptEdits", icon: "file-diff", title: () => t("Accept edits"), desc: () => t("File edits are auto-approved; commands still ask.") },
  { id: "plan", icon: "list", title: () => t("Plan mode"), desc: () => t("Claude researches and proposes a plan; nothing is changed.") },
  { id: "auto", icon: "zap", title: () => t("Auto mode"), desc: () => t("A classifier approves safe actions and blocks risky ones.") },
  { id: "dontAsk", icon: "lock", title: () => t("Don't ask"), desc: () => t("Anything not already allowed by rules is denied.") },
  { id: "bypassPermissions", icon: "unlock", title: () => t("Bypass permissions"), desc: () => t("No prompts at all. Use only in a sandbox you trust."), danger: true },
];

export const EFFORTS = [
  { id: "", title: () => t("Auto") },
  { id: "low", title: () => t("Low") },
  { id: "medium", title: () => t("Medium") },
  { id: "high", title: () => t("High") },
  { id: "xhigh", title: () => t("Extra high") },
  { id: "max", title: () => t("Max") },
];

const EFFORT_HINTS = {
  "": () => t("The model decides how much to think"),
  low: () => t("Fastest, least reasoning"),
  medium: () => t("Balanced speed and depth"),
  high: () => t("Thorough reasoning"),
  xhigh: () => t("Deeper reasoning for hard problems"),
  max: () => t("Maximum reasoning: slowest and most expensive"),
};

// Levels other agents use that Claude does not (Codex, ZCode).
const EXTRA_EFFORTS = { minimal: "Minimal", none: "None", ultra: "Ultra", disabled: "Off", enabled: "On" };

/** Effort levels the current model supports (all of them when the catalog does not say). */
export function effortLevelsFor(modelId) {
  const levels = currentModelInfo(modelId)?.supportedEffortLevels;
  // "Auto" leaves the choice to Claude Code; another agent that lists its levels has no such setting.
  const auto = isClaude() || !levels;
  const known = EFFORTS.filter((effort) => (effort.id ? !levels || levels.includes(effort.id) : auto));
  const other = (levels || []).filter((level) => !EFFORTS.some((effort) => effort.id === level));
  return [...known, ...other.map((level) => ({ id: level, title: () => t(EXTRA_EFFORTS[level] || level) }))];
}

/** How an effort level is shown, including the levels only other agents have. */
export function effortTitle(level) {
  return EFFORTS.find((effort) => effort.id === level)?.title() || t(EXTRA_EFFORTS[level] || level);
}

/** Small menu for the reasoning effort, opened from the composer. */
export function openEffortPicker(anchor) {
  const state = session.effective();
  const body = h("div.picker");
  body.append(h("div.picker-section", t("Reasoning effort")));
  for (const effort of effortLevelsFor(state.model)) {
    const active = (state.effort || "") === effort.id;
    body.append(
      h(
        "button.picker-item",
        { type: "button", onclick: () => { session.setEffort(effort.id); pop.close(); } },
        h("span.pi-main", h("span.pi-title", effort.title()), EFFORT_HINTS[effort.id] ? h("span.pi-desc", EFFORT_HINTS[effort.id]()) : null),
        active ? icon("check", 15, "check") : null,
      ),
    );
  }
  const pop = popover(anchor, body, { placement: "top-end", width: 300, className: "model-popover" });
  return pop;
}

/** Model descriptions come from the CLI in English ("Opus 5.5 · Best for ..."); translate known phrases per segment. */
export function describeModel(text) {
  return String(text || "")
    .split(" · ")
    .map((part) => {
      const match = /^Use the default model (currently (.+))$/.exec(part);
      return match ? t("Use the default model (currently {name})", { name: match[1] }) : t(part);
    })
    .join(" · ");
}

export function currentModelInfo(modelId) {
  const models = allModels();
  return models.find((model) => model.value === modelId) || models.find((model) => model.resolvedModel === modelId) || null;
}

export function modelLabel(modelId) {
  if (!modelId || modelId === "default") {
    const def = (app.catalog?.models || []).find((model) => model.value === "default");
    const resolved = (app.catalog?.models || []).find((model) => model.value !== "default" && model.resolvedModel === def?.resolvedModel)?.displayName;
    return resolved ? `${t("Default")} · ${resolved}` : t("Default");
  }
  const info = currentModelInfo(modelId);
  return info?.displayName || prettyModelName(modelId);
}

export function openModelPicker(anchor) {
  const state = session.effective();
  const models = allModels();
  const info = currentModelInfo(state.model);
  const body = h("div.picker");
  body.append(h("div.picker-section", t("Model")));
  if (!models.length) body.append(h("div.muted", { style: { padding: "8px 10px" } }, app.catalogLoading ? t("Loading models…") : t("No models reported.")));
  for (const model of models) {
    const active = model.value === state.model || (state.model === model.resolvedModel && model.value !== "default");
    body.append(
      h(
        "button.picker-item",
        { type: "button", onclick: () => { session.setModel(model.value); pop.close(); } },
        h("span.pi-main", h("span.pi-title", t(model.displayName)), h("span.pi-desc", { dir: model.remembered ? "ltr" : "auto" }, describeModel(model.description) || model.resolvedModel)),
        active ? icon("check", 15, "check") : null,
        model.remembered
          ? h("span.pi-remove", { role: "button", tabindex: "0", title: t("Remove from the list"), onclick: (event) => { event.stopPropagation(); forgetModel(model.value); pop.close(); } }, icon("x", 13))
          : null,
      ),
    );
  }
  const claude = isClaude();
  if (claude) {
    body.append(
      h("button.picker-item", { type: "button", onclick: async () => {
        pop.close();
        const id = await promptDialog({ title: t("Custom model"), label: t("Model ID or alias (e.g. claude-sonnet-5-5)"), placeholder: "claude-…" });
        if (id?.trim()) {
          session.setModel(id.trim());
          rememberModel(id.trim());
        }
      } }, h("span.pi-main", h("span.pi-title", t("Custom model…")), h("span.pi-desc", t("Use any model ID your gateway supports."))), icon("edit", 15)),
    );
  }
  if (info?.supportsEffort !== false && capsOf()?.effort !== false) {
    body.append(h("div.picker-section", t("Effort")));
    body.append(
      h(
        "div.seg",
        { style: { margin: "2px 10px 6px", flexWrap: "wrap" } },
        effortLevelsFor(state.model).map((effort) =>
          h(`button${(state.effort || "") === effort.id ? ".active" : ""}`, { type: "button", onclick: () => { session.setEffort(effort.id); pop.close(); } }, effort.title()),
        ),
      ),
    );
  }
  // Extended thinking, fast mode, ultracode and the advisor are Claude Code settings.
  if (claude && (info?.supportsThinkingOff !== false || state.thinkingEnabled === false)) {
    const input = h("input", { type: "checkbox", checked: state.thinkingEnabled !== false });
    input.addEventListener("change", () => session.setThinking(input.checked));
    body.append(h("label.switch", { style: { padding: "6px 10px" } }, input, h("span", t("Extended thinking"))));
  }
  if (claude) appendSpeedOptions(body, state, info);
  const pop = popover(anchor, body, { placement: "top-start", width: 340, className: "model-popover" });
  return pop;
}

// ---- fast mode / ultracode / advisor ------------------------------------------------
// Session settings of Claude Code, set through applyFlagSettings (see session.setFlagSettings). Each row appears only
// when this session can use it: fast mode when the model supports it, ultracode when the session has the Workflow
// tool, the advisor when there is a model list to pick from.
function appendSpeedOptions(body, state, info) {
  const id = app.currentId;
  const settings = (() => { const value = session.effectiveMeta(id).settings; return value && typeof value === "object" ? value : {}; })();
  const rows = [];

  if (info?.supportsFastMode === true) {
    const fastState = app.live.get(id)?.init?.fast_mode_state ?? app.catalog?.fastMode?.state;
    const reason = app.catalog?.fastMode?.disabledReason;
    const on = settings.fastMode ?? fastState === "on";
    // "sdk_opt_in_required" is what turning fast mode on from here answers, so it must not block the switch
    const blocked = Boolean(reason) && !on && !["sdk_opt_in_required", "pending"].includes(reason);
    const input = h("input", { type: "checkbox", checked: on, disabled: blocked });
    input.addEventListener("change", async () => { if (!(await session.setFlagSettings({ fastMode: input.checked }))) input.checked = !input.checked; });
    rows.push(
      h("label.switch.speed-row", input, h("span.pi-main", h("span", t("Fast mode")), h("span.pi-desc", blocked ? t("Not available right now ({reason}).", { reason }) : fastState === "cooldown" ? t("Paused after a rate limit; it resumes by itself.") : t("Faster output on this model.")))),
    );
  }

  const tools = app.live.get(id)?.init?.tools;
  if (Array.isArray(tools) && tools.some((tool) => (tool?.name || tool) === "Workflow")) {
    const input = h("input", { type: "checkbox", checked: settings.ultracode === true });
    input.addEventListener("change", async () => { if (!(await session.setFlagSettings({ ultracode: input.checked }))) input.checked = !input.checked; });
    rows.push(h("label.switch.speed-row", input, h("span.pi-main", h("span", t("Ultracode")), h("span.pi-desc", t("Plans and runs larger work as workflows, at any effort level.")))));
  }

  const choices = allModels().filter((model) => model.value !== "default");
  if (choices.length) {
    const select = h("select.input.speed-select", { "aria-label": t("Advisor model") }, h("option", { value: "" }, t("Off")), ...choices.map((model) => h("option", { value: model.value, selected: settings.advisorModel === model.value }, t(model.displayName))));
    if (settings.advisorModel && !choices.some((model) => model.value === settings.advisorModel)) select.append(h("option", { value: settings.advisorModel, selected: true }, settings.advisorModel));
    select.addEventListener("change", () => session.setFlagSettings({ advisorModel: select.value || null }));
    rows.push(h("label.speed-row.advisor", h("span.pi-main", h("span", t("Advisor model")), h("span.pi-desc", t("A second model Claude can consult on hard decisions."))), select));
  }

  if (!rows.length) return;
  body.append(h("div.picker-section", t("Speed and extras")), ...rows, h("div.pi-note", t("These use more of your plan or budget: fast mode costs more per token, ultracode and the advisor add model calls.")));
}

// Other agents name their own modes (docs/DRIVERS.md: capabilities.permissionModes); the icon follows what the id says.
function modeIcon(id) {
  if (/plan/.test(id)) return "list";
  if (/read/.test(id)) return "eye";
  if (/edit/.test(id)) return "file-diff";
  if (/full|yolo|bypass|never/.test(id)) return "unlock";
  if (/auto|guarded/.test(id)) return "zap";
  return "shield";
}

/** The permission modes of a session's agent: Claude Code's own, or the ones its agent reports. */
export function permissionModes(id = app.currentId) {
  if (isClaude(id)) return PERMISSION_MODES;
  return (capsOf(id)?.permissionModes || []).map((mode) => ({
    id: mode.id,
    icon: modeIcon(mode.id),
    title: () => t(mode.label || mode.id),
    desc: () => (mode.description ? t(mode.description) : ""),
    danger: /full|yolo|bypass/.test(mode.id),
  }));
}

export function openModePicker(anchor) {
  const state = session.effective();
  const claude = isClaude();
  const body = h("div.picker");
  body.append(h("div.picker-section", t("Permission mode")));
  for (const mode of permissionModes()) {
    body.append(
      h(
        "button.picker-item",
        { type: "button", onclick: async () => {
          pop.close();
          if (claude && mode.id === "bypassPermissions") {
            if (!app.prefs.allowBypass) {
              toast(t("Enable “Allow bypass mode” in Settings → Permissions first."), "error");
              return;
            }
            // Bypass must be declared when the process starts, so restart in place.
            await session.applyStartOptions({ allowBypass: true, permissionMode: mode.id });
            return;
          }
          session.setPermissionMode(mode.id);
        } },
        icon(mode.icon, 16),
        h("span.pi-main", h("span.pi-title", { style: mode.danger ? { color: "var(--danger)" } : null }, mode.title()), mode.desc() ? h("span.pi-desc", mode.desc()) : null),
        modeInfo(state.permissionMode).id === mode.id ? icon("check", 15, "check") : null,
      ),
    );
  }
  const pop = popover(anchor, body, { placement: "top-start", width: 360 });
  return pop;
}

/** A mode of the current session's agent by id; its first mode when the id is not one of them. */
export function modeInfo(id) {
  const modes = permissionModes();
  return modes.find((mode) => mode.id === id) || modes[0] || PERMISSION_MODES[0];
}
