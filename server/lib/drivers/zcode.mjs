// ZCode driver (`zcode app-server --stdio`): speaks the ZCode Protocol (JSON-RPC-shaped NDJSON
// without `"jsonrpc"`, strict schemas, V4 commands and topic subscriptions) with one child process
// per agent and project folder. See "ZCode" in docs/DRIVERS.md.
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import zlib from "node:zlib";
import { agentEnv, resolveCommand } from "../config.mjs";
import { AgentSession } from "./agent-session.mjs";
import { createRpc } from "./rpc.mjs";
import * as sdk from "./sdk-shape.mjs";

export const ZCODE_PERMISSION_MODES = Object.freeze([
  { id: "build", label: "Ask before changes", description: "Ask before editing files or running commands" },
  { id: "edit", label: "Accept edits", description: "Allow file edits, ask before commands" },
  { id: "plan", label: "Plan mode", description: "Read and plan only, no edits or commands" },
  { id: "guarded", label: "Autonomous mode", description: "Allow safe actions, ask before risky commands" },
  { id: "yolo", label: "Full access", description: "Run without asking for approval" },
]);

const VALID_MODES = new Set(ZCODE_PERMISSION_MODES.map((m) => m.id));
const MODE_ALIASES = Object.freeze({
  default: "build",
  acceptEdits: "edit",
  bypassPermissions: "yolo",
});

export function buildZcodeCapabilities(agent) {
  return Object.freeze({
    images: true,
    files: true,
    interrupt: true,
    steer: true,
    resume: true,
    fork: true,
    rename: true,
    delete: true,
    rewind: false,
    models: true,
    effort: true,
    permissionModes: ZCODE_PERMISSION_MODES,
    approvals: agent?.options?.approvals === "auto" ? "auto" : "ask",
    alwaysAllow: "native",
    denyWithReason: true,
    askUser: true,
    planMode: true,
    subagents: true,
    todos: true,
    usage: true,
    contextUsage: true,
    rateLimits: false,
    cost: false,
    commands: true,
    mcpStatus: true,
    skills: true,
    claudeOnly: false,
  });
}

export const ZCODE_CAPABILITIES = buildZcodeCapabilities(null);

const RUNTIME_PREFERENCES = Object.freeze({
  nativeSearchEnhancementsEnabled: true,
  toolSearchMode: "off",
  totalTokensReminderEnabled: false,
  agentAlwaysBackgroundEnabled: false,
  memoryEnabled: false,
  askUserQuestionAutoResolutionEnabled: false,
  modelContextBudgetStrategy: "preflight-v1",
});

const HIDDEN_SESSION_KINDS = new Set([
  "subagent_child",
  "workflow_child",
  "nested_workflow_child",
]);

const TERMINAL_TURN_STATES = new Set([
  "completedSuccess",
  "completedInterrupted",
  "failed",
]);

const ATTACHMENT_CHUNK_BYTES = 512 * 1024;
const ROWS_RANGE_LIMIT = 200;
const MAX_FRAME_ASSEMBLY_BYTES = 16 * 1024 * 1024;
const MAX_FRAME_FRAGMENTS = 1024;
const FRAGMENT_TTL_MS = 30_000;
const PROBE_TIMEOUT_MS = 120_000;

// ---- small utilities -------------------------------------------------------------

function uuidv7() {
  const bytes = randomBytes(16);
  const ts = BigInt(Date.now());
  for (let i = 0; i < 6; i += 1) {
    bytes[i] = Number((ts >> BigInt(8 * (5 - i))) & 0xffn);
  }
  bytes[6] = 0x70 | (bytes[6] & 0x0f);
  bytes[8] = 0x80 | (bytes[8] & 0x3f);
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

let crcTable = null;
function computeCrc32(buf) {
  if (typeof zlib.crc32 === "function") return zlib.crc32(buf) >>> 0;
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i += 1) {
      let c = i;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = crcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function crc32Hex(buf) {
  return computeCrc32(buf).toString(16).padStart(8, "0");
}

function folderKey(folder) {
  const resolved = resolve(folder);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function sameFolder(a, b) {
  if (!a || !b) return false;
  return folderKey(a) === folderKey(b);
}

function normalizeMode(rawMode) {
  const str = String(rawMode || "").trim();
  if (!str) return "build";
  const mapped = MODE_ALIASES[str] || str;
  if (!VALID_MODES.has(mapped)) {
    throw new Error(`Unsupported permission mode "${rawMode}" for ZCode`);
  }
  return mapped;
}

function formatModelRef(config) {
  if (!config || typeof config !== "object") return null;
  const provider = config.provider || config.modelSelection?.providerId || "";
  const model = config.model || config.modelSelection?.modelId || "";
  if (provider && model) return `${provider}/${model}`;
  return model || provider || null;
}

function tryParseJson(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function sanitizeMime(rawMime) {
  const base = String(rawMime || "").split(";")[0].trim();
  if (/^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/.test(base)) {
    return base;
  }
  return "application/octet-stream";
}

function sanitizeFileName(rawName, fallback = "attachment") {
  const cleaned = String(rawName || fallback).replace(/[\0\r\n]+/g, " ").trim();
  return (cleaned || fallback).slice(0, 255);
}

/** Spawn an agent executable safely on POSIX and Windows (including `.cmd` / `.bat` shims). */
function spawnAgentChild(command, args, { cwd, env }) {
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(command)) {
    const quote = (s) => `"${String(s).replace(/"/g, '""')}"`;
    const cmdline = `"${[quote(command), ...args.map(quote)].join(" ")}"`;
    return spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", cmdline], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
  }
  return spawn(command, args, {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
}

// ---- tool & patch mapping --------------------------------------------------------

const BEGIN_PATCH = "*** Begin Patch";
const END_PATCH = "*** End Patch";
const ADD_FILE = "*** Add File:";
const DELETE_FILE = "*** Delete File:";
const UPDATE_FILE = "*** Update File:";
const MOVE_TO = "*** Move to:";
const END_OF_FILE = "*** End of File";

function stripHeredoc(text) {
  const trimmed = text.trim();
  const match = /^(?:cat\s+)?<<['"]?([A-Za-z0-9_]+)['"]?\s*\n([\s\S]*?)\n\1\s*$/.exec(trimmed);
  return match ? match[2] : text;
}

function isPatchSectionHeader(line) {
  return (
    line.startsWith(ADD_FILE) ||
    line.startsWith(DELETE_FILE) ||
    line.startsWith(UPDATE_FILE) ||
    line.trim() === END_PATCH
  );
}

/**
 * Parse ZCode's `ApplyPatch` structured patch (`*** Begin Patch` … `*** End Patch`)
 * into the `DRIVERS.md` `ApplyPatch` input shape `{ files, patch_text }`.
 */
export function parseApplyPatchInput(rawInput) {
  const input = rawInput && typeof rawInput === "object" ? rawInput : {};
  if (Array.isArray(input.files)) return input;
  const patchText = typeof input.patch_text === "string" ? input.patch_text : "";
  if (!patchText) return { files: [] };

  const normalized = stripHeredoc(patchText).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.trim().split("\n");
  const beginIdx = lines.findIndex((line) => line.trim() === BEGIN_PATCH);
  const endIdx = lines.findIndex((line, i) => i > beginIdx && line.trim() === END_PATCH);
  if (beginIdx === -1 || endIdx === -1) {
    return { files: [], patch_text: patchText };
  }

  const files = [];
  let idx = beginIdx + 1;
  while (idx < endIdx) {
    const line = lines[idx] ?? "";
    if (line.startsWith(ADD_FILE)) {
      const filePath = line.slice(ADD_FILE.length).trim();
      idx += 1;
      const added = [];
      while (idx < endIdx && !isPatchSectionHeader(lines[idx] ?? "")) {
        const cur = lines[idx] ?? "";
        added.push(cur.startsWith("+") ? cur.slice(1) : cur);
        idx += 1;
      }
      if (filePath) {
        files.push({
          file_path: filePath,
          kind: "add",
          content: added.length ? `${added.join("\n")}\n` : "",
        });
      }
      continue;
    }
    if (line.startsWith(DELETE_FILE)) {
      const filePath = line.slice(DELETE_FILE.length).trim();
      if (filePath) files.push({ file_path: filePath, kind: "delete" });
      idx += 1;
      continue;
    }
    if (line.startsWith(UPDATE_FILE)) {
      const filePath = line.slice(UPDATE_FILE.length).trim();
      idx += 1;
      let movePath;
      if (idx < endIdx && (lines[idx] ?? "").startsWith(MOVE_TO)) {
        movePath = (lines[idx] ?? "").slice(MOVE_TO.length).trim() || undefined;
        idx += 1;
      }
      const hunkLines = [];
      while (idx < endIdx && !isPatchSectionHeader(lines[idx] ?? "")) {
        const cur = lines[idx] ?? "";
        if (cur !== END_OF_FILE) hunkLines.push(cur);
        idx += 1;
      }
      const diff = hunkLines.join("\n").trimEnd();
      if (filePath) {
        files.push({
          file_path: filePath,
          kind: movePath ? "move" : "update",
          ...(movePath ? { move_path: movePath } : {}),
          ...(diff ? { diff } : {}),
        });
      }
      continue;
    }
    idx += 1;
  }

  return { files, patch_text: patchText };
}

export function mapZcodeTool(toolName, rawInput) {
  const name = String(toolName || "Tool");
  const input = rawInput && typeof rawInput === "object" && !Array.isArray(rawInput) ? rawInput : {};
  if (name === "TodoWrite") {
    const todos = Array.isArray(input.todos)
      ? input.todos.map((item) => {
          const content = String(item?.content ?? "");
          const rawStatus = item?.status === "inProgress" ? "in_progress" : item?.status;
          const status =
            rawStatus === "in_progress" || rawStatus === "completed" ? rawStatus : "pending";
          return {
            content,
            status,
            activeForm: String(item?.activeForm || content),
          };
        })
      : [];
    return { name: "TodoWrite", input: { ...input, todos } };
  }
  if (name === "ApplyPatch") {
    return { name: "ApplyPatch", input: parseApplyPatchInput(input) };
  }
  return { name, input };
}

function formatToolSuccessContent(row) {
  const text = String(row.output?.text ?? "");
  const display = row.display || row.output?.display;
  if (display?.kind === "node_repl_images" && Array.isArray(display.images) && display.images.length) {
    const parts = [];
    if (text) parts.push({ type: "text", text });
    for (const img of display.images) {
      if (img?.base64 && img?.mimeType) {
        parts.push({
          type: "image",
          source: { type: "base64", media_type: img.mimeType, data: img.base64 },
        });
      }
    }
    if (parts.length) return parts;
  }
  return text;
}

function mapSubagentTaskStatus(status) {
  if (status === "success") return "completed";
  if (status === "failed") return "failed";
  if (status === "cancelled") return "cancelled";
  return "running";
}

// ---- unified V4 row → SDK event projector (shared by live stream and history) ----

class ConversationProjector {
  constructor({ sessionId, model = null, live = true, emit }) {
    this.sessionId = sessionId;
    this.model = model;
    this.live = Boolean(live);
    this.emit = emit;

    this.rowsById = new Map(); // rowId -> cloned row
    this.emittedUserRows = new Set(); // rowId
    this.emittedTextLen = new Map(); // rowId -> chars emitted
    this.emittedToolUse = new Set(); // toolCallId
    this.emittedToolResult = new Set(); // toolCallId
    this.pendingCancelledTools = new Map(); // toolCallId -> { turnId, reason }
    this.deniedTools = new Map(); // toolCallId -> user deny reason
    this.subagentState = new Map(); // rowId -> { toolId, synthesized, status, summaryText }
    this.headersByTurnId = new Map(); // turnId -> turnHeader row
    this.completedTurnIds = new Set(); // turnId
    this.localCommandIds = new Set(); // V4 commandIds already echoed by AgentSession.sendUser
    this.steeredCommandIds = new Set(); // commandIds that already rotated the open reply

    this.prevCumulative = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    this.latestUsage = null;
    this.lastError = null;

    this.activeTurnId = null;
    this.segmentIndex = 0;
    this.currentReply = null;
    this.lastTextRowId = null;
  }

  setModel(model) {
    if (model) this.model = model;
  }

  setSnapshotMeta(snapshot) {
    if (!snapshot) return;
    const model = formatModelRef(snapshot.config);
    if (model) this.model = model;
    if (snapshot.usage) this.latestUsage = snapshot.usage;
    if (snapshot.control?.lastError) this.lastError = snapshot.control.lastError;
  }

  /** Mark rows already present on a cold-resumed session so live stream only emits new work. */
  seedBaseline(snapshot) {
    this.setSnapshotMeta(snapshot);
    const cum = snapshot?.usage?.cumulative;
    if (cum) {
      this.prevCumulative = {
        inputTokens: Number(cum.inputTokens) || 0,
        outputTokens: Number(cum.outputTokens) || 0,
        cacheReadTokens: Number(cum.cacheReadTokens) || 0,
        cacheWriteTokens: Number(cum.cacheWriteTokens) || 0,
      };
    }
    for (const row of snapshot?.rows?.window || []) {
      this.rowsById.set(row.rowId, structuredClone(row));
      if (row.turnId) this.activeTurnId = row.turnId;
      switch (row.kind) {
        case "turnHeader":
          this.headersByTurnId.set(row.turnId, row);
          if (TERMINAL_TURN_STATES.has(row.state)) this.completedTurnIds.add(row.turnId);
          break;
        case "userInput":
          this.emittedUserRows.add(row.rowId);
          break;
        case "assistantText":
        case "reasoning":
          this.emittedTextLen.set(row.rowId, String(row.text || "").length);
          break;
        case "toolCall":
          if (row.status !== "inputStreaming") this.emittedToolUse.add(row.toolCallId);
          if (row.status === "success" || row.status === "error" || row.status === "cancelled") {
            this.emittedToolResult.add(row.toolCallId);
          }
          break;
        case "subagent": {
          const toolId = row.parentToolCallId || row.entityId || `subagent_${row.rowId}`;
          const synthesized = !row.parentToolCallId || !this.emittedToolUse.has(row.parentToolCallId);
          if (synthesized) {
            this.emittedToolUse.add(toolId);
            if (row.status !== "running") this.emittedToolResult.add(toolId);
          }
          this.subagentState.set(row.rowId, {
            toolId,
            synthesized,
            status: row.status,
            summaryText: row.summaryText || "",
          });
          break;
        }
        default:
          break;
      }
    }
  }

  noteLocalSend(commandId) {
    if (!commandId) return;
    this.localCommandIds.add(commandId);
    // If an assistant reply is currently open (mid-turn steer), close it now so subsequent
    // assistant blocks render below the user's steered bubble.
    if (this.currentReply) {
      this.currentReply.finish();
      this.currentReply = null;
      this.segmentIndex += 1;
      this.lastTextRowId = null;
      this.steeredCommandIds.add(commandId);
    }
  }

  noteDeniedTool(toolCallId, reason) {
    if (toolCallId) this.deniedTools.set(toolCallId, String(reason || ""));
  }

  #finishCurrentReply() {
    if (!this.currentReply) return;
    this.currentReply.finish();
    this.currentReply = null;
    this.lastTextRowId = null;
  }

  #ensureReply(turnId) {
    this.#switchTurnIfNeeded(turnId);
    if (!this.currentReply) {
      const id = `reply:${this.activeTurnId || "turn"}:${this.segmentIndex}`;
      this.currentReply = sdk.createReply({
        id,
        model: this.model,
        sessionId: this.sessionId,
        stream: this.live,
        emit: this.emit,
      });
    }
    return this.currentReply;
  }

  #switchTurnIfNeeded(turnId) {
    if (!turnId || this.activeTurnId === turnId) return;
    if (this.activeTurnId !== null) {
      this.#finishCurrentReply();
      const prevHeader = this.headersByTurnId.get(this.activeTurnId);
      if (prevHeader && TERMINAL_TURN_STATES.has(prevHeader.state) && !this.completedTurnIds.has(this.activeTurnId)) {
        this.#emitTurnResult(prevHeader);
      }
    }
    this.activeTurnId = turnId;
    this.segmentIndex = 0;
    this.lastTextRowId = null;
  }

  ingestSnapshot(snapshot) {
    this.setSnapshotMeta(snapshot);
    for (const row of snapshot?.rows?.window || []) {
      this.#applyRow(row);
    }
    this.flushTerminalTurns();
  }

  applyDeltas(snapshot, deltas) {
    this.setSnapshotMeta(snapshot);
    for (const delta of deltas || []) {
      switch (delta.op) {
        case "row.appended":
        case "row.upserted":
          this.#applyRow(delta.row);
          break;
        case "row.removed":
          this.#removeRowsFrom(delta.fromRowId);
          break;
        case "row.delta":
          this.#applyRowDelta(delta);
          break;
        case "state.updated":
          this.setSnapshotMeta(snapshot);
          break;
        default:
          break;
      }
    }
    this.flushTerminalTurns();
  }

  ingestHistoryRows(rows, { usage, totalTurnsHint } = {}) {
    if (usage) this.latestUsage = usage;
    this.historySingleTurnUsage =
      totalTurnsHint === 1 && usage ? usage : null;
    for (const row of rows || []) {
      this.#applyRow(row);
    }
    this.#finishCurrentReply();
    this.flushTerminalTurns();
  }

  #removeRowsFrom(fromRowId) {
    for (const rowId of [...this.rowsById.keys()]) {
      if (rowId >= fromRowId) {
        this.rowsById.delete(rowId);
        this.emittedTextLen.delete(rowId);
        this.emittedUserRows.delete(rowId);
        this.subagentState.delete(rowId);
      }
    }
  }

  #applyRowDelta(delta) {
    const prev = this.rowsById.get(delta.rowId);
    if (!prev) return;
    const append = String(delta.append ?? "");
    if (!append) return;
    if (delta.path === "output.text") {
      prev.output = { ...(prev.output || {}), text: String(prev.output?.text || "") + append };
      return;
    }
    prev[delta.path] = String(prev[delta.path] || "") + append;
    if (delta.path === "text" && (prev.kind === "assistantText" || prev.kind === "reasoning")) {
      this.#emitTextGrowth(prev);
    } else if (delta.path === "summaryText" && prev.kind === "subagent") {
      this.#applySubagentRow(prev);
    }
  }

  #applyRow(rawRow) {
    if (!rawRow || typeof rawRow !== "object" || rawRow.kind === "unreadable") return;
    const prev = this.rowsById.get(rawRow.rowId) || null;
    const row = structuredClone(rawRow);
    this.rowsById.set(row.rowId, row);

    switch (row.kind) {
      case "turnHeader":
        this.#switchTurnIfNeeded(row.turnId);
        this.headersByTurnId.set(row.turnId, row);
        break;
      case "userInput":
        this.#applyUserInputRow(row);
        break;
      case "reasoning":
      case "assistantText":
        this.#emitTextGrowth(row);
        break;
      case "toolCall":
        this.#applyToolCallRow(row, prev);
        break;
      case "subagent":
        this.#applySubagentRow(row);
        break;
      case "timelineMarker":
        this.#applyTimelineMarkerRow(row, prev);
        break;
      default:
        break;
    }
  }

  #applyUserInputRow(row) {
    if (row.origin !== "realUser" && row.origin !== "workflowLaunch") return;
    if (this.emittedUserRows.has(row.rowId)) return;
    this.emittedUserRows.add(row.rowId);
    this.#switchTurnIfNeeded(row.turnId);

    const alreadySteered = row.sourceCommandId && this.steeredCommandIds.has(row.sourceCommandId);
    if (!alreadySteered && this.currentReply) {
      this.#finishCurrentReply();
      this.segmentIndex += 1;
    }

    if (this.live && row.sourceCommandId && this.localCommandIds.has(row.sourceCommandId)) {
      return;
    }

    const attachments = Array.isArray(row.attachments) ? row.attachments : [];
    const images = attachments
      .filter((att) => att?.data && typeof att.mime === "string" && att.mime.startsWith("image/"))
      .map((att) => ({ mediaType: att.mime, data: att.data }));
    const fileLabels = attachments
      .filter((att) => !(att?.data && typeof att.mime === "string" && att.mime.startsWith("image/")))
      .map((att) => `[${att?.fileName || "attachment"}]`);
    const text = fileLabels.length
      ? [row.text, ...fileLabels].filter(Boolean).join("\n\n")
      : String(row.text || "");

    this.emit(
      sdk.userMessage(text, {
        uuid: row.entityId || `user_${row.rowId}`,
        sessionId: this.sessionId,
        images,
        ...(row.createdAt ? { timestamp: new Date(row.createdAt).toISOString() } : {}),
      }),
    );
  }

  #emitTextGrowth(row) {
    const full = String(row.text || "");
    const prevLen = this.emittedTextLen.get(row.rowId) || 0;
    if (full.length <= prevLen) return;
    const chunk = full.slice(prevLen);
    this.emittedTextLen.set(row.rowId, full.length);

    this.#switchTurnIfNeeded(row.turnId);
    if (row.kind === "assistantText") {
      if (this.lastTextRowId !== null && this.lastTextRowId !== row.rowId && this.currentReply) {
        this.#finishCurrentReply();
        this.segmentIndex += 1;
      }
      this.lastTextRowId = row.rowId;
      if (row.model) this.model = row.model;
      this.#ensureReply(row.turnId).text(chunk);
    } else {
      this.#ensureReply(row.turnId).thinking(chunk);
    }
  }

  #applyToolCallRow(row, prev) {
    if (row.status === "inputStreaming") return;
    const toolId = row.toolCallId;
    if (!toolId) return;

    this.#switchTurnIfNeeded(row.turnId);
    if (!this.emittedToolUse.has(toolId)) {
      const rawInput = row.input !== undefined ? row.input : (tryParseJson(row.inputText) ?? {});
      const mapped = mapZcodeTool(row.toolName, rawInput);
      this.emittedToolUse.add(toolId);
      this.lastTextRowId = null;
      this.#ensureReply(row.turnId).toolUse(toolId, mapped.name, mapped.input);
    }

    if (this.emittedToolResult.has(toolId)) return;

    if (row.status === "success") {
      this.pendingCancelledTools.delete(toolId);
      this.emittedToolResult.add(toolId);
      this.#ensureReply(row.turnId).toolResult(toolId, formatToolSuccessContent(row), false);
      return;
    }

    if (row.status === "error") {
      this.pendingCancelledTools.delete(toolId);
      this.emittedToolResult.add(toolId);
      const errText =
        row.output?.text || row.error?.message || row.error?.code || "Tool execution failed";
      this.#ensureReply(row.turnId).toolResult(toolId, errText, true);
      return;
    }

    if (row.status === "cancelled") {
      const hasDeny = this.deniedTools.has(toolId);
      const wasPendingApproval = prev?.status === "pendingApproval";
      const textHint = String(row.output?.text || row.error?.message || "");
      const turnHeader = this.headersByTurnId.get(row.turnId);
      const turnFinishedNormally =
        turnHeader &&
        TERMINAL_TURN_STATES.has(turnHeader.state) &&
        turnHeader.state !== "completedInterrupted";

      if (
        hasDeny ||
        wasPendingApproval ||
        /permission|denied|doesn't want to proceed|rejected/i.test(textHint) ||
        turnFinishedNormally
      ) {
        this.pendingCancelledTools.delete(toolId);
        this.emittedToolResult.add(toolId);
        const reason = hasDeny ? this.deniedTools.get(toolId) : textHint;
        this.#ensureReply(row.turnId).toolDenied(toolId, reason);
      } else {
        // Defer decision until the turn finishes: if completedSuccess, it was denied; if
        // completedInterrupted, leaving tool_result unset marks the tool card "interrupted".
        this.pendingCancelledTools.set(toolId, { turnId: row.turnId, reason: textHint });
      }
    }
  }

  #applySubagentRow(row) {
    this.#switchTurnIfNeeded(row.turnId);
    let entry = this.subagentState.get(row.rowId);
    const parentId = row.parentToolCallId;
    const hasParentTool = Boolean(parentId && this.emittedToolUse.has(parentId));

    if (!entry) {
      const toolId = hasParentTool ? parentId : (parentId || row.entityId || `subagent_${row.rowId}`);
      const synthesized = !hasParentTool;
      entry = { toolId, synthesized, status: null, summaryText: "" };
      this.subagentState.set(row.rowId, entry);
      if (synthesized && !this.emittedToolUse.has(toolId)) {
        this.emittedToolUse.add(toolId);
        this.lastTextRowId = null;
        this.#ensureReply(row.turnId).toolUse(toolId, "Task", {
          subagent_type: row.subagentType || "subagent",
          description: row.title || row.label || row.subagentType || "Subagent",
        });
      }
    }

    const summary = String(row.summaryText || "");
    const statusChanged = entry.status !== row.status;
    const summaryChanged = entry.summaryText !== summary;
    entry.status = row.status;
    entry.summaryText = summary;

    if (statusChanged || summaryChanged) {
      const taskId = row.childSessionId || row.workId || `sub_${row.rowId}`;
      const durationMs =
        row.endedAt && row.startedAt ? Math.max(0, row.endedAt - row.startedAt) : undefined;
      this.emit({
        type: "system",
        subtype: row.status === "running" ? "task_progress" : "task_notification",
        uuid: `task_${row.rowId}_${row.status}_${summary.length}`,
        session_id: this.sessionId,
        task_id: taskId,
        tool_use_id: entry.toolId,
        task_type: row.subagentType || "subagent",
        summary,
        status: mapSubagentTaskStatus(row.status),
        ...(durationMs !== undefined ? { usage: { duration_ms: durationMs } } : {}),
      });
    }

    if (entry.synthesized && row.status !== "running" && !this.emittedToolResult.has(entry.toolId)) {
      this.emittedToolResult.add(entry.toolId);
      const isErr = row.status === "failed" || row.status === "cancelled";
      const text = summary || (row.status === "cancelled" ? "Subagent cancelled" : "");
      this.#ensureReply(row.turnId).toolResult(entry.toolId, text, isErr);
    }
  }

  #applyTimelineMarkerRow(row, prev) {
    const marker = row.marker;
    if (!marker || marker.type !== "compact") return;
    if (prev?.marker?.type === "compact" && prev.marker.status === marker.status) return;
    if (marker.status === "success") {
      this.#finishCurrentReply();
      this.emit({
        type: "system",
        subtype: "compact_boundary",
        uuid: `compact_${row.rowId}`,
        session_id: this.sessionId,
        compact_metadata: {
          trigger: marker.origin || "manual",
          ...(marker.tokensBefore !== undefined ? { pre_tokens: marker.tokensBefore } : {}),
          ...(marker.tokensAfter !== undefined ? { post_tokens: marker.tokensAfter } : {}),
        },
      });
    } else if (marker.status === "failed") {
      this.emit({
        type: "system",
        subtype: "status",
        status: null,
        compact_result: "failed",
      });
    }
  }

  flushTerminalTurns() {
    if (!this.activeTurnId) return;
    const header = this.headersByTurnId.get(this.activeTurnId);
    if (!header || !TERMINAL_TURN_STATES.has(header.state)) return;
    if (this.completedTurnIds.has(header.turnId)) return;

    // Settle any cancelled tool calls whose classification waited on the turn's terminal state.
    for (const [toolId, info] of [...this.pendingCancelledTools]) {
      if (info.turnId !== header.turnId) continue;
      this.pendingCancelledTools.delete(toolId);
      if (header.state !== "completedInterrupted" && !this.emittedToolResult.has(toolId)) {
        this.emittedToolResult.add(toolId);
        this.#ensureReply(header.turnId).toolDenied(toolId, info.reason);
      }
    }

    this.#finishCurrentReply();
    this.#emitTurnResult(header);
  }

  #computeTurnUsage(header) {
    const cum = this.latestUsage?.cumulative;
    const cache = this.latestUsage?.contextWindow?.cache;
    if (cum && (cum.inputTokens > 0 || cum.outputTokens > 0 || cum.cacheReadTokens > 0 || cum.cacheWriteTokens > 0)) {
      const dIn = cum.inputTokens >= this.prevCumulative.inputTokens
        ? cum.inputTokens - this.prevCumulative.inputTokens
        : cum.inputTokens;
      const dOut = cum.outputTokens >= this.prevCumulative.outputTokens
        ? cum.outputTokens - this.prevCumulative.outputTokens
        : cum.outputTokens;
      const dRead = cum.cacheReadTokens >= this.prevCumulative.cacheReadTokens
        ? cum.cacheReadTokens - this.prevCumulative.cacheReadTokens
        : cum.cacheReadTokens;
      const dWrite = cum.cacheWriteTokens >= this.prevCumulative.cacheWriteTokens
        ? cum.cacheWriteTokens - this.prevCumulative.cacheWriteTokens
        : cum.cacheWriteTokens;
      this.prevCumulative = {
        inputTokens: cum.inputTokens,
        outputTokens: cum.outputTokens,
        cacheReadTokens: cum.cacheReadTokens,
        cacheWriteTokens: cum.cacheWriteTokens,
      };
      return {
        input_tokens: dIn,
        output_tokens: dOut || Number(header.outputTokens) || 0,
        cache_read_input_tokens: dRead,
        cache_creation_input_tokens: dWrite,
      };
    }
    if (!this.live && this.historySingleTurnUsage && cache) {
      return {
        input_tokens: Number(cache.totalInputTokens ?? cache.inputTokens) || 0,
        output_tokens: Number(header.outputTokens) || Number(this.historySingleTurnUsage.outputTokens) || 0,
        cache_read_input_tokens: Number(cache.totalCacheReadTokens ?? cache.cacheReadTokens) || 0,
        cache_creation_input_tokens: Number(cache.totalCacheWriteTokens ?? cache.cacheWriteTokens) || 0,
      };
    }
    if (!this.live && this.historySingleTurnUsage?.totals) {
      const t = this.historySingleTurnUsage.totals;
      return {
        input_tokens: Number(t.inputTokens) || 0,
        output_tokens: Number(header.outputTokens) || Number(t.outputTokens) || 0,
        cache_read_input_tokens: Number(t.cacheReadTokens) || 0,
        cache_creation_input_tokens: Number(t.cacheCreationTokens) || 0,
      };
    }
    return {
      input_tokens: 0,
      output_tokens: Number(header.outputTokens) || 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    };
  }

  #emitTurnResult(header) {
    this.completedTurnIds.add(header.turnId);
    const isError = header.state === "failed";
    const durationMs =
      header.activeMs ??
      (header.endedAt && header.startedAt ? Math.max(0, header.endedAt - header.startedAt) : 0);
    const stopReason =
      header.state === "completedInterrupted"
        ? "interrupted"
        : isError
          ? "error"
          : "end_turn";
    const errorMsg = isError ? (this.lastError?.message || "Turn failed") : undefined;
    this.emit(
      sdk.result({
        uuid: `res_${header.turnId}`,
        sessionId: this.sessionId,
        isError,
        durationMs,
        numTurns: Number(header.historyRoundCount) || 1,
        usage: this.#computeTurnUsage(header),
        totalCostUsd: null,
        stopReason,
        ...(errorMsg ? { result: errorMsg } : {}),
      }),
    );
  }
}

// ---- per-folder child process runtime --------------------------------------------

class FolderRuntime {
  constructor({ folder, command, args, env, idleMs, onRemoved }) {
    this.folder = folder;
    this.workspace = { workspacePath: folder, workspaceKey: folder };
    this.connectionId = `aag-conn-${randomUUID()}`;
    this.clientId = `aag-client-${randomUUID()}`;
    this.idleMs = idleMs;
    this.onRemoved = onRemoved;

    this.sessions = new Set(); // live ZcodeSession instances using this folder process
    this.subscriptions = new Map(); // subscriptionId -> TopicSubscription
    this.liveTopics = new Map(); // topic -> TopicSubscription (connectionId = this.connectionId)
    this.fragments = new Map(); // `${subscriptionId}:${logicalFrameId}` -> { parts, got, totalBytes, timer }
    this.seenReverseRequests = new Set(); // de-duplicated reverse RPC requestId
    this.cachedModels = [];
    this.capabilities = null;
    this.activeOps = 0;
    this.idleTimer = null;
    this.closingIntentional = false;
    this.closed = false;

    const child = spawnAgentChild(command, args, { cwd: folder, env });
    this.rpc = createRpc({
      child,
      jsonrpc: false,
      onNotification: (method, params) => this.#onNotification(method, params),
      onRequest: {
        "session/requestRuntimePreferences": () => RUNTIME_PREFERENCES,
        "session/readReplyLanguage": () => ({ language: null }),
        // Approvals and user-input prompts are answered exclusively over V4 `resolveInteraction`.
        // Returning an unresolved promise leaves the reverse request unanswered until V4 cancels it.
        "interaction/requestPermission": (params) => {
          if (params?.requestId) this.seenReverseRequests.add(String(params.requestId));
          return new Promise(() => {});
        },
        "interaction/requestUserInput": (params) => {
          if (params?.requestId) this.seenReverseRequests.add(String(params.requestId));
          return new Promise(() => {});
        },
      },
    });

    this.rpc.on("stderr", (line) => {
      for (const session of this.sessions) session.pushStderr(line);
    });

    this.rpc.on("exit", (exitInfo) => this.#onExit(exitInfo));

    this.ready = this.withOp(async () => {
      this.capabilities = await this.rpc.request("runtime/capabilities", {}, { timeout: PROBE_TIMEOUT_MS });
      return this.capabilities;
    });
    this.ready.catch(() => {
      this.#removeSelf();
    });
  }

  get alive() {
    return !this.closed && this.rpc.alive;
  }

  touch() {
    if (this.closed) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (!Number.isFinite(this.idleMs) || this.idleMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.sessions.size > 0 || this.activeOps > 0) {
        this.touch();
        return;
      }
      void this.shutdown();
    }, this.idleMs);
    this.idleTimer.unref?.();
  }

  async withOp(fn) {
    this.activeOps += 1;
    this.touch();
    try {
      return await fn();
    } finally {
      this.activeOps = Math.max(0, this.activeOps - 1);
      this.touch();
    }
  }

  attachSession(session) {
    this.sessions.add(session);
    for (const line of this.rpc.stderr) session.pushStderr(line);
    this.touch();
  }

  detachSession(session) {
    this.sessions.delete(session);
    this.touch();
  }

  async request(method, params, opts) {
    await this.ready;
    return this.withOp(() => this.rpc.request(method, params, opts));
  }

  async v4Command(sessionId, type, payload, extra = {}) {
    const envelope = {
      workspace: this.workspace,
      commandId: extra.commandId || uuidv7(),
      clientId: this.clientId,
      sessionId: sessionId ?? null,
      type,
      payload,
      issuedAt: Date.now(),
      ...(extra.baseRevision !== undefined ? { baseRevision: extra.baseRevision } : {}),
      ...(extra.baseLogEpoch !== undefined ? { baseLogEpoch: extra.baseLogEpoch } : {}),
    };
    const { commandId: _ignored, ...ack } = await this.request("v4/command", envelope, { timeout: PROBE_TIMEOUT_MS });
    return { commandId: envelope.commandId, ...ack };
  }

  async v4CasCommand(sessionId, type, payload, { getRevision, getLogEpoch } = {}) {
    let baseRevision = typeof getRevision === "function" ? getRevision() : 0;
    const commandId = uuidv7();
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const baseLogEpoch = typeof getLogEpoch === "function" ? getLogEpoch() : undefined;
      const ack = await this.v4Command(sessionId, type, payload, {
        commandId,
        baseRevision: Number.isFinite(baseRevision) ? baseRevision : 0,
        ...(baseLogEpoch ? { baseLogEpoch } : {}),
      });
      if (ack.status === "stale") {
        baseRevision = ack.revisionAtDecision;
        continue;
      }
      return ack;
    }
    throw new Error(`ZCode CAS command "${type}" remained stale after retries`);
  }

  /**
   * Subscribe to a V4 topic (`conversation/<id>`, etc.), handling fragmented frames (>1 MiB),
   * snapshot replacement, ordered deltas, and automatic `v4/conversation/resync` on seq gaps.
   */
  async subscribeTopic(topic, { connectionId = this.connectionId, onSnapshot, onDeltas } = {}) {
    await this.ready;
    let resolveInitial;
    let rejectInitial;
    const initialSnapshot = new Promise((res, rej) => {
      resolveInitial = res;
      rejectInitial = rej;
    });
    // Prevent unhandled rejection if caller only awaits subscribe ack or fails first.
    initialSnapshot.catch(() => {});

    const sub = {
      topic,
      connectionId,
      subscriptionId: null,
      logEpoch: null,
      seq: 0,
      snapshot: null,
      resyncing: false,
      closed: false,
      bufferedFrames: [],
      onSnapshot,
      onDeltas,
      resolveInitial,
      rejectInitial,
    };

    // Register topic waiter before the RPC resolves in case notifications arrive immediately on stdout.
    const pendingByTopicKey = `${connectionId}\0${topic}`;
    this.subscriptions.set(pendingByTopicKey, sub);

    let res;
    try {
      res = await this.withOp(() =>
        this.rpc.request(
          "v4/conversation/subscribe",
          {
            topic,
            connectionId,
            clientMode: "desktop-continuous",
            workspace: this.workspace,
          },
          { timeout: PROBE_TIMEOUT_MS },
        ),
      );
    } catch (error) {
      this.subscriptions.delete(pendingByTopicKey);
      rejectInitial(error);
      throw error;
    }

    this.subscriptions.delete(pendingByTopicKey);
    const subscriptionId = res?.ack?.subscriptionId;
    if (!subscriptionId) {
      const err = new Error(`Invalid subscribe ACK for ${topic}`);
      rejectInitial(err);
      throw err;
    }
    sub.subscriptionId = subscriptionId;
    sub.logEpoch = res.ack.logEpoch || null;
    this.subscriptions.set(subscriptionId, sub);
    if (connectionId === this.connectionId) this.liveTopics.set(topic, sub);

    const queued = sub.bufferedFrames.splice(0);
    for (const frame of queued) this.#deliverLogicalFrame(sub, frame);

    return {
      sub,
      initialSnapshot,
      unsubscribe: async () => {
        if (sub.closed) return;
        sub.closed = true;
        this.subscriptions.delete(subscriptionId);
        if (this.liveTopics.get(topic) === sub) this.liveTopics.delete(topic);
        if (!this.alive) return;
        await this.rpc
          .request("v4/conversation/unsubscribe", {
            topic,
            subscriptionId,
            connectionId,
          })
          .catch(() => {});
      },
    };
  }

  /** Fetch a point-in-time conversation snapshot using an isolated query connectionId if not already live. */
  async readConversationSnapshot(sessionId) {
    const topic = `conversation/${sessionId}`;
    const live = this.liveTopics.get(topic);
    if (live?.snapshot) return live.snapshot;

    const queryConnId = `aag-query-${randomUUID()}`;
    const handle = await this.subscribeTopic(topic, { connectionId: queryConnId });
    try {
      return await handle.initialSnapshot;
    } finally {
      await handle.unsubscribe();
    }
  }

  #onNotification(method, params) {
    if (method !== "v4/conversation/frame" || !params || typeof params !== "object") return;
    this.#onWireFrame(params);
  }

  #findSubscription(topic, subscriptionId) {
    if (subscriptionId && this.subscriptions.has(subscriptionId)) {
      return this.subscriptions.get(subscriptionId);
    }
    for (const [key, sub] of this.subscriptions) {
      if (typeof key === "string" && key.includes("\0") && sub.topic === topic) {
        return sub;
      }
    }
    return null;
  }

  #onWireFrame(wire) {
    const sub = this.#findSubscription(wire.topic, wire.subscriptionId);
    if (!sub || sub.closed) return;

    if (wire.kind === "complete") {
      if (!wire.frame) return;
      if (!sub.subscriptionId) sub.bufferedFrames.push(wire.frame);
      else this.#deliverLogicalFrame(sub, wire.frame);
      return;
    }

    if (wire.kind !== "fragment") return;
    const count = Number(wire.fragmentCount);
    const index = Number(wire.fragmentIndex);
    const logicalBytes = Number(wire.logicalBytes);
    if (
      !Number.isInteger(count) ||
      count < 1 ||
      count > MAX_FRAME_FRAGMENTS ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= count ||
      logicalBytes > MAX_FRAME_ASSEMBLY_BYTES
    ) {
      void this.#resyncSubscription(sub, { forceSnapshot: true });
      return;
    }

    const key = `${wire.subscriptionId}:${wire.logicalFrameId}`;
    let entry = this.fragments.get(key);
    if (!entry) {
      const timer = setTimeout(() => this.fragments.delete(key), FRAGMENT_TTL_MS);
      timer.unref?.();
      entry = { parts: new Array(count), got: 0, bytes: 0, timer };
      this.fragments.set(key, entry);
    }
    if (!entry.parts[index]) {
      const buf = Buffer.from(String(wire.dataBase64 || ""), "base64");
      entry.bytes += buf.length;
      if (entry.bytes > MAX_FRAME_ASSEMBLY_BYTES) {
        clearTimeout(entry.timer);
        this.fragments.delete(key);
        void this.#resyncSubscription(sub, { forceSnapshot: true });
        return;
      }
      entry.parts[index] = buf;
      entry.got += 1;
    }
    if (entry.got !== count) return;

    clearTimeout(entry.timer);
    this.fragments.delete(key);
    const assembled = Buffer.concat(entry.parts);
    if (wire.checksum?.algorithm === "crc32" && wire.checksum?.value) {
      if (crc32Hex(assembled) !== String(wire.checksum.value).toLowerCase()) {
        void this.#resyncSubscription(sub, { forceSnapshot: true });
        return;
      }
    }
    let logicalFrame;
    try {
      logicalFrame = JSON.parse(assembled.toString("utf8"));
    } catch {
      void this.#resyncSubscription(sub, { forceSnapshot: true });
      return;
    }
    if (!sub.subscriptionId) sub.bufferedFrames.push(logicalFrame);
    else this.#deliverLogicalFrame(sub, logicalFrame);
  }

  #deliverLogicalFrame(sub, frame) {
    if (sub.closed || (sub.subscriptionId && frame.subscriptionId !== sub.subscriptionId)) return;
    const payload = frame.payload;
    if (!payload) return;

    if (payload.kind === "snapshot") {
      sub.snapshot = structuredClone(payload.snapshot);
      sub.seq = Number(frame.toSeq) || 0;
      sub.logEpoch = sub.snapshot?.logEpoch || sub.logEpoch;
      sub.resyncing = false;
      if (sub.resolveInitial) {
        const resolveFn = sub.resolveInitial;
        sub.resolveInitial = null;
        sub.rejectInitial = null;
        resolveFn(sub.snapshot);
      }
      sub.onSnapshot?.(sub.snapshot, frame);
      return;
    }

    if (payload.kind !== "deltas") return;
    if (!sub.snapshot) {
      void this.#resyncSubscription(sub, { forceSnapshot: true });
      return;
    }
    if (frame.toSeq <= sub.seq) return; // duplicate or already-applied frame
    if (frame.fromSeq !== sub.seq) {
      void this.#resyncSubscription(sub, { forceSnapshot: false });
      return;
    }

    sub.resyncing = false;
    this.#mutateSnapshotWithDeltas(sub.snapshot, payload.deltas);
    sub.seq = frame.toSeq;
    sub.onDeltas?.(sub.snapshot, payload.deltas, frame);
  }

  #mutateSnapshotWithDeltas(snap, deltas) {
    for (const delta of deltas || []) {
      const rows = snap.rows?.window;
      switch (delta.op) {
        case "row.appended":
          if (Array.isArray(rows)) rows.push(structuredClone(delta.row));
          break;
        case "row.upserted":
          if (Array.isArray(rows)) {
            const idx = rows.findIndex((r) => r.rowId === delta.row.rowId);
            if (idx >= 0) rows[idx] = structuredClone(delta.row);
            else {
              rows.push(structuredClone(delta.row));
              rows.sort((a, b) => a.rowId - b.rowId);
            }
          }
          break;
        case "row.removed":
          if (Array.isArray(rows)) {
            snap.rows.window = rows.filter((r) => r.rowId < delta.fromRowId);
          }
          break;
        case "row.delta":
          if (Array.isArray(rows)) {
            const target = rows.find((r) => r.rowId === delta.rowId);
            if (target) {
              if (delta.path === "output.text") {
                target.output = { ...(target.output || {}), text: String(target.output?.text || "") + delta.append };
              } else {
                target[delta.path] = String(target[delta.path] || "") + delta.append;
              }
            }
          }
          break;
        case "state.updated":
          if (delta.patch && typeof delta.patch === "object") {
            Object.assign(snap, structuredClone(delta.patch));
          }
          break;
        default:
          break;
      }
    }
  }

  async #resyncSubscription(sub, { forceSnapshot = false } = {}) {
    if (sub.closed || sub.resyncing || !sub.subscriptionId || !this.alive) return;
    sub.resyncing = true;
    try {
      const base = !forceSnapshot && sub.snapshot && sub.logEpoch
        ? { logEpoch: sub.logEpoch, seq: sub.seq }
        : null;
      await this.rpc.request("v4/conversation/resync", {
        topic: sub.topic,
        connectionId: sub.connectionId,
        subscriptionId: sub.subscriptionId,
        base,
        ...(forceSnapshot ? { forceSnapshot: true } : {}),
      });
    } catch {
      sub.resyncing = false;
      if (!forceSnapshot && !sub.closed && this.alive) {
        await this.#resyncSubscription(sub, { forceSnapshot: true });
      }
    }
  }

  #removeSelf() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    for (const entry of this.fragments.values()) clearTimeout(entry.timer);
    this.fragments.clear();
    this.onRemoved?.(this);
  }

  #onExit(exitInfo) {
    this.closed = true;
    this.#removeSelf();
    const errDetail = exitInfo?.error
      ? exitInfo.error.message
      : exitInfo?.signal
        ? `signal ${exitInfo.signal}`
        : `code ${exitInfo?.code ?? "unknown"}`;
    const error = new Error(`ZCode app-server exited unexpectedly (${errDetail})`);

    for (const sub of this.subscriptions.values()) {
      sub.rejectInitial?.(error);
    }
    this.subscriptions.clear();
    this.liveTopics.clear();

    if (!this.closingIntentional) {
      for (const session of [...this.sessions]) {
        session.handleProcessExit(error);
      }
    }
    this.sessions.clear();
  }

  async shutdown() {
    if (this.closed) return;
    this.closingIntentional = true;
    this.closed = true;
    this.#removeSelf();
    await this.rpc.close();
  }
}

// ---- session implementation ------------------------------------------------------

function assertAckAccepted(type, ack, { allowNoopReasons = [] } = {}) {
  if (!ack) throw new Error(`ZCode command "${type}" returned no ACK`);
  if (ack.status === "accepted" || ack.status === "duplicate") return ack;
  if (ack.status === "noop" && (!ack.reasonCode || allowNoopReasons.includes(ack.reasonCode))) {
    return ack;
  }
  throw new Error(ack.message || ack.reasonCode || `ZCode command "${type}" ${ack.status}`);
}

class ZcodeSession extends AgentSession {
  #driver;
  #getRuntime;
  #runtime = null;
  #subscription = null;
  #materialized = false;
  #projector = null;
  #resolvedInteractions = new Set();
  #draftConfig = {};

  constructor(manager, meta, { agent, store, driver, getRuntime }) {
    super(manager, meta, { agent, store });
    this.#driver = driver;
    this.#getRuntime = getRuntime;
    this.#materialized = Boolean(meta.persisted);
    if (!this.nativeId) {
      this.nativeId = this.id;
      this.meta.nativeId = this.id;
    }
  }

  get zcodeId() {
    return this.nativeId || this.id;
  }

  get snapshot() {
    return this.#subscription?.sub?.snapshot || null;
  }

  async onStart() {
    const runtime = await this.#getRuntime(this.cwd);
    await runtime.ready;
    this.#runtime = runtime;
    runtime.attachSession(this);
    this.#resolvedInteractions.clear();

    this.#projector = new ConversationProjector({
      sessionId: this.id,
      model: this.meta.model && this.meta.model !== "default" ? this.meta.model : null,
      live: true,
      emit: (msg) => this.emitMessage(msg),
    });

    if (this.#materialized) {
      try {
        await this.#openSubscription({ seedBaseline: true });
      } catch (error) {
        const msg = String(error?.message || "");
        if (error?.code === -32004 || /not[_ -]?found|sessionUnavailable|no conversation/i.test(msg)) {
          this.#materialized = false;
          this.persisted = false;
        } else {
          throw error;
        }
      }
    }

    if (this.#materialized) {
      const snap = this.snapshot;
      const snapModel = formatModelRef(snap?.config);
      this.emitMessage(
        sdk.init({
          sessionId: this.id,
          model: snapModel || (this.meta.model !== "default" ? this.meta.model : null),
          permissionMode: snap?.config?.mode || this.meta.permissionMode || "build",
        }),
      );
      if (snap?.config?.thought && !this.meta.effort) {
        this.meta.effort = snap.config.thought;
        if (this.init) this.init.effort = snap.config.thought;
      }
      this.#syncSnapshotState(snap);
      return;
    }

    // Draft session: keep unpersisted until the first user message creates it via V4 `createSession`.
    const requestedMode =
      this.meta.permissionMode && this.meta.permissionMode !== "default"
        ? normalizeMode(this.meta.permissionMode)
        : "build";
    const requestedModel =
      this.meta.model && this.meta.model !== "default" ? this.meta.model : null;
    this.#draftConfig = {
      ...(requestedMode ? { mode: requestedMode } : {}),
    };
    if (requestedModel) {
      await this.#ensureModelCatalogLoaded();
      Object.assign(this.#draftConfig, this.#resolveModelConfig(requestedModel, this.meta.effort));
    } else if (this.meta.effort) {
      this.#draftConfig.thought = String(this.meta.effort);
    }

    this.emitMessage(
      sdk.init({
        sessionId: this.id,
        model: requestedModel,
        permissionMode: requestedMode,
      }),
    );
    if (this.meta.effort && this.init) this.init.effort = this.meta.effort;
  }

  async #openSubscription({ seedBaseline }) {
    if (this.#subscription) return this.#subscription.sub.snapshot;
    const runtime = this.#runtime;
    const topic = `conversation/${this.zcodeId}`;
    let firstSnapshot = true;
    const handle = await runtime.subscribeTopic(topic, {
      onSnapshot: (snap) => {
        if (firstSnapshot) {
          firstSnapshot = false;
          if (seedBaseline) {
            this.#projector.seedBaseline(snap);
          } else {
            this.#projector.ingestSnapshot(snap);
          }
        } else {
          // Recovery snapshot after a seq gap: projector emits only unemitted deltas.
          this.#projector.ingestSnapshot(snap);
        }
        this.#syncSnapshotState(snap);
      },
      onDeltas: (snap, deltas) => {
        this.#projector.applyDeltas(snap, deltas);
        this.#syncSnapshotState(snap);
      },
    });
    this.#subscription = handle;
    return handle.initialSnapshot;
  }

  #syncSnapshotState(snap) {
    if (!snap) return;
    this.lastActive = Date.now();

    const modelRef = formatModelRef(snap.config);
    if (modelRef && this.init) this.init.model = modelRef;
    if (snap.config?.mode && this.init) this.init.permissionMode = snap.config.mode;
    if (snap.config?.thought && this.init) this.init.effort = snap.config.thought;

    if (snap.meta?.title && snap.meta.titleSource !== "default") {
      if (!this.store?.sessionMeta?.(this.id)?.title && this.meta.title !== snap.meta.title) {
        this.meta.title = snap.meta.title;
        this.manager?.emit("sessions.changed");
      }
    }

    const bgRunning = (snap.backgroundWorks || []).filter((w) => w.status === "running").length;
    const subRunning = snap.subagents?.running?.length || 0;
    this.backgroundTasks = bgRunning;
    this.agentTasks = subRunning;

    this.#syncPendingInteractions(snap.pendingInteractions || []);

    const phase = snap.control?.phase;
    if (phase === "running" && this.state === "idle") {
      this.setState("running");
    } else if (
      phase === "error" &&
      snap.control?.lastError &&
      this.state === "running" &&
      !this.pending.size
    ) {
      // Surface runtime/provider failure when no turnHeader reached terminal state.
      const activeId = this.#projector?.activeTurnId;
      if (!activeId || !this.#projector.completedTurnIds.has(activeId)) {
        this.emitMessage(
          sdk.error("turn", snap.control.lastError.message || "ZCode turn error", this.stderr.slice(-20)),
        );
        this.setState("idle");
      }
    } else if (
      (phase === "completedSuccess" || phase === "completedInterrupted") &&
      this.state === "running" &&
      !this.pending.size
    ) {
      // Maintenance commands (e.g. /compact) transition phase without a turnHeader result.
      const activeId = this.#projector?.activeTurnId;
      const header = activeId ? this.#projector.headersByTurnId.get(activeId) : null;
      if (!header || this.#projector.completedTurnIds.has(activeId)) {
        this.setState("idle");
      }
    }
  }

  #syncPendingInteractions(interactions) {
    const activeIds = new Set(interactions.map((item) => item.interactionId));

    // Clear pending cards whose interaction disappeared from snapshot (e.g. resolved/cancelled).
    for (const [id] of [...this.pending]) {
      if (!activeIds.has(id)) {
        this.pending.delete(id);
        this.emitMessage({ type: "wh_request_resolved", id, cancelled: true });
      }
    }
    if (!this.pending.size && this.state === "requires_action") {
      this.setState("running");
    }

    for (const item of interactions) {
      const id = item.interactionId;
      if (!id || this.pending.has(id) || this.#resolvedInteractions.has(id)) continue;

      if (item.kind === "permission") {
        this.#registerPermissionInteraction(item);
      } else if (item.kind === "userInput") {
        this.#registerUserInputInteraction(item);
      }
    }
  }

  #registerPermissionInteraction(item) {
    const id = item.interactionId;
    const payload = item.payload || {};
    const mapped = mapZcodeTool(payload.toolName, payload.detail);
    const options = Array.isArray(payload.options) ? payload.options : [];
    const allowSessionOpt = options.find((opt) => opt.optionId === "allowSession");
    const allowAlwaysOpt = options.find(
      (opt) => opt.optionId === "allowAlways" || opt.kind === "allowAlways",
    );

    const suggestions = [];
    if (allowSessionOpt) {
      suggestions.push({
        type: "addRules",
        behavior: "allow",
        destination: "session",
        rules: [{ toolName: mapped.name }],
      });
    } else if (allowAlwaysOpt) {
      const rules =
        allowAlwaysOpt.response?.permissionUpdates?.[0]?.rules || [{ toolName: mapped.name }];
      suggestions.push({
        type: "addRules",
        behavior: "allow",
        destination: "localSettings",
        rules,
      });
    }

    const request = {
      id,
      kind: "permission",
      toolName: mapped.name,
      input: mapped.input,
      toolUseID: payload.toolCallId,
      ...(payload.summary ? { decisionReason: payload.summary } : {}),
      ...(suggestions.length ? { suggestions } : {}),
      options,
      at: Date.now(),
    };

    this.registerPending(
      id,
      request,
      (answer) => {
        if (answer?.cancelled) return;
        this.#resolvedInteractions.add(id);
        void this.#sendPermissionAnswer(id, payload.toolCallId, options, answer);
      },
      undefined,
      () => ({ cancelled: true }),
    );
  }

  async #sendPermissionAnswer(interactionId, toolCallId, options, answer) {
    if (!this.#runtime?.alive) return;
    let v4Answer;
    if (answer?.behavior === "allow") {
      const remember = Array.isArray(answer.updatedPermissions) && answer.updatedPermissions.length > 0;
      if (remember) {
        const sessionOpt = options.find((o) => o.optionId === "allowSession");
        const alwaysOpt = options.find((o) => o.optionId === "allowAlways" || o.kind === "allowAlways");
        const optionId = sessionOpt?.optionId || alwaysOpt?.optionId || "allowAlways";
        v4Answer = { optionId };
      } else {
        const onceOpt = options.find((o) => o.optionId === "allowOnce" || o.kind === "allowOnce");
        v4Answer = { optionId: onceOpt?.optionId || "allowOnce" };
      }
    } else {
      const denyOpt = options.find((o) => o.optionId === "deny" || o.kind === "deny");
      const reason = typeof answer?.message === "string" ? answer.message.trim() : "";
      if (toolCallId) this.#projector?.noteDeniedTool(toolCallId, reason);
      v4Answer = {
        optionId: denyOpt?.optionId || "deny",
        ...(reason ? { freeText: reason } : {}),
      };
    }

    try {
      await this.#runtime.v4Command(this.zcodeId, "resolveInteraction", {
        interactionId,
        answer: v4Answer,
      });
    } catch (error) {
      if (this.alive) {
        this.emitMessage(sdk.error("approval", error.message, this.stderr.slice(-20)));
      }
    }
  }

  #registerUserInputInteraction(item) {
    const id = item.interactionId;
    const payload = item.payload || {};
    const schema = payload.schema && typeof payload.schema === "object" ? payload.schema : {};
    const isPlan = payload.toolName === "ExitPlanMode" || schema.interaction === "plan_approval";
    const isElicitation =
      payload.toolName === "McpElicitation" || schema.interaction === "mcp_elicitation";

    let request;
    if (isElicitation) {
      request = {
        id,
        kind: "elicitation",
        serverName: schema.serverName || payload.input?.serverName || "MCP",
        message: payload.prompt || payload.input?.message || "",
        requestedSchema: schema.requestedSchema || payload.input?.requestedSchema || {},
        toolUseID: payload.toolCallId,
        at: Date.now(),
      };
    } else if (isPlan) {
      const planInput =
        payload.input && typeof payload.input === "object" ? payload.input : { plan: payload.prompt || "" };
      request = {
        id,
        kind: "permission",
        toolName: "ExitPlanMode",
        input: planInput,
        toolUseID: payload.toolCallId,
        at: Date.now(),
      };
    } else {
      const questions = Array.isArray(payload.questions)
        ? payload.questions
        : Array.isArray(payload.input?.questions)
          ? payload.input.questions
          : [];
      request = {
        id,
        kind: "permission",
        toolName: "AskUserQuestion",
        input: { ...(payload.input && typeof payload.input === "object" ? payload.input : {}), questions },
        toolUseID: payload.toolCallId,
        at: Date.now(),
      };
    }

    this.registerPending(
      id,
      request,
      (answer) => {
        if (answer?.cancelled) return;
        this.#resolvedInteractions.add(id);
        void this.#sendUserInputAnswer(id, { isPlan, isElicitation, toolCallId: payload.toolCallId }, answer);
      },
      undefined,
      () => ({ cancelled: true }),
    );
  }

  async #sendUserInputAnswer(interactionId, { isPlan, isElicitation, toolCallId }, answer) {
    if (!this.#runtime?.alive) return;
    let v4Answer;
    let postMode = null;

    if (isElicitation) {
      if (answer?.action === "accept") {
        v4Answer = { action: "accept", content: answer.content || {} };
      } else {
        v4Answer = { action: answer?.action === "cancel" ? "cancel" : "decline" };
      }
    } else if (isPlan) {
      if (answer?.behavior === "allow") {
        v4Answer = { action: "accept", content: { answer: "approve" } };
        const setModeUpdate = (answer.updatedPermissions || []).find((u) => u?.type === "setMode");
        if (setModeUpdate?.mode) {
          try {
            postMode = normalizeMode(setModeUpdate.mode);
          } catch {
            postMode = null;
          }
        }
      } else {
        const feedback = typeof answer?.message === "string" ? answer.message.trim() : "";
        if (toolCallId) this.#projector?.noteDeniedTool(toolCallId, feedback);
        v4Answer = feedback
          ? { action: "accept", content: { answer: feedback } }
          : { action: "decline" };
      }
    } else {
      if (answer?.behavior === "allow") {
        const answers = answer.updatedInput?.answers || answer.answers || {};
        v4Answer = { action: "accept", content: { answers } };
      } else {
        if (toolCallId) this.#projector?.noteDeniedTool(toolCallId, answer?.message || "");
        v4Answer = { action: "decline" };
      }
    }

    try {
      await this.#runtime.v4Command(this.zcodeId, "resolveInteraction", {
        interactionId,
        answer: v4Answer,
      });
      if (postMode) {
        await this.onControl("setPermissionMode", { mode: postMode }).catch(() => {});
      }
    } catch (error) {
      if (this.alive) {
        this.emitMessage(sdk.error("approval", error.message, this.stderr.slice(-20)));
      }
    }
  }

  #isTurnRunning() {
    const snap = this.snapshot;
    if (!snap) return false;
    if (snap.control?.phase === "running" || snap.control?.phase === "prewarming") return true;
    const activeId = this.#projector?.activeTurnId;
    const header = activeId ? this.#projector.headersByTurnId.get(activeId) : null;
    return Boolean(header && header.state === "running");
  }

  async #uploadAttachments(items) {
    if (!Array.isArray(items) || !items.length) return [];
    const runtime = this.#runtime;
    const refs = [];
    for (const item of items) {
      const bytes = Buffer.from(String(item.data || ""), "base64");
      const fileName = sanitizeFileName(item.name, "attachment");
      const mime = sanitizeMime(item.mediaType);
      const totalBytes = bytes.length;
      const totalChunks = totalBytes === 0 ? 0 : Math.ceil(totalBytes / ATTACHMENT_CHUNK_BYTES);
      const checksum = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
      const uploadId = `att-${randomUUID()}`;

      const begin = await runtime.request("v4/attachment/begin", {
        workspace: runtime.workspace,
        connectionId: runtime.connectionId,
        uploadId,
        sessionId: this.zcodeId,
        fileName,
        mime,
        totalBytes,
        totalChunks,
        checksum,
      });

      let ref = begin?.state === "committed" ? begin.ref : null;
      if (!ref) {
        const startChunk = Number(begin?.nextChunkIndex) || 0;
        for (let idx = startChunk; idx < totalChunks; idx += 1) {
          const slice = bytes.subarray(
            idx * ATTACHMENT_CHUNK_BYTES,
            Math.min(totalBytes, (idx + 1) * ATTACHMENT_CHUNK_BYTES),
          );
          await runtime.request("v4/attachment/chunk", {
            connectionId: runtime.connectionId,
            uploadId,
            sessionId: this.zcodeId,
            chunkIndex: idx,
            dataBase64: slice.toString("base64"),
          });
        }
        const committed = await runtime.request("v4/attachment/commit", {
          connectionId: runtime.connectionId,
          uploadId,
          sessionId: this.zcodeId,
        });
        ref = committed?.ref;
      }
      if (!ref) throw new Error(`Failed to commit attachment "${fileName}"`);
      refs.push({ ref, fileName, mime, bytes: totalBytes });
    }
    return refs;
  }

  async onSend({ rawText, text, attachments = [] }) {
    const runtime = this.#runtime;
    const promptText = attachments.length ? String(rawText ?? "") : String(rawText ?? text ?? "");
    const trimmed = promptText.trim();

    if (!this.#materialized) {
      const config = Object.keys(this.#draftConfig).length ? { ...this.#draftConfig } : undefined;
      if (attachments.length > 0) {
        // Attachment staging verifies session residency, so create the deferred draft first,
        // subscribe, upload chunks, and submit the first message with `sendText`.
        const createAck = await runtime.v4Command(null, "createSession", {
          sessionId: this.zcodeId,
          workspaceId: runtime.folder,
          ...(config ? { config } : {}),
        });
        assertAckAccepted("createSession", createAck);
        this.#materialized = true;
        await this.setNativeId(this.zcodeId);
        await this.#openSubscription({ seedBaseline: false });
        const uploaded = await this.#uploadAttachments(attachments);
        const commandId = uuidv7();
        this.#projector.noteLocalSend(commandId);
        const sendAck = await runtime.v4Command(
          this.zcodeId,
          "sendText",
          { text: promptText, attachments: uploaded },
          { commandId },
        );
        assertAckAccepted("sendText", sendAck);
        return;
      }

      const commandId = uuidv7();
      this.#projector.noteLocalSend(commandId);
      const createAck = await runtime.v4Command(
        null,
        "createSession",
        {
          sessionId: this.zcodeId,
          workspaceId: runtime.folder,
          ...(config ? { config } : {}),
          firstInput: { text: promptText },
        },
        { commandId },
      );
      assertAckAccepted("createSession", createAck);
      this.#materialized = true;
      await this.setNativeId(this.zcodeId);
      await this.#openSubscription({ seedBaseline: false });
      return;
    }

    // Slash commands routed by the V4 client submission contract when no attachments are attached.
    if (!attachments.length && (trimmed === "/compact" || trimmed === "/compress")) {
      const ack = await runtime.v4Command(this.zcodeId, "compact", {});
      assertAckAccepted("compact", ack);
      return;
    }
    if (!attachments.length && /^\/goal(?:\s+|$)/.test(trimmed)) {
      const rest = trimmed.slice(5).trim();
      if (rest === "pause") {
        const ack = await runtime.v4CasCommand(this.zcodeId, "pauseGoal", {}, {
          getRevision: () => this.snapshot?.revision ?? 0,
        });
        assertAckAccepted("pauseGoal", ack);
        return;
      }
      if (rest === "resume") {
        const ack = await runtime.v4CasCommand(this.zcodeId, "resumeGoal", {}, {
          getRevision: () => this.snapshot?.revision ?? 0,
        });
        assertAckAccepted("resumeGoal", ack);
        return;
      }
      const objective = rest.startsWith("replace ") ? rest.slice(8).trim() : rest;
      if (objective) {
        const commandId = uuidv7();
        this.#projector.noteLocalSend(commandId);
        const ack = await runtime.v4Command(
          this.zcodeId,
          "sendGoalCommand",
          { text: objective, displayText: promptText },
          { commandId },
        );
        assertAckAccepted("sendGoalCommand", ack);
        return;
      }
    }

    const busy = this.#isTurnRunning();
    const uploaded = await this.#uploadAttachments(attachments);
    const commandId = uuidv7();
    this.#projector.noteLocalSend(commandId);
    const payload = {
      text: promptText,
      ...(uploaded.length ? { attachments: uploaded } : {}),
      ...(busy ? { requestedDelivery: "guide" } : {}),
    };
    const sendAck = await runtime.v4Command(this.zcodeId, "sendText", payload, { commandId });
    assertAckAccepted("sendText", sendAck);
  }

  async onInterrupt() {
    if (!this.#materialized || !this.#runtime?.alive) {
      if (this.state === "running" || this.state === "requires_action") this.setState("idle");
      return { ok: true };
    }
    const fgId = this.snapshot?.control?.activeWorks?.[0]?.foregroundExecutionId;
    let ack = await this.#runtime.v4Command(
      this.zcodeId,
      "stop",
      fgId ? { expectedForegroundExecutionId: fgId } : {},
    );
    if (ack?.status === "noop" && ack?.reasonCode === "guard.stopTargetChanged") {
      ack = await this.#runtime.v4Command(this.zcodeId, "stop", {});
    }
    assertAckAccepted("stop", ack, { allowNoopReasons: ["guard.stopTargetChanged"] });
    return { commandId: ack.commandId };
  }

  #resolveModelConfig(requestedModel, requestedEffort) {
    const models = this.#runtime?.cachedModels || [];
    const snapCfg = this.snapshot?.config;
    const rawModel = String(requestedModel || "").trim();

    let provider = snapCfg?.provider || "";
    let model = snapCfg?.model || "";

    if (rawModel && rawModel !== "default") {
      const slash = rawModel.indexOf("/");
      if (slash > 0 && slash < rawModel.length - 1) {
        provider = rawModel.slice(0, slash);
        model = rawModel.slice(slash + 1);
      } else {
        const match = models.find(
          (m) => m.value === rawModel || m.modelId === rawModel || m.displayName === rawModel,
        );
        if (match) {
          provider = match.providerId || provider;
          model = match.modelId || rawModel;
        } else {
          model = rawModel;
        }
      }
    }

    const catalogMatch = models.find(
      (m) => (m.providerId === provider && m.modelId === model) || m.modelId === model,
    );
    if (!provider && catalogMatch?.providerId) provider = catalogMatch.providerId;

    let thought = requestedEffort !== undefined && requestedEffort !== null ? String(requestedEffort).trim() : "";
    if (!thought) {
      thought =
        catalogMatch?.defaultEffort ||
        (provider === snapCfg?.provider && model === snapCfg?.model ? snapCfg?.thought : "") ||
        snapCfg?.thoughtLevels?.[0] ||
        "";
    } else if (
      Array.isArray(catalogMatch?.supportedEffortLevels) &&
      catalogMatch.supportedEffortLevels.length > 0 &&
      !catalogMatch.supportedEffortLevels.includes(thought)
    ) {
      if ((thought === "off" || thought === "none") && catalogMatch.supportedEffortLevels.includes("disabled")) {
        thought = "disabled";
      }
    }

    return {
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      thought,
    };
  }

  async #ensureModelCatalogLoaded() {
    if (this.#runtime && !this.#runtime.cachedModels.length && !this.snapshot?.config?.provider) {
      await this.#driver.catalog({ cwd: this.cwd }).catch(() => {});
    }
  }

  async onControl(op, args = {}) {
    switch (op) {
      case "setModel": {
        await this.#ensureModelCatalogLoaded();
        const resolved = this.#resolveModelConfig(args.model, this.meta.effort);
        const formatted = resolved.provider && resolved.model
          ? `${resolved.provider}/${resolved.model}`
          : args.model;
        if (!this.#materialized) {
          Object.assign(this.#draftConfig, resolved);
          if (this.init && formatted) this.init.model = formatted;
          this.#projector?.setModel(formatted);
          return { ok: true };
        }
        if (!resolved.provider || !resolved.model) {
          throw new Error(`Cannot resolve ZCode provider/model for "${args.model}"`);
        }
        const ack = await this.#runtime.v4CasCommand(
          this.zcodeId,
          "switchModelConfig",
          {
            provider: resolved.provider,
            model: resolved.model,
            thought: resolved.thought || "",
          },
          { getRevision: () => this.snapshot?.revision ?? 0 },
        );
        assertAckAccepted("switchModelConfig", ack, { allowNoopReasons: ["config.unchanged"] });
        if (this.snapshot && Number.isFinite(ack.revisionAtDecision)) {
          this.snapshot.revision = Math.max(this.snapshot.revision ?? 0, ack.revisionAtDecision);
        }
        if (this.init && formatted) this.init.model = formatted;
        this.#projector?.setModel(formatted);
        return { ok: true };
      }

      case "setEffort": {
        await this.#ensureModelCatalogLoaded();
        const currentModel =
          (this.meta.model && this.meta.model !== "default" ? this.meta.model : null) ||
          formatModelRef(this.snapshot?.config);
        const resolved = this.#resolveModelConfig(currentModel, args.effort || "");
        if (!this.#materialized) {
          if (resolved.provider) this.#draftConfig.provider = resolved.provider;
          if (resolved.model) this.#draftConfig.model = resolved.model;
          this.#draftConfig.thought = resolved.thought || "";
          if (this.init) this.init.effort = args.effort || null;
          return { ok: true };
        }
        if (!resolved.provider || !resolved.model) {
          throw new Error("Cannot switch ZCode thinking level without an active model");
        }
        const ack = await this.#runtime.v4CasCommand(
          this.zcodeId,
          "switchModelConfig",
          {
            provider: resolved.provider,
            model: resolved.model,
            thought: resolved.thought || "",
          },
          { getRevision: () => this.snapshot?.revision ?? 0 },
        );
        assertAckAccepted("switchModelConfig", ack, { allowNoopReasons: ["config.unchanged"] });
        if (this.snapshot && Number.isFinite(ack.revisionAtDecision)) {
          this.snapshot.revision = Math.max(this.snapshot.revision ?? 0, ack.revisionAtDecision);
        }
        if (this.init) this.init.effort = args.effort || null;
        return { ok: true };
      }

      case "setPermissionMode": {
        const mode = normalizeMode(args.mode);
        if (!this.#materialized) {
          this.#draftConfig.mode = mode;
          if (this.init) this.init.permissionMode = mode;
          return { ok: true };
        }
        const ack = await this.#runtime.v4CasCommand(
          this.zcodeId,
          "switchCollaborationMode",
          { mode },
          { getRevision: () => this.snapshot?.revision ?? 0 },
        );
        assertAckAccepted("switchCollaborationMode", ack, { allowNoopReasons: ["config.unchanged"] });
        if (this.snapshot && Number.isFinite(ack.revisionAtDecision)) {
          this.snapshot.revision = Math.max(this.snapshot.revision ?? 0, ack.revisionAtDecision);
        }
        if (this.init) this.init.permissionMode = mode;
        return { ok: true };
      }

      case "models": {
        const cat = await this.#driver.catalog({ cwd: this.cwd });
        return cat.models;
      }

      case "commands": {
        const cat = await this.#driver.catalog({ cwd: this.cwd });
        return cat.commands;
      }

      case "context":
        return this.#buildContextUsage();

      case "usage":
        return this.#buildSessionUsage();

      default:
        return super.onControl(op, args);
    }
  }

  #buildContextUsage() {
    const snap = this.snapshot;
    const cw = snap?.usage?.contextWindow;
    const cum = snap?.usage?.cumulative;
    const totalTokens = Number(cw?.usedTokens) || 0;
    const maxTokens = Number(cw?.maxTokens) || 0;
    const percentage = maxTokens > 0 ? Math.min(100, (totalTokens / maxTokens) * 100) : 0;

    const breakdown = Array.isArray(cw?.breakdown) ? cw.breakdown : [];
    const totalChars = breakdown.reduce((sum, item) => sum + (Number(item?.chars) || 0), 0);
    const categories = [];
    const sourceMap = {
      system_prompt: ["system_prompt", "System prompt"],
      system_tool_schemas: ["system_tools", "System tools"],
      skills: ["skills", "Skills"],
      messages: ["messages", "Messages"],
      meta_user_context: ["memory_files", "Memory files"],
    };

    if (totalChars > 0 && totalTokens > 0) {
      for (const entry of breakdown) {
        const chars = Number(entry?.chars) || 0;
        if (!chars) continue;
        const [id, name] = sourceMap[entry.source] || [entry.source || "other", entry.source || "Other"];
        const tokens = Math.round((chars / totalChars) * totalTokens);
        categories.push({ id, name, tokens, kind: "used" });
      }
    } else if (totalTokens > 0) {
      categories.push({ id: "messages", name: "Messages", tokens: totalTokens, kind: "used" });
    }
    if (maxTokens > totalTokens) {
      categories.push({
        id: "free_space",
        name: "Free space",
        tokens: maxTokens - totalTokens,
        kind: "free",
      });
    }

    return {
      totalTokens,
      maxTokens,
      percentage,
      model: formatModelRef(snap?.config) || this.meta.model || "",
      autoCompactThreshold: cw?.autoCompactThresholdTokens ?? null,
      isAutoCompactEnabled: Boolean(cw?.autoCompactThresholdTokens),
      categories,
      gridRows: [],
      ...(cum
        ? {
            apiUsage: {
              input_tokens: Number(cum.inputTokens) || 0,
              output_tokens: Number(cum.outputTokens) || 0,
              cache_read_input_tokens: Number(cum.cacheReadTokens) || 0,
              cache_creation_input_tokens: Number(cum.cacheWriteTokens) || 0,
            },
          }
        : {}),
    };
  }

  async #buildSessionUsage() {
    const snap = this.snapshot;
    let totals = null;
    if (this.#materialized && this.#runtime?.alive) {
      totals = await this.#runtime
        .request("v4/conversation/usage", { sessionId: this.zcodeId })
        .catch(() => null);
    }
    const cum = snap?.usage?.cumulative;
    const inputTokens = Number(totals?.inputTokens ?? cum?.inputTokens) || 0;
    const outputTokens = Number(totals?.outputTokens ?? cum?.outputTokens) || 0;
    const cacheReadTokens = Number(totals?.cacheReadTokens ?? cum?.cacheReadTokens) || 0;
    const cacheWriteTokens = Number(totals?.cacheCreationTokens ?? cum?.cacheWriteTokens) || 0;
    const modelName = formatModelRef(snap?.config) || this.meta.model || "zcode";
    const fc = snap?.latestFileChanges?.fileChanges;

    return {
      session: {
        total_cost_usd: null,
        total_api_duration_ms: Number(snap?.latestFileChanges?.activeMs) || 0,
        total_lines_added: Number(fc?.additions) || 0,
        total_lines_removed: Number(fc?.deletions) || 0,
        model_usage:
          inputTokens || outputTokens
            ? {
                [modelName]: {
                  inputTokens,
                  outputTokens,
                  cacheReadInputTokens: cacheReadTokens,
                  cacheCreationInputTokens: cacheWriteTokens,
                  costUSD: null,
                },
              }
            : {},
      },
      rate_limits_available: false,
      rate_limits: null,
    };
  }

  async onClose() {
    const sub = this.#subscription;
    this.#subscription = null;
    if (sub) await sub.unsubscribe().catch(() => {});
    if (this.#runtime) {
      this.#runtime.detachSession(this);
      this.#runtime = null;
    }
  }
}

// ---- driver factory --------------------------------------------------------------

function mapListedSession(entry, agentId, fallbackCwd) {
  const cwd = entry.workspace?.workspacePath || fallbackCwd;
  const title = typeof entry.title === "string" ? entry.title : "";
  return {
    sessionId: entry.sessionId,
    agentId,
    cwd,
    ...(entry.titleSource === "custom" && title ? { customTitle: title } : {}),
    summary: title,
    firstPrompt: entry.titleSource === "first_input" ? title : "",
    lastModified: Number(entry.updatedAt) || Number(entry.createdAt) || 0,
    createdAt: Number(entry.createdAt) || Number(entry.updatedAt) || 0,
  };
}

function mapAvailableModels(available) {
  if (!Array.isArray(available)) return { models: [], efforts: [] };
  const models = [];
  const effortMap = new Map();

  for (const entry of available) {
    if (!entry || typeof entry !== "object") continue;
    const providerId = String(entry.ref?.providerId || "");
    const modelId = String(entry.ref?.modelId || entry.id || "");
    const value = providerId && modelId ? `${providerId}/${modelId}` : modelId || providerId;
    if (!value) continue;

    const rawLevels = Array.isArray(entry.reasoning?.levels) ? entry.reasoning.levels : [];
    const efforts = [];
    const levelValues = [];
    for (const lvl of rawLevels) {
      const val = typeof lvl === "string" ? lvl : String(lvl?.value || "");
      if (!val) continue;
      const label = typeof lvl === "string" ? lvl : String(lvl?.label || val);
      levelValues.push(val);
      const item = { id: val, value: val, label };
      efforts.push(item);
      if (!effortMap.has(val)) effortMap.set(val, item);
    }

    const defaultEffort = entry.reasoning?.defaultLevel || levelValues[0] || null;
    const supportsEffort =
      levelValues.length > 0 && !(levelValues.length === 1 && levelValues[0] === "disabled");
    const inputFmt = entry.properties?.inputFormat || {};
    const ctxWin = Number(entry.contextWindow) || null;

    models.push({
      value,
      providerId,
      modelId,
      resolvedModel: modelId || value,
      displayName: entry.label || modelId || value,
      providerLabel: entry.providerLabel || providerId,
      description: [
        entry.providerLabel || providerId,
        ctxWin ? `${Math.round(ctxWin / 1000)}k context` : "",
      ]
        .filter(Boolean)
        .join(" · "),
      contextWindow: ctxWin,
      maxOutputTokens: Number(entry.maxOutputTokens) || null,
      supportsEffort,
      supportedEffortLevels: levelValues,
      efforts,
      defaultEffort,
      supportsThinkingOff: levelValues.includes("disabled"),
      supportsImages: inputFmt.supportsImage !== false,
      supportsPdf: inputFmt.supportsPdf !== false,
      ...(entry.disabledReason ? { disabledReason: entry.disabledReason } : {}),
    });
  }

  return { models, efforts: [...effortMap.values()] };
}

export function createDriver(agent, deps = {}) {
  const { config, store, agents } = deps;
  const capabilities = buildZcodeCapabilities(agent);
  const runtimes = new Map(); // folderKey -> FolderRuntime

  function resolveExecutable() {
    if (agent?.executable?.path) return agent.executable.path;
    const env = agent?.env || agentEnv(config || {}, agent || {});
    const resolved = resolveCommand(agent?.command || "zcode", env, { shims: true });
    if (resolved.problem || !resolved.path) {
      throw new Error(resolved.problem || `Command not found: ${agent?.command || "zcode"}`);
    }
    return resolved.path;
  }

  function resolveIdleMs() {
    if (agents && Number.isFinite(agents.idleMs) && agents.idleMs > 0) return agents.idleMs;
    const minutes = Number(config?.agentIdleMinutes);
    return (Number.isFinite(minutes) && minutes > 0 ? minutes : 15) * 60_000;
  }

  function resolveFolder(cwd) {
    return resolve(cwd || config?.defaultCwd || process.cwd());
  }

  async function getFolderRuntime(cwd) {
    const folder = resolveFolder(cwd);
    const key = folderKey(folder);
    const existing = runtimes.get(key);
    if (existing && existing.alive) {
      existing.touch();
      return existing;
    }
    const command = resolveExecutable();
    const args = Array.isArray(agent?.args) && agent.args.length ? [...agent.args] : ["app-server", "--stdio"];
    const env = agent?.env || agentEnv(config || {}, agent || {});
    const runtime = new FolderRuntime({
      folder,
      command,
      args,
      env,
      idleMs: resolveIdleMs(),
      onRemoved: (inst) => {
        if (runtimes.get(key) === inst) runtimes.delete(key);
      },
    });
    runtimes.set(key, runtime);
    return runtime;
  }

  const driver = {
    capabilities,

    createSessionId() {
      return `sess_${randomUUID()}`;
    },

    createSession(manager, meta) {
      return new ZcodeSession(manager, meta, {
        agent: { ...agent, capabilities },
        store,
        driver,
        getRuntime: getFolderRuntime,
      });
    },

    async listSessions({ cwd, limit = 300 } = {}) {
      const folder = resolveFolder(cwd);
      const runtime = await getFolderRuntime(folder);
      const res = await runtime.request("session/list", {
        workspace: runtime.workspace,
        limit: Math.max(1, Math.trunc(Number(limit) || 300)),
      });
      const raw = Array.isArray(res?.sessions) ? res.sessions : [];
      return raw
        .filter((entry) => entry?.sessionId && !HIDDEN_SESSION_KINDS.has(entry.sessionKind))
        .filter((entry) => !cwd || !entry.workspace?.workspacePath || sameFolder(entry.workspace.workspacePath, folder))
        .map((entry) => mapListedSession(entry, agent.id, folder));
    },

    async info(nativeId, { cwd } = {}) {
      if (!nativeId) return null;
      const folder = resolveFolder(cwd);
      const runtime = await getFolderRuntime(folder);
      const res = await runtime
        .request("session/list", {
          workspace: runtime.workspace,
          sessionIds: [String(nativeId)],
        })
        .catch(() => null);
      const found = (res?.sessions || []).find((entry) => entry?.sessionId === nativeId);
      if (found) return mapListedSession(found, agent.id, folder);
      const all = await driver.listSessions({ cwd: folder });
      return all.find((item) => item.sessionId === nativeId) || null;
    },

    async history(nativeId, { cwd } = {}) {
      if (!nativeId) return [];
      const folder = resolveFolder(cwd);
      const runtime = await getFolderRuntime(folder);
      let snapshot;
      try {
        snapshot = await runtime.readConversationSnapshot(nativeId);
      } catch {
        return [];
      }
      if (!snapshot) return [];

      const byRowId = new Map();
      for (const row of snapshot.rows?.window || []) {
        if (row && typeof row.rowId === "number") byRowId.set(row.rowId, row);
      }

      const firstRowId = snapshot.rows?.firstRowId;
      let cursor = [...byRowId.keys()].sort((a, b) => a - b)[0];
      let safety = 0;
      while (
        typeof firstRowId === "number" &&
        typeof cursor === "number" &&
        cursor > firstRowId &&
        safety < 100
      ) {
        safety += 1;
        const page = await runtime
          .request("v4/conversation/rowsRange", {
            workspace: runtime.workspace,
            sessionId: nativeId,
            beforeRowId: cursor,
            limit: ROWS_RANGE_LIMIT,
          })
          .catch(() => null);
        const pageRows = Array.isArray(page?.rows) ? page.rows : [];
        if (!pageRows.length) break;
        let minId = cursor;
        for (const row of pageRows) {
          if (row && typeof row.rowId === "number") {
            if (!byRowId.has(row.rowId)) byRowId.set(row.rowId, row);
            if (row.rowId < minId) minId = row.rowId;
          }
        }
        if (minId >= cursor || !page.hasMore) break;
        cursor = minId;
      }

      const orderedRows = [...byRowId.values()].sort((a, b) => a.rowId - b.rowId);
      const turnHeaders = orderedRows.filter((r) => r.kind === "turnHeader");

      // On a cold process, `snapshot.usage.cumulative` is zeroed; fetch durable usage when single-turn.
      let usage = snapshot.usage;
      const cum = usage?.cumulative;
      const cumEmpty =
        !cum || (!cum.inputTokens && !cum.outputTokens && !cum.cacheReadTokens && !cum.cacheWriteTokens);
      if (cumEmpty && turnHeaders.length === 1) {
        const totals = await runtime
          .request("v4/conversation/usage", { sessionId: nativeId })
          .catch(() => null);
        if (totals) usage = { ...(usage || {}), totals };
      }

      const publicId = agents?.publicId ? agents.publicId(agent.id, nativeId) : nativeId;
      const messages = [];
      const projector = new ConversationProjector({
        sessionId: publicId,
        model: formatModelRef(snapshot.config),
        live: false,
        emit: (msg) => messages.push(msg),
      });
      projector.ingestHistoryRows(orderedRows, { usage, totalTurnsHint: turnHeaders.length });
      return messages;
    },

    async catalog({ cwd } = {}) {
      const folder = resolveFolder(cwd);
      const runtime = await getFolderRuntime(folder);

      // Read `settings.model.available` from an existing materialized session in this folder if one
      // is already resident; otherwise create a temporary V4 draft (deferred: neither stored in SQLite
      // nor shown in `session/list` or `sessions-index`), read its settings, and unload it via `session/close`.
      const readModelSettings = async () => {
        for (const liveSession of runtime.sessions) {
          if (liveSession.snapshot) {
            const res = await runtime
              .request("session/read", { sessionId: liveSession.zcodeId, messageLimit: 1 })
              .catch(() => null);
            if (res?.settings?.model?.available) return res;
          }
        }
        const tempId = `sess_${randomUUID()}`;
        const createAck = await runtime.v4Command(null, "createSession", {
          sessionId: tempId,
          workspaceId: runtime.folder,
        });
        assertAckAccepted("createSession", createAck);
        try {
          return await runtime.request("session/read", { sessionId: tempId, messageLimit: 1 });
        } finally {
          await runtime
            .request("session/close", { sessionId: tempId, expectedPersistence: "deferred" })
            .catch(() => {});
        }
      };

      const [settingsRes, presentationRes, skillsRes, mcpRes] = await Promise.allSettled([
        readModelSettings(),
        runtime.request("workspace/readPresentation", { workspace: runtime.workspace }),
        runtime.request("skills/referenceCatalog", { workspace: runtime.workspace }),
        runtime.request("mcp/list", { workspace: runtime.workspace, mode: "status" }),
      ]);

      const readData = settingsRes.status === "fulfilled" ? settingsRes.value : null;
      const presentation = presentationRes.status === "fulfilled" ? presentationRes.value : null;
      const skillsData = skillsRes.status === "fulfilled" ? skillsRes.value : null;
      const mcpData = mcpRes.status === "fulfilled" ? mcpRes.value : null;

      const { models, efforts } = mapAvailableModels(readData?.settings?.model?.available);
      if (models.length) runtime.cachedModels = models;

      const rawSlash = presentation?.slashCommands || readData?.slashCommands || [];
      const commands = (Array.isArray(rawSlash) ? rawSlash : []).map((cmd) => ({
        name: String(cmd.name || ""),
        description: String(cmd.description || ""),
        argumentHint: String(cmd.inputHint || cmd.argumentHint || ""),
        builtin: cmd.source ? cmd.source === "builtin" : true,
        source: cmd.source || "builtin",
      })).filter((cmd) => cmd.name);

      const skills = (Array.isArray(skillsData?.skills) ? skillsData.skills : []).map((s) => ({
        id: String(s.id || s.name || ""),
        name: String(s.name || s.id || ""),
        description: String(s.description || ""),
        path: String(s.path || ""),
        scope: String(s.scope || ""),
        enabled: s.enabled !== false,
      })).filter((s) => s.name);

      const mcp = [];
      if (mcpData?.statuses && typeof mcpData.statuses === "object") {
        for (const [name, statusInfo] of Object.entries(mcpData.statuses)) {
          mcp.push({
            name,
            status: statusInfo?.status || "unknown",
            ...(statusInfo?.transport ? { transport: statusInfo.transport } : {}),
            ...(typeof statusInfo?.toolCount === "number" ? { toolCount: statusInfo.toolCount } : {}),
            ...(statusInfo?.error ? { error: statusInfo.error } : {}),
          });
        }
      } else if (Array.isArray(mcpData?.servers)) {
        for (const srv of mcpData.servers) {
          if (srv?.name) mcp.push(srv);
        }
      }

      const currentRef = readData?.settings?.model?.current;
      const currentModel =
        currentRef?.providerId && currentRef?.modelId
          ? `${currentRef.providerId}/${currentRef.modelId}`
          : models[0]?.value || null;

      return {
        models,
        efforts,
        permissionModes: ZCODE_PERMISSION_MODES,
        permissionMode: presentation?.mode || readData?.settings?.mode || "build",
        currentModel,
        commands,
        skills,
        agents: [],
        mcp,
        account: null,
        agentId: agent.id,
        capabilities,
        loadedAt: Date.now(),
      };
    },

    async rename(nativeId, title, { cwd } = {}) {
      const folder = resolveFolder(cwd);
      const runtime = await getFolderRuntime(folder);
      const ack = await runtime.v4Command(nativeId, "renameSession", { title: String(title || "") });
      assertAckAccepted("renameSession", ack);
    },

    async remove(nativeId, { cwd } = {}) {
      const folder = resolveFolder(cwd);
      const runtime = await getFolderRuntime(folder);
      const ack = await runtime.v4Command(nativeId, "deleteSession", {}).catch(() => null);
      if (!ack) return;
      if (ack.status === "accepted" || ack.status === "duplicate" || ack.status === "noop") return;
      // Deleting an unmaterialized draft reports session-not-found; treat missing session as already deleted.
      const msg = `${ack.reasonCode || ""} ${ack.message || ""}`;
      if (/not[_ -]?found|sessionUnavailable|missing/i.test(msg)) return;
      assertAckAccepted("deleteSession", ack);
    },

    async fork(nativeId, { cwd, upToMessageId, title } = {}) {
      const folder = resolveFolder(cwd);
      const runtime = await getFolderRuntime(folder);

      const pickForkTarget = async () => {
        const snapshot = await runtime.readConversationSnapshot(nativeId);
        if (!snapshot) throw new Error(`Session not found: ${nativeId}`);
        let rows = [...(snapshot.rows?.window || [])];

        if (
          upToMessageId &&
          !rows.some((r) => r.entityId === upToMessageId || r.turnId === upToMessageId) &&
          typeof snapshot.rows?.firstRowId === "number" &&
          rows.length > 0 &&
          rows[0].rowId > snapshot.rows.firstRowId
        ) {
          let cursor = rows[0].rowId;
          while (cursor > snapshot.rows.firstRowId) {
            const page = await runtime
              .request("v4/conversation/rowsRange", {
                workspace: runtime.workspace,
                sessionId: nativeId,
                beforeRowId: cursor,
                limit: ROWS_RANGE_LIMIT,
              })
              .catch(() => null);
            if (!page?.rows?.length) break;
            rows = [...page.rows, ...rows];
            cursor = page.rows[0].rowId;
            if (rows.some((r) => r.entityId === upToMessageId || r.turnId === upToMessageId) || !page.hasMore) {
              break;
            }
          }
        }

        let target = null;
        if (upToMessageId) {
          const exact = rows.find(
            (r) => r.kind === "assistantText" && r.entityId === upToMessageId,
          );
          if (exact) {
            target = exact;
          } else {
            const byTurn = [...rows]
              .reverse()
              .find((r) => r.kind === "assistantText" && r.entityId && r.turnId === upToMessageId);
            if (byTurn) target = byTurn;
          }
        }
        if (!target) {
          target =
            [...rows].reverse().find((r) => r.kind === "assistantText" && r.entityId && r.actions?.canFork) ||
            [...rows].reverse().find((r) => r.kind === "assistantText" && r.entityId);
        }
        if (!target) throw new Error("No completed assistant reply available to fork from");
        return { snapshot, target: { rowId: target.rowId, entityId: target.entityId } };
      };

      const { snapshot, target } = await pickForkTarget();
      let baseRevision = snapshot.revision ?? 0;
      const baseLogEpoch = snapshot.logEpoch;
      let ack = null;
      const commandId = uuidv7();
      for (let attempt = 0; attempt < 4; attempt += 1) {
        ack = await runtime.v4Command(
          nativeId,
          "forkAssistant",
          { target },
          { commandId, baseRevision, baseLogEpoch },
        );
        if (ack.status !== "stale") break;
        baseRevision = ack.revisionAtDecision;
      }
      assertAckAccepted("forkAssistant", ack);
      const childSessionId = ack.result?.sessionId;
      if (!childSessionId) throw new Error("ZCode forkAssistant returned no child sessionId");

      if (store?.patchSessionMeta) {
        await store.patchSessionMeta(childSessionId, {
          agentId: agent.id,
          nativeId: childSessionId,
        });
      }
      if (title) {
        await driver.rename(childSessionId, title, { cwd: folder }).catch(() => {});
      }
      return { sessionId: childSessionId };
    },

    async test() {
      let command;
      try {
        command = resolveExecutable();
      } catch (error) {
        return { ok: false, error: error.message };
      }
      const args = Array.isArray(agent?.args) && agent.args.length ? agent.args : ["app-server", "--stdio"];
      const env = agent?.env || agentEnv(config || {}, agent || {});
      let version;
      if ((args[0] === "app-server" || args[0] === "agent-server") && !/\.(cmd|bat)$/i.test(command)) {
        version = await new Promise((resolvePromise) => {
          execFile(
            command,
            ["--version"],
            { env, timeout: 10_000, windowsHide: true, encoding: "utf8" },
            (err, stdout) => {
              resolvePromise(!err ? String(stdout || "").trim().split("\n")[0] || undefined : undefined);
            },
          );
        });
      }
      try {
        const runtime = await getFolderRuntime(config?.defaultCwd || process.cwd());
        const caps = await runtime.ready;
        if (!version && typeof caps?.version === "string") version = caps.version;
        return { ok: true, ...(version ? { version } : {}) };
      } catch (error) {
        return { ok: false, error: error.message || String(error) };
      }
    },

    async shutdown() {
      const active = [...runtimes.values()];
      runtimes.clear();
      await Promise.allSettled(active.map((rt) => rt.shutdown()));
    },
  };

  return driver;
}
