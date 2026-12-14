// The ApplyPatch card: patch-style edits from agents other than Claude Code (Codex file changes, ZCode's ApplyPatch).
// They carry unified-diff hunks instead of old and new strings, so the Edit card cannot show them (docs/DRIVERS.md,
// "Tool names"). Hunks are drawn by the Changes panel's diff renderer, with real line numbers.
import { h, shortPath } from "../core/dom.js";
import { t } from "../core/i18n.js";
import { registerToolRenderer } from "../core/registry.js";
import { codeBlock, filePath } from "../chat/tools.js";
import { toolResultText } from "../chat/reducer.js";
import { parseDiff, renderDiff } from "./workspace-common.js";

const KINDS = {
  add: ["Added", "ok"],
  update: ["Changed", ""],
  delete: ["Removed", "danger"],
  move: ["Moved", "accent"],
};

/** One file of the patch as unified-diff text: an added file's whole content becomes one hunk of new lines. */
function diffText(file) {
  const path = file.file_path || "";
  if (file.kind === "add" && file.content != null && !file.diff) {
    const lines = String(file.content).replace(/\n$/, "").split("\n");
    return `--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join("\n")}`;
  }
  return file.diff ? `--- a/${path}\n+++ b/${file.move_path || path}\n${file.diff}` : "";
}

registerToolRenderer("ApplyPatch", {
  icon: "file-diff",
  title: () => t("Patch"),
  summary(tool) {
    const files = tool.input?.files || [];
    if (files.length === 1) return shortPath(files[0].file_path || "", 60);
    return files.length ? t("{n} files", { n: files.length }) : "";
  },
  body(tool) {
    const files = tool.input?.files || [];
    const parts = files.flatMap((file) => {
      const [label, tone] = KINDS[file.kind] || [file.kind || "Changed", ""];
      const text = diffText(file);
      return [
        h("div.patch-file", filePath(file.file_path || ""), h(`span.badge${tone ? `.${tone}` : ""}`, t(label)), file.move_path ? h("span.muted", { dir: "ltr" }, `→ ${shortPath(file.move_path, 50)}`) : null),
        text ? renderDiff(parseDiff(text), { showFileHeader: false }) : null,
      ];
    });
    // An agent that did not split its patch into files: show it as it came.
    if (!files.length && tool.input?.patch_text) parts.push(codeBlock(tool.input.patch_text, "diff"));
    if (tool.status === "error") {
      const text = tool.result?.text ?? toolResultText(tool.result?.content);
      if (text) parts.push(h("div.tool-section", h("div.tool-label", t("Error")), codeBlock(text, "", { cls: "error" })));
    }
    return parts;
  },
  fileOf: (tool) => (tool.input?.files?.length === 1 ? tool.input.files[0].file_path : undefined),
  defaultOpen: (tool) => tool.status === "error",
});
