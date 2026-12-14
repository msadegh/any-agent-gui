// Agent Client Protocol (ACP) driver: connects any ACP coding-agent CLI (Antigravity `agy acp` first)
// to Any Agent GUI over NDJSON JSON-RPC 2.0 on stdio. One child process per configured agent multiplexes
// sessions, listing, history replays (`session/load`) and catalog queries. See docs/DRIVERS.md.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { APP_NAME, agentEnv, resolveCommand } from "../config.mjs";
import { AgentSession } from "./agent-session.mjs";
import { createRpc } from "./rpc.mjs";
import * as sdk from "./sdk-shape.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(join(HERE, "..", "..", "..", "package.json"), "utf8")).version || "0.10.0";
  } catch {
    return "0.10.0";
  }
})();

// Safe characters for quoting arguments through Windows cmd.exe when spawning a .cmd/.bat shim.
const WIN_SHELL_SAFE = /^[^"%&|<>^\r\n]+$/;
const COMMANDS_WAIT_MS = 150;
const CANCEL_WAIT_MS = 10_000;
const MAX_LIST_PAGES = 20;

const DEFAULT_PERMISSION_MODES = [
  { id: "default", label: "Default", description: "Ask before edits and commands" },
];

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normCwd(dir) {
  if (!dir) return "";
  const resolved = resolve(String(dir));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function sameCwd(a, b) {
  if (!a || !b) return false;
  return normCwd(a) === normCwd(b);
}

function parseTimestamp(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

/**
 * Strip Antigravity's `"Command exited with code N.\n\nCommand output:\n"` PTY header
 * and normalise `\r\n` line endings to `\n`.
 */
export function cleanCommandOutput(rawText, { isError = false } = {}) {
  let text = String(rawText ?? "").replace(/\r\n/g, "\n");
  const withBody = /^Command exited with [^\n]*\n+Command output:\n([\s\S]*)$/.exec(text);
  if (withBody) {
    const stripped = withBody[1];
    if (stripped || !isError) return stripped;
    return text.split("\n")[0];
  }
  if (/^Command exited with code 0\.?\s*$/.test(text)) return "";
  return text;
}

function extractTextFromContent(items) {
  if (!Array.isArray(items)) return "";
  const parts = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "content" && item.content) {
      const inner = item.content;
      if (inner.type === "text" && typeof inner.text === "string") parts.push(inner.text);
      else if (inner.type === "resource" && typeof inner.resource?.text === "string") parts.push(inner.resource.text);
      else if (inner.type === "resource_link" && inner.uri) parts.push(String(inner.uri));
    } else if (item.type === "text" && typeof item.text === "string") {
      parts.push(item.text);
    }
  }
  return parts.join("\n");
}

function extractResultBlocks(items) {
  if (!Array.isArray(items)) return null;
  const blocks = [];
  let hasImage = false;
  for (const item of items) {
    if (item?.type !== "content" || !item.content) continue;
    const inner = item.content;
    if (inner.type === "image" && typeof inner.data === "string") {
      hasImage = true;
      blocks.push({
        type: "image",
        source: { type: "base64", media_type: inner.mimeType || "image/png", data: inner.data },
      });
    } else if (inner.type === "text" && typeof inner.text === "string") {
      blocks.push({ type: "text", text: inner.text });
    } else if (inner.type === "resource" && typeof inner.resource?.text === "string") {
      blocks.push({ type: "text", text: inner.resource.text });
    }
  }
  return hasImage ? blocks : null;
}

function parseTodoSteps(rawSteps) {
  let list = rawSteps;
  if (typeof list === "string") {
    try { list = JSON.parse(list); } catch { list = []; }
  }
  if (!Array.isArray(list)) return [];
  return list
    .filter((step) => step && typeof step === "object")
    .map((step) => {
      const rawStatus = String(step.status || "pending");
      const status = rawStatus === "done" || rawStatus === "completed" || rawStatus === "skipped"
        ? "completed"
        : rawStatus === "in_progress"
          ? "in_progress"
          : "pending";
      const label = String(step.title ?? step.content ?? "");
      return {
        content: label,
        activeForm: String(step.activeForm ?? label),
        status,
      };
    });
}

function parseEditsList(rawEdits) {
  let list = rawEdits;
  if (typeof list === "string") {
    try { list = JSON.parse(list); } catch { return null; }
  }
  if (!Array.isArray(list) || !list.length) return null;
  return list
    .filter((entry) => entry && typeof entry === "object")
    .map((entry) => ({
      old_string: String(entry.Target ?? entry.old_string ?? entry.oldText ?? ""),
      new_string: String(entry.Replacement ?? entry.new_string ?? entry.newText ?? ""),
    }));
}

/**
 * Map an ACP tool-call snapshot to a Claude Code tool card (`name`, `input`) and
 * its `tool_result` payload (`resultContent`, `isError`). Dispatches by agent tool
 * name first (Antigravity vocabulary), then by ACP `kind`.
 */
export function mapAcpTool(snapshot = {}) {
  const rawName = typeof snapshot.name === "string" ? snapshot.name.trim() : "";
  const kind = typeof snapshot.kind === "string" ? snapshot.kind : "";
  const raw = isPlainObject(snapshot.rawInput) ? snapshot.rawInput : {};
  const firstLocation = Array.isArray(snapshot.locations) ? snapshot.locations[0]?.path : undefined;
  const firstDiff = Array.isArray(snapshot.content) ? snapshot.content.find((c) => c?.type === "diff") : null;
  const contentText = extractTextFromContent(snapshot.content);
  const imageBlocks = extractResultBlocks(snapshot.content);
  const rawOutput = snapshot.rawOutput;

  const exitCode = typeof rawOutput?.exit_code === "number"
    ? rawOutput.exit_code
    : typeof rawOutput?.exitCode === "number"
      ? rawOutput.exitCode
      : null;

  let name = "";
  let input = {};
  let isCommand = false;
  let isSilentDiffTool = false;

  // 1. Agent-specific tool names (Antigravity first, plus MCP and already-mapped names).
  switch (rawName) {
    case "run_command": {
      name = "Bash";
      isCommand = true;
      input = {
        command: String(raw.CommandLine ?? raw.command ?? snapshot.title ?? ""),
        ...(raw.toolSummary || raw.description ? { description: String(raw.toolSummary ?? raw.description) } : {}),
        ...(raw.IsDaemon !== undefined ? { run_in_background: Boolean(raw.IsDaemon) } : {}),
      };
      break;
    }
    case "read_file": {
      name = "Read";
      const start = Number(raw.StartLine);
      const end = Number(raw.EndLine);
      const hasStart = Number.isFinite(start) && start > 0;
      const hasEnd = Number.isFinite(end) && end > 0;
      input = {
        file_path: String(raw.Path ?? raw.file_path ?? firstLocation ?? ""),
        ...(hasStart ? { offset: start } : {}),
        ...(hasStart && hasEnd && end >= start
          ? { limit: end - start + 1 }
          : !hasStart && hasEnd
            ? { limit: end }
            : {}),
      };
      break;
    }
    case "write_file": {
      name = "Write";
      isSilentDiffTool = true;
      input = {
        file_path: String(raw.Path ?? raw.file_path ?? firstDiff?.path ?? firstLocation ?? ""),
        content: typeof raw.Content === "string"
          ? raw.Content
          : typeof raw.content === "string"
            ? raw.content
            : String(firstDiff?.newText ?? ""),
      };
      break;
    }
    case "edit_file": {
      isSilentDiffTool = true;
      const filePath = String(raw.Path ?? raw.file_path ?? firstDiff?.path ?? firstLocation ?? "");
      const edits = parseEditsList(raw.Edits ?? raw.edits);
      if (edits && edits.length > 1) {
        name = "MultiEdit";
        input = { file_path: filePath, edits };
      } else if (edits && edits.length === 1) {
        name = "Edit";
        input = { file_path: filePath, old_string: edits[0].old_string, new_string: edits[0].new_string };
      } else if (raw.Target !== undefined || raw.Replacement !== undefined || raw.old_string !== undefined) {
        name = "Edit";
        input = {
          file_path: filePath,
          old_string: String(raw.Target ?? raw.old_string ?? ""),
          new_string: String(raw.Replacement ?? raw.new_string ?? ""),
        };
      } else {
        name = "Edit";
        input = {
          file_path: filePath,
          old_string: String(firstDiff?.oldText ?? ""),
          new_string: String(firstDiff?.newText ?? ""),
        };
      }
      break;
    }
    case "search_web": {
      name = "WebSearch";
      input = {
        query: String(raw.query ?? snapshot.title ?? ""),
        ...(raw.domain ? { allowed_domains: [String(raw.domain)] } : {}),
      };
      break;
    }
    case "update_steps": {
      name = "TodoWrite";
      input = { todos: parseTodoSteps(raw.steps) };
      break;
    }
    case "read_url_content": {
      name = "WebFetch";
      input = {
        url: String(raw.Url ?? raw.url ?? snapshot.title ?? ""),
        ...(raw.prompt ? { prompt: String(raw.prompt) } : {}),
      };
      break;
    }
    case "invoke_subagent":
    case "browser_subagent": {
      name = "Task";
      input = {
        subagent_type: String(raw.TypeName ?? raw.subagent_type ?? rawName),
        description: String(raw.Role ?? raw.description ?? snapshot.title ?? ""),
        prompt: String(raw.Prompt ?? raw.prompt ?? ""),
      };
      break;
    }
    case "manage_task": {
      name = "manage_task";
      input = raw;
      break;
    }
    case "call_mcp_tool": {
      const server = raw.serverName ?? raw.server;
      const tool = raw.toolName ?? raw.tool;
      if (server && tool) {
        name = `mcp__${server}__${tool}`;
        input = isPlainObject(raw.arguments) ? raw.arguments : isPlainObject(raw.args) ? raw.args : raw;
      } else {
        name = rawName;
        input = raw;
      }
      break;
    }
    default:
      if (rawName.startsWith("mcp__")) {
        name = rawName;
        input = raw;
      } else if (["Bash", "Read", "Write", "Edit", "MultiEdit", "Grep", "Glob", "WebSearch", "WebFetch", "TodoWrite", "Task", "Agent", "AskUserQuestion", "ExitPlanMode"].includes(rawName)) {
        name = rawName;
        if (rawName === "Bash") isCommand = true;
        if (rawName === "Write" || rawName === "Edit" || rawName === "MultiEdit") isSilentDiffTool = true;
        input = raw;
      }
      break;
  }

  // 2. Generic fallback by ACP `kind` when the tool name did not match a known tool.
  if (!name) {
    switch (kind) {
      case "read":
        name = "Read";
        input = {
          file_path: String(raw.file_path ?? raw.path ?? raw.Path ?? firstLocation ?? snapshot.title ?? ""),
          ...(Number.isFinite(Number(raw.offset ?? raw.line)) ? { offset: Number(raw.offset ?? raw.line) } : {}),
          ...(Number.isFinite(Number(raw.limit)) ? { limit: Number(raw.limit) } : {}),
        };
        break;
      case "edit": {
        isSilentDiffTool = true;
        const filePath = String(firstDiff?.path ?? raw.file_path ?? raw.path ?? raw.Path ?? firstLocation ?? "");
        if (firstDiff) {
          if (firstDiff.oldText === undefined || firstDiff.oldText === null) {
            name = "Write";
            input = { file_path: filePath, content: String(firstDiff.newText ?? raw.content ?? "") };
          } else {
            name = "Edit";
            input = { file_path: filePath, old_string: String(firstDiff.oldText), new_string: String(firstDiff.newText ?? "") };
          }
        } else if (raw.old_string !== undefined || raw.oldText !== undefined) {
          name = "Edit";
          input = {
            file_path: filePath,
            old_string: String(raw.old_string ?? raw.oldText ?? ""),
            new_string: String(raw.new_string ?? raw.newText ?? ""),
          };
        } else if (raw.content !== undefined || raw.Content !== undefined || raw.newText !== undefined) {
          name = "Write";
          input = { file_path: filePath, content: String(raw.content ?? raw.Content ?? raw.newText ?? "") };
        } else {
          name = "Edit";
          input = { file_path: filePath, old_string: "", new_string: "" };
        }
        break;
      }
      case "execute":
        name = "Bash";
        isCommand = true;
        input = {
          command: String(raw.command ?? raw.CommandLine ?? snapshot.title ?? ""),
          ...(raw.description || raw.toolSummary ? { description: String(raw.description ?? raw.toolSummary) } : {}),
          ...(raw.run_in_background !== undefined ? { run_in_background: Boolean(raw.run_in_background) } : {}),
        };
        break;
      case "search":
        name = "Grep";
        input = {
          pattern: String(raw.pattern ?? raw.query ?? snapshot.title ?? ""),
          ...(raw.path || firstLocation ? { path: String(raw.path ?? firstLocation) } : {}),
          ...(raw.glob ? { glob: String(raw.glob) } : {}),
        };
        break;
      case "fetch":
        name = "WebFetch";
        input = {
          url: String(raw.url ?? raw.Url ?? raw.uri ?? snapshot.title ?? ""),
          ...(raw.prompt ? { prompt: String(raw.prompt) } : {}),
        };
        break;
      case "switch_mode":
        name = "ExitPlanMode";
        input = raw;
        break;
      default:
        name = rawName || snapshot.title || kind || "tool";
        input = isPlainObject(snapshot.rawInput)
          ? snapshot.rawInput
          : snapshot.rawInput !== undefined && snapshot.rawInput !== null
            ? { value: snapshot.rawInput }
            : {};
        break;
    }
  }

  // 3. Extract result payload and error flag.
  let isError = snapshot.status === "failed" || (isCommand && exitCode !== null && exitCode !== 0);
  let resultContent = "";

  if (imageBlocks) {
    resultContent = imageBlocks;
  } else if (isCommand) {
    const rawOutText = contentText
      || (typeof rawOutput?.output === "string" ? rawOutput.output : typeof rawOutput === "string" ? rawOutput : "");
    const headerExit = /^Command exited with code (\d+)/.exec(rawOutText);
    if (!isError && headerExit && Number(headerExit[1]) !== 0) isError = true;
    resultContent = cleanCommandOutput(rawOutText, { isError });
  } else if (contentText) {
    resultContent = contentText.replace(/\r\n/g, "\n");
  } else if (typeof rawOutput === "string") {
    resultContent = rawOutput.replace(/\r\n/g, "\n");
  } else if (typeof rawOutput?.output === "string") {
    resultContent = rawOutput.output.replace(/\r\n/g, "\n");
  } else if (typeof rawOutput?.error === "string") {
    resultContent = rawOutput.error;
  } else if (!isSilentDiffTool && name !== "TodoWrite" && isPlainObject(rawOutput) && Object.keys(rawOutput).length > 0) {
    resultContent = JSON.stringify(rawOutput, null, 2);
  }

  return { name, input, resultContent, isError };
}

function flattenSelectOptions(options) {
  if (!Array.isArray(options)) return [];
  const flat = [];
  for (const item of options) {
    if (!item || typeof item !== "object") continue;
    if (Array.isArray(item.options)) {
      for (const child of item.options) {
        if (child && typeof child === "object" && child.value !== undefined) flat.push(child);
      }
    } else if (item.value !== undefined) {
      flat.push(item);
    }
  }
  return flat;
}

/**
 * Extract normalized models, efforts, permissionModes and current selections from ACP
 * `configOptions`, falling back to legacy `models` and `modes` when absent.
 */
export function parseConfigState({ configOptions, models: legacyModels, modes: legacyModes } = {}) {
  const opts = Array.isArray(configOptions) ? configOptions : [];
  const modelOpt = opts.find((o) => o?.category === "model") || opts.find((o) => o?.id === "model") || null;
  const effortOpt = opts.find((o) => o?.category === "thought_level")
    || opts.find((o) => o?.id === "thought_level" || o?.id === "effort")
    || null;
  const modeOpt = opts.find((o) => o?.category === "mode") || opts.find((o) => o?.id === "mode") || null;

  const efforts = effortOpt
    ? flattenSelectOptions(effortOpt.options).map((o) => ({
        id: String(o.value),
        label: String(o.name || o.value),
        ...(o.description ? { description: String(o.description) } : {}),
      }))
    : [];
  const effortIds = efforts.map((e) => e.id);
  const currentEffort = effortOpt?.currentValue !== undefined && effortOpt?.currentValue !== null
    ? String(effortOpt.currentValue)
    : null;

  const availableLegacyIds = Array.isArray(legacyModels?.availableModels)
    ? new Set(legacyModels.availableModels.map((m) => String(m?.modelId ?? m?.id ?? "")).filter(Boolean))
    : null;

  let models = [];
  let currentModel = null;
  if (modelOpt) {
    currentModel = modelOpt.currentValue ? String(modelOpt.currentValue) : null;
    models = flattenSelectOptions(modelOpt.options).map((o) => {
      const value = String(o.value);
      let supportedLevels = effortIds;
      let supportsEffort = effortIds.length > 0;
      if (availableLegacyIds && availableLegacyIds.size > 0 && effortIds.length > 0) {
        const matched = effortIds.filter((lvl) => availableLegacyIds.has(`${value}-${lvl}`));
        if (matched.length > 0) {
          supportedLevels = matched;
        } else if (availableLegacyIds.has(value)) {
          supportsEffort = false;
          supportedLevels = [];
        }
      }
      return {
        value,
        displayName: String(o.name || value),
        description: String(o.description || ""),
        supportsEffort,
        ...(supportsEffort ? { supportedEffortLevels: supportedLevels } : {}),
        supportsThinkingOff: false,
      };
    });
  } else if (Array.isArray(legacyModels?.availableModels) && legacyModels.availableModels.length) {
    currentModel = legacyModels.currentModelId ? String(legacyModels.currentModelId) : null;
    models = legacyModels.availableModels.map((m) => {
      const value = String(m.modelId ?? m.id ?? "");
      return {
        value,
        displayName: String(m.name || value),
        description: String(m.description || ""),
        supportsEffort: false,
        supportsThinkingOff: false,
      };
    });
  }

  let permissionModes = null;
  let currentMode = "default";
  if (modeOpt) {
    currentMode = modeOpt.currentValue ? String(modeOpt.currentValue) : "default";
    permissionModes = flattenSelectOptions(modeOpt.options).map((o) => ({
      id: String(o.value),
      label: String(o.name || o.value),
      description: String(o.description || ""),
    }));
  } else if (Array.isArray(legacyModes?.availableModes) && legacyModes.availableModes.length) {
    currentMode = legacyModes.currentModeId ? String(legacyModes.currentModeId) : "default";
    permissionModes = legacyModes.availableModes.map((m) => ({
      id: String(m.id),
      label: String(m.name || m.id),
      description: String(m.description || ""),
    }));
  }

  return {
    modelConfigId: modelOpt?.id || null,
    effortConfigId: effortOpt?.id || null,
    modeConfigId: modeOpt?.id || null,
    models,
    efforts,
    permissionModes: permissionModes?.length ? permissionModes : null,
    currentModel,
    currentEffort,
    currentMode,
  };
}

function normalizeCommands(availableCommands) {
  if (!Array.isArray(availableCommands)) return [];
  const seen = new Set();
  const out = [];
  for (const item of availableCommands) {
    const name = String(item?.name || "").trim().replace(/^\//, "");
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const hint = item?.input?.hint ?? item?.argumentHint;
    out.push({
      name,
      description: String(item?.description || ""),
      ...(hint ? { argumentHint: String(hint) } : {}),
    });
  }
  return out;
}

function mapUsage(raw) {
  if (!raw || typeof raw !== "object") return {};
  return {
    input_tokens: Number(raw.inputTokens ?? raw.input_tokens) || 0,
    output_tokens: Number(raw.outputTokens ?? raw.output_tokens) || 0,
    cache_read_input_tokens: Number(raw.cachedReadTokens ?? raw.cache_read_input_tokens) || 0,
    cache_creation_input_tokens: Number(raw.cachedWriteTokens ?? raw.cache_creation_input_tokens) || 0,
  };
}

/**
 * Stateful translator from ACP `session/update` notifications to SDK-shaped messages.
 * Shared between live turns (`stream: true`) and `session/load` history replays (`stream: false`).
 */
export function createAcpTranslator({
  sessionId = null,
  getModel = () => null,
  stream = true,
  emit,
  nextUserUuid = null,
} = {}) {
  const tools = new Map();
  let currentReply = null; // { reply, groupKey }
  let pendingUser = null; // { messageId, texts, images, files }
  let syntheticSeq = 0;

  function flushUser() {
    if (!pendingUser) return;
    const u = pendingUser;
    pendingUser = null;
    const text = u.texts.join("");
    const shownText = u.files.length
      ? [text, ...u.files.map((name) => `[${name}]`)].filter(Boolean).join("\n\n")
      : text;
    if (!shownText && !u.images.length) return;
    const uuid = nextUserUuid?.(shownText) || randomUUID();
    emit(sdk.userMessage(shownText, { uuid, sessionId, images: u.images }));
  }

  function finishReply({ stopReason = "end_turn" } = {}) {
    if (!currentReply) return;
    const { reply } = currentReply;
    currentReply = null;
    reply.finish({ stopReason });
  }

  function ensureReplyForChunk(messageId) {
    flushUser();
    const key = messageId || null;
    if (currentReply) {
      if (key !== null && currentReply.groupKey === key) return currentReply.reply;
      if (key === null && currentReply.groupKey === null) return currentReply.reply;
      finishReply();
    }
    const id = key || `acp_msg_${++syntheticSeq}_${randomUUID().slice(0, 8)}`;
    const reply = sdk.createReply({ id, model: getModel() || null, sessionId, stream, emit });
    currentReply = { reply, groupKey: key };
    return reply;
  }

  function ensureReplyForTool() {
    flushUser();
    if (currentReply) return currentReply.reply;
    const id = `acp_msg_${++syntheticSeq}_${randomUUID().slice(0, 8)}`;
    const reply = sdk.createReply({ id, model: getModel() || null, sessionId, stream, emit });
    currentReply = { reply, groupKey: null };
    return reply;
  }

  function upsertTool(rawUpdate, { emitMessages = true, cancelling = false } = {}) {
    const toolCallId = rawUpdate?.toolCallId;
    if (!toolCallId) return null;

    let entry = tools.get(toolCallId);
    const prev = entry?.snapshot || {};
    const snapshot = {
      toolCallId,
      name: typeof rawUpdate.name === "string" ? rawUpdate.name : prev.name,
      kind: rawUpdate.kind ?? prev.kind,
      title: rawUpdate.title ?? prev.title,
      status: rawUpdate.status ?? prev.status ?? "pending",
      locations: rawUpdate.locations ?? prev.locations,
      rawInput: rawUpdate.rawInput !== undefined && rawUpdate.rawInput !== null
        ? rawUpdate.rawInput
        : rawUpdate.args !== undefined && rawUpdate.args !== null
          ? rawUpdate.args
          : prev.rawInput,
      rawOutput: rawUpdate.rawOutput !== undefined && rawUpdate.rawOutput !== null
        ? rawUpdate.rawOutput
        : prev.rawOutput,
      content: rawUpdate.content !== undefined ? rawUpdate.content : prev.content,
    };

    if (!entry) {
      entry = {
        snapshot,
        ownerMessageId: null,
        emittedName: null,
        emittedInputJson: null,
        resultEmitted: false,
        denied: false,
        denyReason: "",
      };
      tools.set(toolCallId, entry);
    } else {
      entry.snapshot = snapshot;
    }

    const mapped = mapAcpTool(snapshot);
    if (!emitMessages) return { entry, mapped };

    const inputJson = JSON.stringify(mapped.input ?? {});
    if (!entry.ownerMessageId) {
      const reply = ensureReplyForTool();
      entry.ownerMessageId = reply.id;
      entry.emittedName = mapped.name;
      entry.emittedInputJson = inputJson;
      reply.toolUse(toolCallId, mapped.name, mapped.input);
    } else if (entry.emittedName !== mapped.name || entry.emittedInputJson !== inputJson) {
      entry.emittedName = mapped.name;
      entry.emittedInputJson = inputJson;
      emit(sdk.toolUse(entry.ownerMessageId, toolCallId, mapped.name, mapped.input, {
        model: getModel() || null,
        sessionId,
      }));
    }

    if (!entry.resultEmitted && (snapshot.status === "completed" || snapshot.status === "failed")) {
      if (cancelling && snapshot.status === "failed" && !entry.denied && !mapped.resultContent) {
        return { entry, mapped };
      }
      entry.resultEmitted = true;
      if (entry.denied) {
        if (currentReply) currentReply.reply.toolDenied(toolCallId, entry.denyReason);
        else emit(sdk.toolDenied(toolCallId, entry.denyReason, { sessionId }));
      } else if (currentReply) {
        currentReply.reply.toolResult(toolCallId, mapped.resultContent, mapped.isError);
      } else {
        emit(sdk.toolResult(toolCallId, mapped.resultContent, mapped.isError, { sessionId }));
      }
    }

    return { entry, mapped };
  }

  function noteToolDenied(toolCallId, reason = "") {
    if (!toolCallId) return;
    let entry = tools.get(toolCallId);
    if (!entry) {
      entry = {
        snapshot: { toolCallId },
        ownerMessageId: null,
        emittedName: null,
        emittedInputJson: null,
        resultEmitted: false,
        denied: true,
        denyReason: String(reason || ""),
      };
      tools.set(toolCallId, entry);
    } else {
      entry.denied = true;
      entry.denyReason = String(reason || "");
    }
  }

  function handleUpdate(update, { cancelling = false } = {}) {
    if (!update || typeof update !== "object") return;
    switch (update.sessionUpdate) {
      case "user_message_chunk": {
        if (stream) return;
        finishReply();
        const msgId = update.messageId || null;
        const c = update.content || {};
        if (pendingUser) {
          if (msgId !== null && pendingUser.messageId !== msgId) flushUser();
          else if (msgId === null && pendingUser.messageId !== null) flushUser();
          else if (msgId === null && c.type === "text" && pendingUser.texts.length > 0) flushUser();
        }
        if (!pendingUser) pendingUser = { messageId: msgId, texts: [], images: [], files: [] };
        if (c.type === "text" && typeof c.text === "string") {
          pendingUser.texts.push(c.text);
        } else if (c.type === "image" && typeof c.data === "string") {
          pendingUser.images.push({ mediaType: c.mimeType || "image/png", data: c.data });
        } else if (c.type === "resource") {
          const uri = String(c.resource?.uri || "");
          const base = decodeURIComponent(uri.split("/").pop() || "file");
          pendingUser.files.push(base);
        } else if (c.type === "resource_link") {
          pendingUser.files.push(String(c.name || c.uri || "file"));
        }
        break;
      }
      case "agent_thought_chunk": {
        const text = typeof update.content?.text === "string" ? update.content.text : "";
        if (!text) return;
        ensureReplyForChunk(update.messageId || null).thinking(text);
        break;
      }
      case "agent_message_chunk": {
        const text = typeof update.content?.text === "string" ? update.content.text : "";
        if (!text) return;
        ensureReplyForChunk(update.messageId || null).text(text);
        break;
      }
      case "tool_call":
      case "tool_call_update": {
        upsertTool(update, { emitMessages: true, cancelling });
        break;
      }
      default:
        break;
    }
  }

  function finish({ stopReason = "end_turn" } = {}) {
    flushUser();
    for (const entry of tools.values()) {
      if (entry.denied && !entry.resultEmitted && entry.ownerMessageId) {
        entry.resultEmitted = true;
        emit(sdk.toolDenied(entry.snapshot.toolCallId, entry.denyReason, { sessionId }));
      }
    }
    finishReply({ stopReason });
  }

  function resetTurnState() {
    currentReply = null;
    pendingUser = null;
  }

  return {
    tools,
    upsertTool,
    noteToolDenied,
    handleUpdate,
    finish,
    resetTurnState,
    hasOpenReply: () => Boolean(currentReply),
  };
}

function spawnAcpChild(bin, args, { cwd, env }) {
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(bin)) {
    const all = [bin, ...args];
    if (!all.every((part) => WIN_SHELL_SAFE.test(String(part)))) {
      throw new Error(`Command contains characters that cannot be passed safely to cmd.exe: ${bin}`);
    }
    const quoted = `"${all.map((part) => `"${part}"`).join(" ")}"`;
    return spawn(env.ComSpec || process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", quoted], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
  }
  return spawn(bin, args, {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
}

function pickPermissionOption(options, kind) {
  const list = Array.isArray(options) ? options : [];
  if (kind === "allow_always") {
    return list.find((o) => o?.kind === "allow_always") || null;
  }
  if (kind === "allow_once") {
    return list.find((o) => o?.kind === "allow_once")
      || list.find((o) => o?.kind === "allow_always")
      || list.find((o) => /allow/i.test(String(o?.optionId || o?.name || "")))
      || list[0]
      || null;
  }
  if (kind === "reject_always") {
    return list.find((o) => o?.kind === "reject_always") || null;
  }
  return list.find((o) => o?.kind === "reject_once")
    || list.find((o) => o?.kind === "reject_always")
    || list.find((o) => /reject|deny/i.test(String(o?.optionId || o?.name || "")))
    || null;
}

export function createDriver(agent, deps = {}) {
  const { config, store } = deps;

  const capabilities = {
    images: true,
    files: true,
    interrupt: true,
    steer: false,
    resume: true,
    fork: false,
    rename: false,
    delete: false,
    rewind: false,
    models: true,
    effort: true,
    permissionModes: DEFAULT_PERMISSION_MODES,
    approvals: agent?.options?.approvals === "auto" ? "auto" : "ask",
    alwaysAllow: "emulated",
    denyWithReason: false,
    askUser: true,
    planMode: false,
    subagents: false,
    todos: true,
    usage: true,
    contextUsage: true,
    rateLimits: false,
    cost: false,
    commands: true,
    mcpStatus: false,
    skills: false,
    claudeOnly: false,
  };

  let conn = null;
  let connPromise = null;
  let idleTimer = null;
  let cachedCatalogState = null; // last seen parsed config + commands across sessions
  const sessionTitles = new Map(); // nativeId -> latest generated title
  const sessionCwds = new Map(); // nativeId -> cwd seen from list/open

  function getIdleMs() {
    const optMs = Number(agent?.options?.idleMs);
    if (Number.isFinite(optMs) && optMs > 0) return optMs;
    if (Number.isFinite(deps.agents?.idleMs) && deps.agents.idleMs > 0) return deps.agents.idleMs;
    const minutes = Number(config?.agentIdleMinutes);
    return (Number.isFinite(minutes) && minutes > 0 ? minutes : 15) * 60_000;
  }

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function touchIdle() {
    clearIdleTimer();
    if (!conn || conn.closingIntentionally) return;
    const active = conn;
    idleTimer = setTimeout(() => {
      if (conn !== active || active.closingIntentionally) return;
      if (isConnectionBusy(active)) {
        touchIdle();
        return;
      }
      closeConnection(active, { idle: true });
    }, getIdleMs());
    idleTimer.unref?.();
  }

  function isConnectionBusy(c) {
    if (c.rpc.pending.size > 0 || c.replayCollectors.size > 0) return true;
    for (const session of c.liveSessions.values()) {
      if (
        session.turnInFlight
        || session.state === "running"
        || session.state === "starting"
        || session.state === "requires_action"
        || session.pending.size > 0
      ) {
        return true;
      }
    }
    return false;
  }

  async function closeConnection(target, { idle = false } = {}) {
    if (!target || target.closingIntentionally) return target?.closePromise;
    target.closingIntentionally = true;
    if (conn === target) {
      conn = null;
      connPromise = null;
      clearIdleTimer();
    }
    if (idle) {
      for (const session of [...target.liveSessions.values()]) {
        session.detachFromProcess();
      }
    }
    target.liveSessions.clear();
    target.closePromise = target.rpc.close();
    return target.closePromise;
  }

  function applyAgentCapabilities(agentCaps = {}) {
    const promptCaps = agentCaps.promptCapabilities || agentCaps.prompt_capabilities || {};
    const sessCaps = agentCaps.sessionCapabilities || agentCaps.session_capabilities || {};
    capabilities.images = Boolean(promptCaps.image);
    capabilities.files = Boolean(promptCaps.embeddedContext ?? promptCaps.embedded_context);
    capabilities.resume = Boolean(sessCaps.resume || agentCaps.loadSession || agentCaps.load_session);
  }

  function applyParsedConfigToCapabilities(parsed) {
    capabilities.models = parsed.models.length > 0;
    capabilities.effort = parsed.efforts.length > 0;
    capabilities.permissionModes = parsed.permissionModes;
    capabilities.planMode = Boolean(parsed.permissionModes?.some((m) => m.id === "plan"));
  }

  function getOrCreateNativeRecord(c, nativeId) {
    let rec = c.nativeSessions.get(nativeId);
    if (!rec) {
      rec = {
        sessionId: nativeId,
        open: false,
        cwd: null,
        configOptions: null,
        models: null,
        modes: null,
        parsed: null,
        commands: null,
        commandsWaiters: [],
        contextWindow: null,
        turnUsage: null,
      };
      c.nativeSessions.set(nativeId, rec);
    }
    return rec;
  }

  function updateNativeSessionSetup(c, nativeId, res, cwd) {
    const rec = getOrCreateNativeRecord(c, nativeId);
    rec.open = true;
    if (cwd) {
      rec.cwd = cwd;
      sessionCwds.set(nativeId, cwd);
    }
    if (res?.configOptions) rec.configOptions = res.configOptions;
    if (res?.models) rec.models = res.models;
    if (res?.modes) rec.modes = res.modes;
    rec.parsed = parseConfigState({
      configOptions: rec.configOptions,
      models: rec.models,
      modes: rec.modes,
    });
    applyParsedConfigToCapabilities(rec.parsed);
    const nextCatalog = {
      parsed: rec.parsed,
      commands: rec.commands || c.catalogState?.commands || cachedCatalogState?.commands || [],
    };
    c.catalogState = nextCatalog;
    cachedCatalogState = nextCatalog;
    return rec;
  }

  function waitForCommands(rec, ms = COMMANDS_WAIT_MS) {
    if (Array.isArray(rec.commands)) return Promise.resolve(rec.commands);
    return new Promise((resolveWait) => {
      let timer;
      const done = () => {
        clearTimeout(timer);
        resolveWait(rec.commands || []);
      };
      rec.commandsWaiters.push(done);
      timer = setTimeout(() => {
        const idx = rec.commandsWaiters.indexOf(done);
        if (idx >= 0) rec.commandsWaiters.splice(idx, 1);
        resolveWait(rec.commands || []);
      }, ms);
      timer.unref?.();
    });
  }

  function computeProcessEnv() {
    if (agent?.executable) return { ...(agent.env || process.env) };
    return agentEnv(config || {}, agent || {});
  }

  function resolveExecutable(env) {
    if (agent?.executable?.path) return agent.executable.path;
    const wanted = agent?.command || "agy";
    const resolved = resolveCommand(wanted, env, { shims: true });
    if (resolved.problem) throw new Error(resolved.problem);
    return resolved.path || wanted;
  }

  async function ensureProcess() {
    if (conn && conn.rpc.alive && !conn.closingIntentionally) {
      touchIdle();
      return conn;
    }
    if (connPromise) return connPromise;

    const startPromise = (async () => {
      const env = computeProcessEnv();
      const bin = resolveExecutable(env);
      const args = Array.isArray(agent?.args) ? [...agent.args] : [];
      const cwd = config?.defaultCwd || process.cwd();

      const child = spawnAcpChild(bin, args, { cwd, env });
      const active = {
        rpc: null,
        agentCapabilities: {},
        agentInfo: null,
        nativeSessions: new Map(),
        liveSessions: new Map(),
        replayCollectors: new Map(),
        catalogState: null,
        probePromise: null,
        closingIntentionally: false,
        closePromise: null,
      };

      const rpc = createRpc({
        child,
        jsonrpc: true,
        onNotification: (method, params) => handleNotification(active, method, params),
        onRequest: {
          "session/request_permission": (params) => handlePermissionRpc(active, params),
          "elicitation/create": (params) => handleElicitationRpc(active, params),
        },
      });
      active.rpc = rpc;

      rpc.on("stderr", (line) => {
        for (const session of active.liveSessions.values()) session.pushStderr(line);
      });

      rpc.on("exit", (exitInfo) => {
        if (conn === active) {
          conn = null;
          connPromise = null;
          clearIdleTimer();
        }
        for (const rec of active.nativeSessions.values()) {
          rec.open = false;
          for (const waiter of rec.commandsWaiters.splice(0)) waiter();
        }
        if (active.closingIntentionally) return;
        const detail = exitInfo?.error
          ? exitInfo.error.message
          : exitInfo?.signal
            ? `signal ${exitInfo.signal}`
            : `code ${exitInfo?.code ?? "unknown"}`;
        const err = new Error(`${agent?.label || agent?.id || "ACP agent"} exited unexpectedly (${detail})`);
        for (const session of [...active.liveSessions.values()]) {
          for (const line of rpc.stderr.slice(-20)) {
            if (!session.stderr.includes(line)) session.pushStderr(line);
          }
          session.onProcessDied(err);
        }
        active.liveSessions.clear();
      });

      try {
        const initRes = await rpc.request("initialize", {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
            elicitation: { form: {} },
          },
          clientInfo: {
            name: "any-agent-gui",
            title: APP_NAME,
            version: PKG_VERSION,
          },
        });
        active.agentCapabilities = initRes?.agentCapabilities || {};
        active.agentInfo = initRes?.agentInfo || null;
        applyAgentCapabilities(active.agentCapabilities);
        conn = active;
        touchIdle();
        return active;
      } catch (error) {
        active.closingIntentionally = true;
        await rpc.close().catch(() => {});
        throw error;
      } finally {
        if (connPromise === startPromise) connPromise = null;
      }
    })();

    connPromise = startPromise;
    return startPromise;
  }

  function handleNotification(c, method, params) {
    if (conn === c) touchIdle();
    if (method !== "session/update" || !params?.sessionId || !params?.update) return;

    const nativeId = String(params.sessionId);
    const update = params.update;
    const rec = getOrCreateNativeRecord(c, nativeId);

    switch (update.sessionUpdate) {
      case "available_commands_update": {
        rec.commands = normalizeCommands(update.availableCommands);
        if (c.catalogState) c.catalogState.commands = rec.commands;
        if (cachedCatalogState) cachedCatalogState.commands = rec.commands;
        for (const waiter of rec.commandsWaiters.splice(0)) waiter();
        break;
      }
      case "config_option_update": {
        if (Array.isArray(update.configOptions)) {
          rec.configOptions = update.configOptions;
          rec.parsed = parseConfigState({
            configOptions: rec.configOptions,
            models: rec.models,
            modes: rec.modes,
          });
          applyParsedConfigToCapabilities(rec.parsed);
          const nextCatalog = {
            parsed: rec.parsed,
            commands: rec.commands || c.catalogState?.commands || cachedCatalogState?.commands || [],
          };
          c.catalogState = nextCatalog;
          cachedCatalogState = nextCatalog;
        }
        break;
      }
      case "current_mode_update": {
        if (update.currentModeId) {
          rec.modes = { ...(rec.modes || {}), currentModeId: String(update.currentModeId) };
          if (rec.parsed) rec.parsed.currentMode = String(update.currentModeId);
        }
        break;
      }
      case "usage_update": {
        if (typeof update.used === "number" || typeof update.size === "number") {
          rec.contextWindow = {
            used: Number(update.used) || 0,
            size: Number(update.size) || 0,
          };
        }
        const turnUsage = update._meta?.antigravity?.turnUsage || update.turnUsage;
        if (turnUsage && typeof turnUsage === "object") {
          rec.turnUsage = turnUsage;
        }
        break;
      }
      case "session_info_update": {
        if (typeof update.title === "string" && update.title.trim()) {
          sessionTitles.set(nativeId, update.title.trim());
        }
        break;
      }
      default:
        break;
    }

    const collector = c.replayCollectors.get(nativeId);
    if (collector) {
      collector(update);
      return;
    }

    const live = c.liveSessions.get(nativeId);
    if (live) live.handleSessionUpdate(update, rec);
  }

  async function handlePermissionRpc(c, params) {
    if (conn === c) touchIdle();
    const nativeId = String(params?.sessionId || "");
    const live = c.liveSessions.get(nativeId);
    if (!live || !live.alive) {
      return { outcome: { outcome: "cancelled" } };
    }
    return live.handlePermissionRequest(params);
  }

  async function handleElicitationRpc(c, params) {
    if (conn === c) touchIdle();
    const nativeId = String(params?.sessionId || "");
    const live = c.liveSessions.get(nativeId);
    if (!live || !live.alive) {
      return { action: "cancel" };
    }
    return live.handleElicitationRequest(params);
  }

  function supportsSessionList(c) {
    const sessCaps = c.agentCapabilities?.sessionCapabilities || c.agentCapabilities?.session_capabilities || {};
    return Boolean(sessCaps.list);
  }

  function supportsSessionLoad(c) {
    const sessCaps = c.agentCapabilities?.sessionCapabilities || c.agentCapabilities?.session_capabilities || {};
    return Boolean(c.agentCapabilities?.loadSession || c.agentCapabilities?.load_session || sessCaps.load);
  }

  function supportsSessionResume(c) {
    const sessCaps = c.agentCapabilities?.sessionCapabilities || c.agentCapabilities?.session_capabilities || {};
    return Boolean(sessCaps.resume);
  }

  async function fetchRawSessionList(c, cwd) {
    if (!supportsSessionList(c)) return [];
    const sessions = [];
    let cursor;
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const reqParams = {
        ...(cwd ? { cwd } : {}),
        ...(cursor ? { cursor } : {}),
      };
      const res = await c.rpc.request("session/list", reqParams);
      touchIdle();
      const batch = Array.isArray(res?.sessions) ? res.sessions : [];
      for (const item of batch) {
        if (item?.sessionId) {
          if (item.cwd) sessionCwds.set(item.sessionId, item.cwd);
          sessions.push(item);
        }
      }
      if (!res?.nextCursor || !batch.length) break;
      cursor = res.nextCursor;
    }
    return sessions;
  }

  function toSessionInfo(item) {
    const updated = parseTimestamp(item.updatedAt ?? item.lastModified);
    const created = parseTimestamp(item.createdAt) || updated;
    const title = sessionTitles.get(item.sessionId) || item.title || "";
    return {
      sessionId: String(item.sessionId),
      agentId: agent.id,
      cwd: item.cwd || "",
      summary: title,
      firstPrompt: item.firstPrompt || "",
      lastModified: updated,
      createdAt: created,
    };
  }

  class AcpSession extends AgentSession {
    constructor(manager, meta) {
      super(manager, meta, { agent, store });
      this.conn = null;
      this.turnInFlight = false;
      this.turnDone = Promise.resolve();
      this.cancellingTurn = false;
      this.processDied = false;
      this.controlsSynced = false;
      this.betweenTurnFlush = null;
      this.totalDurationMs = 0;
      this.modelUsageByModel = {};
      this.sentUserMessages = []; // [{ uuid, shownText }] for deduplicating loadHistory + live.buffer
      this.emittedAssistantBlocks = []; // [{ uuid, sig }] for deduplicating loadHistory + live.buffer
      this.cachedHistory = [];
      this.translator = createAcpTranslator({
        sessionId: this.id,
        getModel: () => this.effectiveModel(),
        stream: true,
        emit: (msg) => {
          if (msg.type === "assistant") {
            const b = msg.message?.content?.[0];
            if (b && msg.uuid) {
              const sig = b.type === "tool_use" ? `tool:${b.id}` : `${b.type}:${b.text ?? b.thinking ?? ""}`;
              this.emittedAssistantBlocks.push({ uuid: msg.uuid, sig });
            }
          }
          this.emitMessage(msg);
          if (msg.type !== "stream_event") this.cachedHistory.push(msg);
        },
      });
    }

    effectiveModel() {
      const m = this.meta.model;
      if (m && m !== "default") return m;
      const rec = this.conn?.nativeSessions.get(this.nativeId);
      return rec?.parsed?.currentModel || this.init?.model || null;
    }

    nativeRecord() {
      if (!this.conn || !this.nativeId) return null;
      return this.conn.nativeSessions.get(this.nativeId) || null;
    }

    async onStart() {
      this.processDied = false;
      this.controlsSynced = false;
      this.cancellingTurn = false;
      const c = await ensureProcess();
      this.conn = c;

      const isNewDraft = !this.nativeId;
      let rec;

      if (isNewDraft) {
        const res = await c.rpc.request("session/new", {
          cwd: this.cwd,
          mcpServers: [],
        });
        touchIdle();
        if (!res?.sessionId) throw new Error("ACP session/new returned no sessionId");
        await this.setNativeId(String(res.sessionId));
        rec = updateNativeSessionSetup(c, this.nativeId, res, this.cwd);
        c.liveSessions.set(this.nativeId, this);
        // AgentSession.start() calls applyStoredControls() only when `wasPersisted` was true before onStart();
        // for a fresh draft where the user pre-selected model/mode/effort, apply them now.
        await this.applyStoredControls();
      } else {
        rec = c.nativeSessions.get(this.nativeId);
        c.liveSessions.set(this.nativeId, this);
        if (!rec?.open) {
          if (supportsSessionResume(c)) {
            const res = await c.rpc.request("session/resume", {
              sessionId: this.nativeId,
              cwd: this.cwd,
              mcpServers: [],
            });
            touchIdle();
            rec = updateNativeSessionSetup(c, this.nativeId, res, this.cwd);
          } else if (supportsSessionLoad(c)) {
            // Fallback for ACP agents with loadSession but not sessionCapabilities.resume: absorb replay notifications.
            c.replayCollectors.set(this.nativeId, () => {});
            try {
              const res = await c.rpc.request("session/load", {
                sessionId: this.nativeId,
                cwd: this.cwd,
                mcpServers: [],
              });
              touchIdle();
              rec = updateNativeSessionSetup(c, this.nativeId, res, this.cwd);
            } finally {
              c.replayCollectors.delete(this.nativeId);
            }
          } else {
            throw new Error(`${this.agentLabel} does not support resuming sessions`);
          }
        }
      }

      const model = (this.meta.model && this.meta.model !== "default" ? this.meta.model : null)
        || rec?.parsed?.currentModel
        || null;
      const permissionMode = this.meta.permissionMode || rec?.parsed?.currentMode || "default";

      this.emitMessage(sdk.init({
        sessionId: this.id,
        model,
        permissionMode,
      }));
    }

    async applyStoredControls() {
      await super.applyStoredControls();
      this.controlsSynced = true;
    }

    buildPromptBlocks({ rawText, images, files }) {
      const blocks = [];
      for (const img of images || []) {
        blocks.push({
          type: "image",
          mimeType: img.mediaType || "image/png",
          data: String(img.data || ""),
        });
      }
      for (const file of files || []) {
        const uri = pathToFileURL(resolve(this.cwd || process.cwd(), file.name || "file")).href;
        if (file.kind === "pdf") {
          blocks.push({
            type: "resource",
            resource: {
              uri,
              mimeType: file.mediaType || "application/pdf",
              blob: String(file.data || ""),
            },
          });
        } else {
          blocks.push({
            type: "resource",
            resource: {
              uri,
              mimeType: file.mediaType || "text/plain",
              text: String(file.text ?? ""),
            },
          });
        }
      }
      if (rawText) {
        blocks.push({ type: "text", text: String(rawText) });
      }
      if (!blocks.length) {
        blocks.push({ type: "text", text: "" });
      }
      return blocks;
    }

    async onSend({ rawText, shownText, images, files, uuid }) {
      const c = this.conn || (await ensureProcess());
      this.conn = c;
      c.liveSessions.set(this.nativeId, this);
      touchIdle();

      if (this.betweenTurnFlush) {
        clearImmediate(this.betweenTurnFlush);
        this.betweenTurnFlush = null;
      }

      this.sentUserMessages.push({ uuid, shownText });
      this.cachedHistory.push(sdk.userMessage(shownText, {
        uuid,
        sessionId: this.id,
        images: (images || []).map((img) => ({ mediaType: img.mediaType, data: img.data })),
      }));

      const prompt = this.buildPromptBlocks({ rawText, images, files });
      const rec = getOrCreateNativeRecord(c, this.nativeId);
      rec.turnUsage = null;
      this.cancellingTurn = false;
      this.turnInFlight = true;
      this.translator.resetTurnState();
      const startedAt = Date.now();

      const promptPromise = c.rpc.request(
        "session/prompt",
        { sessionId: this.nativeId, prompt },
        { timeout: 0 },
      );

      this.turnDone = (async () => {
        try {
          const res = await promptPromise;
          touchIdle();
          if (this.processDied || !this.alive) return;

          const stopReason = String(res?.stopReason || "end_turn");
          const durationMs = Math.max(0, Date.now() - startedAt);
          this.totalDurationMs += durationMs;
          this.translator.finish({ stopReason });

          const rawUsage = res?.usage || rec.turnUsage || {};
          const usage = mapUsage(rawUsage);
          const model = this.effectiveModel();
          let modelUsage;
          if (model && (usage.input_tokens || usage.output_tokens || usage.cache_read_input_tokens || usage.cache_creation_input_tokens)) {
            const prev = this.modelUsageByModel[model] || {
              inputTokens: 0,
              outputTokens: 0,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 0,
              costUSD: null,
            };
            prev.inputTokens += usage.input_tokens;
            prev.outputTokens += usage.output_tokens;
            prev.cacheReadInputTokens += usage.cache_read_input_tokens;
            prev.cacheCreationInputTokens += usage.cache_creation_input_tokens;
            this.modelUsageByModel[model] = prev;
            modelUsage = {
              [model]: {
                inputTokens: usage.input_tokens,
                outputTokens: usage.output_tokens,
                cacheReadInputTokens: usage.cache_read_input_tokens,
                cacheCreationInputTokens: usage.cache_creation_input_tokens,
                costUSD: null,
              },
            };
          }

          this.emitMessage(sdk.result({
            sessionId: this.id,
            isError: false,
            durationMs,
            numTurns: 1,
            usage,
            totalCostUsd: null,
            stopReason,
            ...(modelUsage ? { modelUsage } : {}),
          }));
        } catch (error) {
          if (this.processDied || !this.alive || c.closingIntentionally) return;
          const durationMs = Math.max(0, Date.now() - startedAt);
          this.translator.finish({ stopReason: "error" });
          this.emitMessage(sdk.result({
            sessionId: this.id,
            isError: true,
            subtype: "error_during_execution",
            durationMs,
            numTurns: 1,
            result: error.message || String(error),
          }));
        } finally {
          this.turnInFlight = false;
          this.cancellingTurn = false;
          touchIdle();
        }
      })();
    }

    handleSessionUpdate(update, rec) {
      if (!this.alive) return;
      if (update.sessionUpdate === "session_info_update" && typeof update.title === "string" && update.title.trim()) {
        const storedTitle = this.store?.sessionMeta?.(this.id)?.title;
        if (!storedTitle) {
          this.meta.title = update.title.trim();
          this.manager?.emit("session.state", this.summary());
          this.manager?.emit("sessions.changed");
        }
        return;
      }
      if (update.sessionUpdate === "current_mode_update" && update.currentModeId && this.controlsSynced) {
        const nextMode = String(update.currentModeId);
        this.meta.permissionMode = nextMode;
        if (this.init) this.init.permissionMode = nextMode;
        this.manager?.emit("session.state", this.summary());
        return;
      }
      if (update.sessionUpdate === "config_option_update" && rec?.parsed && this.controlsSynced) {
        if (rec.parsed.currentMode && rec.parsed.currentMode !== this.meta.permissionMode) {
          this.meta.permissionMode = rec.parsed.currentMode;
          if (this.init) this.init.permissionMode = rec.parsed.currentMode;
          this.manager?.emit("session.state", this.summary());
        }
        return;
      }

      this.translator.handleUpdate(update, { cancelling: this.cancellingTurn });

      // Updates can arrive between prompts (background wake-ups): close any opened reply block cleanly on the next tick.
      if (!this.turnInFlight && this.translator.hasOpenReply() && !this.betweenTurnFlush) {
        this.betweenTurnFlush = setImmediate(() => {
          this.betweenTurnFlush = null;
          if (!this.turnInFlight && this.alive) {
            this.translator.finish({ stopReason: "end_turn" });
          }
        });
      }
    }

    async handlePermissionRequest(params) {
      if (this.cancellingTurn || !this.alive) {
        return { outcome: { outcome: "cancelled" } };
      }

      const toolCall = params?.toolCall || {};
      const options = Array.isArray(params?.options) ? params.options : [];
      const upserted = this.translator.upsertTool(toolCall, { emitMessages: true, cancelling: false });
      const mapped = upserted?.mapped || mapAcpTool(toolCall);
      const toolCallId = toolCall.toolCallId || undefined;

      const allowOnce = pickPermissionOption(options, "allow_once");
      const allowAlways = pickPermissionOption(options, "allow_always");
      const rejectOnce = pickPermissionOption(options, "reject_once");
      const rejectAlways = pickPermissionOption(options, "reject_always");

      const wasBetweenPrompts = !this.turnInFlight && this.state === "idle";
      if (wasBetweenPrompts) this.state = "requires_action";

      let decision;
      try {
        decision = await this.requestPermission(mapped.name, mapped.input, {
          ...(toolCallId ? { toolUseID: toolCallId } : {}),
          ...(toolCall.title ? { description: String(toolCall.title) } : {}),
          options,
        });
      } finally {
        if (!this.turnInFlight && !this.pending.size && this.alive && this.state !== "idle") {
          this.setState("idle");
        }
      }

      if (decision?.cancelled || this.cancellingTurn || !this.alive) {
        return { outcome: { outcome: "cancelled" } };
      }

      if (decision?.behavior === "allow") {
        const wantsAlways = Array.isArray(decision.updatedPermissions) && decision.updatedPermissions.length > 0;
        const chosen = (wantsAlways && allowAlways) || allowOnce;
        if (!chosen) return { outcome: { outcome: "cancelled" } };
        return { outcome: { outcome: "selected", optionId: String(chosen.optionId) } };
      }

      if (toolCallId) {
        this.translator.noteToolDenied(toolCallId, decision?.message || "");
      }
      const wantsAlwaysReject = Array.isArray(decision?.updatedPermissions) && decision.updatedPermissions.length > 0;
      const chosenReject = (wantsAlwaysReject && rejectAlways) || rejectOnce;
      if (!chosenReject) return { outcome: { outcome: "cancelled" } };
      return { outcome: { outcome: "selected", optionId: String(chosenReject.optionId) } };
    }

    async handleElicitationRequest(params) {
      if (this.cancellingTurn || !this.alive) {
        return { action: "cancel" };
      }
      const wasBetweenPrompts = !this.turnInFlight && this.state === "idle";
      if (wasBetweenPrompts) this.state = "requires_action";

      let answer;
      try {
        answer = await this.requestElicitation({
          mode: params?.mode || "form",
          title: this.agentLabel,
          serverName: this.agentLabel,
          message: String(params?.message || ""),
          ...(params?.requestedSchema ? { requestedSchema: params.requestedSchema } : {}),
          ...(params?.url ? { url: String(params.url) } : {}),
          ...(params?.toolCallId ? { toolUseID: String(params.toolCallId) } : {}),
        });
      } finally {
        if (!this.turnInFlight && !this.pending.size && this.alive && this.state !== "idle") {
          this.setState("idle");
        }
      }

      if (answer?.cancelled || answer?.action === "cancel" || this.cancellingTurn || !this.alive) {
        return { action: "cancel" };
      }
      if (answer?.action === "accept") {
        return {
          action: "accept",
          ...(answer.content !== undefined ? { content: answer.content } : {}),
        };
      }
      return { action: "decline" };
    }

    async onInterrupt() {
      const c = this.conn;
      if (!c || !c.rpc.alive || !this.nativeId) return null;
      this.cancellingTurn = true;
      try {
        c.rpc.notify("session/cancel", { sessionId: this.nativeId });
      } catch {
        return null;
      }
      if (this.turnInFlight) {
        let timer;
        await Promise.race([
          this.turnDone,
          new Promise((r) => {
            timer = setTimeout(r, CANCEL_WAIT_MS);
            timer.unref?.();
          }),
        ]).finally(() => clearTimeout(timer));
      }
      return { stopReason: "cancelled" };
    }

    async onControl(op, args = {}) {
      const c = this.conn;
      if (!c || !c.rpc.alive || !this.nativeId) throw new Error("session is not running");
      touchIdle();
      const rec = getOrCreateNativeRecord(c, this.nativeId);

      switch (op) {
        case "setModel": {
          const wanted = args.model;
          if (!wanted || wanted === "default") return { ok: true };
          if (rec.parsed?.modelConfigId) {
            const res = await c.rpc.request("session/set_config_option", {
              sessionId: this.nativeId,
              configId: rec.parsed.modelConfigId,
              value: String(wanted),
            });
            updateNativeSessionSetup(c, this.nativeId, res, this.cwd);
          } else {
            await c.rpc.request("session/set_model", {
              sessionId: this.nativeId,
              modelId: String(wanted),
            });
          }
          touchIdle();
          return { ok: true };
        }
        case "setEffort": {
          const wanted = args.effort;
          if (!wanted) return { ok: true };
          const configId = rec.parsed?.effortConfigId || "thought_level";
          const res = await c.rpc.request("session/set_config_option", {
            sessionId: this.nativeId,
            configId,
            value: String(wanted),
          });
          updateNativeSessionSetup(c, this.nativeId, res, this.cwd);
          touchIdle();
          return { ok: true };
        }
        case "setPermissionMode": {
          const wanted = args.mode;
          if (!wanted) return { ok: true };
          if (rec.parsed?.modeConfigId) {
            const res = await c.rpc.request("session/set_config_option", {
              sessionId: this.nativeId,
              configId: rec.parsed.modeConfigId,
              value: String(wanted),
            });
            updateNativeSessionSetup(c, this.nativeId, res, this.cwd);
          } else {
            await c.rpc.request("session/set_mode", {
              sessionId: this.nativeId,
              modeId: String(wanted),
            });
            rec.modes = { ...(rec.modes || {}), currentModeId: String(wanted) };
            if (rec.parsed) rec.parsed.currentMode = String(wanted);
          }
          touchIdle();
          return { ok: true };
        }
        case "models":
          return rec.parsed?.models || cachedCatalogState?.parsed?.models || [];
        case "commands":
          return rec.commands || cachedCatalogState?.commands || [];
        case "context": {
          const used = rec.contextWindow?.used ?? 0;
          const size = rec.contextWindow?.size ?? 0;
          const percentage = size > 0 ? (used / size) * 100 : 0;
          const apiUsage = this.lastResult?.usage || (rec.turnUsage ? mapUsage(rec.turnUsage) : null);
          return {
            totalTokens: used,
            maxTokens: size,
            percentage,
            model: this.effectiveModel(),
            categories: [
              { id: "messages", name: "Messages", kind: "used", tokens: used },
              { id: "free_space", name: "Free space", kind: "free", tokens: Math.max(0, size - used) },
            ],
            gridRows: [],
            isAutoCompactEnabled: false,
            ...(apiUsage ? { apiUsage } : {}),
          };
        }
        case "usage":
          return {
            session: {
              total_api_duration_ms: this.totalDurationMs,
              total_lines_added: 0,
              total_lines_removed: 0,
              model_usage: this.modelUsageByModel,
            },
            rate_limits_available: false,
          };
        default:
          return super.onControl(op, args);
      }
    }

    onProcessDied(error) {
      this.processDied = true;
      this.turnInFlight = false;
      this.cancellingTurn = false;
      if (this.betweenTurnFlush) {
        clearImmediate(this.betweenTurnFlush);
        this.betweenTurnFlush = null;
      }
      this.conn = null;
      this.handleProcessExit(error);
    }

    detachFromProcess() {
      if (this.betweenTurnFlush) {
        clearImmediate(this.betweenTurnFlush);
        this.betweenTurnFlush = null;
      }
      this.conn = null;
      this.close();
    }

    async onClose() {
      if (this.betweenTurnFlush) {
        clearImmediate(this.betweenTurnFlush);
        this.betweenTurnFlush = null;
      }
      const c = this.conn;
      this.conn = null;
      if (!c || !this.nativeId) return;
      if (c.liveSessions.get(this.nativeId) === this) {
        c.liveSessions.delete(this.nativeId);
      }
      const rec = c.nativeSessions.get(this.nativeId);
      if (rec?.open && c.rpc.alive && !c.closingIntentionally && !this.processDied) {
        rec.open = false;
        const sessCaps = c.agentCapabilities?.sessionCapabilities || c.agentCapabilities?.session_capabilities || {};
        if (sessCaps.close) {
          await c.rpc.request("session/close", { sessionId: this.nativeId }).catch(() => {});
        }
      }
      if (conn === c) touchIdle();
    }
  }

  return {
    capabilities,

    createSession(manager, meta) {
      return new AcpSession(manager, meta);
    },

    async listSessions({ cwd, limit = 300 } = {}) {
      const c = await ensureProcess();
      const raw = await fetchRawSessionList(c, cwd);
      const filtered = cwd ? raw.filter((item) => sameCwd(item.cwd, cwd)) : raw;
      const mapped = filtered.map(toSessionInfo);
      mapped.sort((a, b) => (b.lastModified || 0) - (a.lastModified || 0));
      return Number.isFinite(limit) && limit > 0 ? mapped.slice(0, limit) : mapped;
    },

    async info(nativeId, { cwd } = {}) {
      if (!nativeId) return null;
      // Unpersisted GUI draft whose id has not been assigned by session/new yet.
      const guiSession = deps.manager?.get?.(nativeId);
      if (guiSession && !guiSession.nativeId) return null;

      const c = await ensureProcess();
      const raw = await fetchRawSessionList(c, cwd);
      const found = raw.find((item) => String(item.sessionId) === String(nativeId));
      return found ? toSessionInfo(found) : null;
    },

    async history(nativeId, { cwd } = {}) {
      if (!nativeId) return [];
      // If `nativeId` is a GUI draft id that has never been started, it has no ACP session yet.
      const byGuiId = deps.manager?.get?.(nativeId);
      if (byGuiId && !byGuiId.nativeId) return [];

      const c = await ensureProcess();
      if (!supportsSessionLoad(c)) return [];

      const live = c.liveSessions.get(String(nativeId));
      // Do not call `session/load` while a prompt is actively running on this session (ACP cancels mid-turn loads).
      if (live && (live.turnInFlight || live.state === "running" || live.state === "requires_action")) {
        return [...live.cachedHistory];
      }

      let effectiveCwd = cwd || live?.cwd || sessionCwds.get(String(nativeId));
      if (!effectiveCwd && supportsSessionList(c)) {
        const raw = await fetchRawSessionList(c);
        effectiveCwd = raw.find((item) => String(item.sessionId) === String(nativeId))?.cwd;
      }
      effectiveCwd ||= config?.defaultCwd || process.cwd();

      const guiId = deps.agents?.findGuiSessionId?.(agent.id, String(nativeId)) || live?.id || null;
      const storedMeta = guiId ? store?.sessionMeta?.(guiId) || {} : {};
      const modelHint = live?.meta?.model || storedMeta.model || null;

      const sentQueue = live ? [...live.sentUserMessages] : [];
      const assistantQueue = live ? [...live.emittedAssistantBlocks] : [];
      const messages = [];
      const translator = createAcpTranslator({
        sessionId: guiId || String(nativeId),
        getModel: () => (modelHint && modelHint !== "default" ? modelHint : cachedCatalogState?.parsed?.currentModel || null),
        stream: false,
        emit: (msg) => {
          if (msg.type === "assistant" && assistantQueue.length) {
            const b = msg.message?.content?.[0];
            if (b) {
              const sig = b.type === "tool_use" ? `tool:${b.id}` : `${b.type}:${b.text ?? b.thinking ?? ""}`;
              const idx = assistantQueue.findIndex((entry) => entry.sig === sig);
              if (idx >= 0) msg = { ...msg, uuid: assistantQueue.splice(idx, 1)[0].uuid };
            }
          }
          messages.push(msg);
        },
        nextUserUuid: (shownText) => {
          const idx = sentQueue.findIndex((entry) => entry.shownText === shownText);
          if (idx >= 0) return sentQueue.splice(idx, 1)[0].uuid;
          return randomUUID();
        },
      });

      c.replayCollectors.set(String(nativeId), (update) => translator.handleUpdate(update));
      let res;
      try {
        res = await c.rpc.request("session/load", {
          sessionId: String(nativeId),
          cwd: effectiveCwd,
          mcpServers: [],
        });
        touchIdle();
      } catch {
        return [];
      } finally {
        c.replayCollectors.delete(String(nativeId));
      }

      const rec = updateNativeSessionSetup(c, String(nativeId), res, effectiveCwd);
      translator.finish({ stopReason: "end_turn" });

      // `session/load` leaves the session open in the ACP process and resets model/effort/mode to defaults;
      // re-apply stored controls immediately if a live session or stored sessionMeta owns overrides.
      if (live && live.alive) {
        live.conn = c;
        await live.applyStoredControls().catch(() => {});
      } else {
        const wantModel = storedMeta.model && storedMeta.model !== "default" ? storedMeta.model : null;
        const wantMode = storedMeta.permissionMode && storedMeta.permissionMode !== "default" ? storedMeta.permissionMode : null;
        const wantEffort = storedMeta.effort || null;
        if (wantModel && rec.parsed?.modelConfigId) {
          const r = await c.rpc.request("session/set_config_option", {
            sessionId: String(nativeId),
            configId: rec.parsed.modelConfigId,
            value: String(wantModel),
          }).catch(() => null);
          if (r) updateNativeSessionSetup(c, String(nativeId), r, effectiveCwd);
        }
        if (wantMode) {
          if (rec.parsed?.modeConfigId) {
            const r = await c.rpc.request("session/set_config_option", {
              sessionId: String(nativeId),
              configId: rec.parsed.modeConfigId,
              value: String(wantMode),
            }).catch(() => null);
            if (r) updateNativeSessionSetup(c, String(nativeId), r, effectiveCwd);
          } else {
            await c.rpc.request("session/set_mode", {
              sessionId: String(nativeId),
              modeId: String(wantMode),
            }).catch(() => {});
          }
        }
        if (wantEffort && rec.parsed?.effortConfigId) {
          const r = await c.rpc.request("session/set_config_option", {
            sessionId: String(nativeId),
            configId: rec.parsed.effortConfigId,
            value: String(wantEffort),
          }).catch(() => null);
          if (r) updateNativeSessionSetup(c, String(nativeId), r, effectiveCwd);
        }
        touchIdle();
      }

      return messages;
    },

    async catalog({ cwd, force = false } = {}) {
      const c = await ensureProcess();
      const folder = cwd || config?.defaultCwd || process.cwd();
      const formatCatalog = (parsed, commands) => ({
        models: parsed.models,
        efforts: parsed.efforts,
        permissionModes: parsed.permissionModes,
        permissionMode: parsed.currentMode,
        defaultModel: parsed.currentModel,
        defaultEffort: parsed.currentEffort,
        commands: commands || [],
        agents: [],
        mcp: [],
        account: null,
        capabilities,
      });

      // Reuse a session already open in this ACP process when one exists (preferring matching cwd).
      const rec = [...c.nativeSessions.values()].find((r) => r.open && r.parsed && sameCwd(r.cwd, folder))
        || [...c.nativeSessions.values()].find((r) => r.open && r.parsed)
        || null;

      if (rec) {
        const commands = await waitForCommands(rec);
        touchIdle();
        return formatCatalog(rec.parsed, commands);
      }

      if (!force && c.catalogState?.parsed) {
        touchIdle();
        return formatCatalog(c.catalogState.parsed, c.catalogState.commands);
      }

      if (c.probePromise) return c.probePromise;

      // Otherwise open an ephemeral `session/new` probe at most once for this process (unless forced) and close it.
      // Because it never receives a `session/prompt`, ACP agents keep it hidden from `session/list`.
      const probe = (async () => {
        const res = await c.rpc.request("session/new", {
          cwd: folder,
          mcpServers: [],
        });
        touchIdle();
        const probeId = String(res?.sessionId || "");
        const probeRec = updateNativeSessionSetup(c, probeId, res, folder);
        probeRec.open = false;
        const commands = await waitForCommands(probeRec);
        c.catalogState = { parsed: probeRec.parsed, commands };
        cachedCatalogState = c.catalogState;
        c.nativeSessions.delete(probeId);
        sessionCwds.delete(probeId);
        const sessCaps = c.agentCapabilities?.sessionCapabilities || c.agentCapabilities?.session_capabilities || {};
        if (probeId && sessCaps.close) {
          await c.rpc.request("session/close", { sessionId: probeId }).catch(() => {});
        }
        touchIdle();
        return formatCatalog(probeRec.parsed, commands);
      })();
      c.probePromise = probe;
      try {
        return await probe;
      } finally {
        if (c.probePromise === probe) c.probePromise = null;
      }
    },

    async test() {
      try {
        const c = await ensureProcess();
        const version = [c.agentInfo?.name, c.agentInfo?.version].filter(Boolean).join(" ") || undefined;
        return { ok: true, ...(version ? { version } : {}) };
      } catch (error) {
        return { ok: false, error: error.message || String(error) };
      }
    },

    async shutdown() {
      clearIdleTimer();
      const active = conn;
      conn = null;
      connPromise = null;
      if (active) {
        await closeConnection(active, { idle: false });
      }
    },
  };
}
