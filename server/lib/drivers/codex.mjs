// Codex driver: drives `codex app-server` over NDJSON JSON-RPC (without `"jsonrpc"`), one child
// process per configured Codex agent (started on first use, stopped after `agentIdleMinutes` idle).
// See the "Codex" section of docs/DRIVERS.md.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { agentEnv } from "../config.mjs";
import { AgentSession } from "./agent-session.mjs";
import { METHOD_NOT_FOUND, RpcError, createRpc } from "./rpc.mjs";
import * as sdk from "./sdk-shape.mjs";

const CLIENT_INFO = Object.freeze({
  name: "any_agent_gui",
  title: "Any Agent GUI",
  version: "0.10.0",
});

export const CODEX_PERMISSION_MODES = Object.freeze([
  { id: "read-only", label: "Read only", description: "Read files only; ask before untrusted actions" },
  { id: "ask", label: "Ask", description: "Workspace write sandbox; ask before commands and edits" },
  { id: "auto", label: "Auto", description: "Workspace write sandbox; ask only when escalation is requested" },
  { id: "full", label: "Full access", description: "No approvals and no filesystem sandbox" },
]);

export const CODEX_UNSANDBOXED_PERMISSION_MODES = Object.freeze([
  { id: "ask", label: "Ask", description: "Ask before commands and edits (sandbox unavailable on this host)" },
  { id: "auto", label: "Auto", description: "Ask only when escalation is requested (sandbox unavailable on this host)" },
  { id: "full", label: "Full access", description: "No approvals and no filesystem sandbox" },
]);

const DEFAULT_DENY_MESSAGES = new Set([
  "The user denied this action.",
  "کاربر با این کار مخالفت کرد.",
]);

const BARE_KEY_RE = /^[A-Za-z0-9_-]+$/;

// ---- TOML profile reader & encoder ------------------------------------------------

export function encodeTomlValue(value) {
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`Cannot TOML-encode non-finite number: ${value}`);
    return String(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(encodeTomlValue).join(",")}]`;
  throw new Error(`Unsupported TOML value type: ${typeof value}`);
}

function formatTomlKey(segments) {
  return segments.map((seg) => (BARE_KEY_RE.test(seg) ? seg : JSON.stringify(seg))).join(".");
}

/**
 * Parse the TOML subset used by Codex `<profile>.config.toml` files:
 * comments (`#`), `[table]` and `[table.sub]` headers, dotted keys (bare or quoted),
 * strings (basic `"..."` / `"""..."""` and literal `'...'` / `'''...'''`), numbers,
 * booleans, arrays of those, and inline tables `{ k = v }`.
 */
export function parseProfileToml(text) {
  const src = String(text ?? "");
  let pos = 0;

  const fail = (msg) => {
    const line = src.slice(0, pos).split("\n").length;
    throw new Error(`TOML parse error at line ${line}: ${msg}`);
  };

  const skipInlineSpace = () => {
    while (pos < src.length && (src[pos] === " " || src[pos] === "\t")) pos += 1;
  };

  const skipComment = () => {
    if (src[pos] === "#") {
      while (pos < src.length && src[pos] !== "\n") pos += 1;
    }
  };

  const skipSpaceAndComments = () => {
    while (pos < src.length) {
      const ch = src[pos];
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        pos += 1;
      } else if (ch === "#") {
        skipComment();
      } else {
        break;
      }
    }
  };

  const expectLineEnd = () => {
    skipInlineSpace();
    skipComment();
    if (pos >= src.length) return;
    if (src[pos] === "\r") pos += 1;
    if (pos < src.length && src[pos] !== "\n") fail(`unexpected trailing token "${src[pos]}"`);
    if (src[pos] === "\n") pos += 1;
  };

  const readBasicString = (multiline) => {
    let out = "";
    if (multiline && src[pos] === "\r" && src[pos + 1] === "\n") pos += 2;
    else if (multiline && src[pos] === "\n") pos += 1;
    while (pos < src.length) {
      if (multiline && src.startsWith('"""', pos)) {
        let quotes = 0;
        while (src[pos + quotes] === '"' && quotes < 5) quotes += 1;
        out += '"'.repeat(quotes - 3);
        pos += quotes;
        return out;
      }
      const ch = src[pos];
      if (!multiline && ch === '"') {
        pos += 1;
        return out;
      }
      if (!multiline && (ch === "\n" || ch === "\r")) fail("unterminated string");
      if (ch === "\\") {
        pos += 1;
        if (multiline && (src[pos] === " " || src[pos] === "\t" || src[pos] === "\r" || src[pos] === "\n")) {
          while (pos < src.length && (src[pos] === " " || src[pos] === "\t" || src[pos] === "\r" || src[pos] === "\n")) pos += 1;
          continue;
        }
        const esc = src[pos++];
        switch (esc) {
          case '"': out += '"'; break;
          case "\\": out += "\\"; break;
          case "b": out += "\b"; break;
          case "f": out += "\f"; break;
          case "n": out += "\n"; break;
          case "r": out += "\r"; break;
          case "t": out += "\t"; break;
          case "u":
          case "U": {
            const len = esc === "u" ? 4 : 8;
            const hex = src.slice(pos, pos + len);
            if (hex.length !== len || !/^[0-9A-Fa-f]+$/.test(hex)) fail(`invalid unicode escape \\${esc}${hex}`);
            pos += len;
            out += String.fromCodePoint(Number.parseInt(hex, 16));
            break;
          }
          default:
            fail(`unknown escape \\${esc}`);
        }
        continue;
      }
      out += ch;
      pos += 1;
    }
    fail("unterminated string");
  };

  const readLiteralString = (multiline) => {
    if (multiline && src[pos] === "\r" && src[pos + 1] === "\n") pos += 2;
    else if (multiline && src[pos] === "\n") pos += 1;
    const start = pos;
    while (pos < src.length) {
      if (multiline && src.startsWith("'''", pos)) {
        const val = src.slice(start, pos);
        pos += 3;
        return val;
      }
      if (!multiline && src[pos] === "'") {
        const val = src.slice(start, pos);
        pos += 1;
        return val;
      }
      if (!multiline && (src[pos] === "\n" || src[pos] === "\r")) fail("unterminated literal string");
      pos += 1;
    }
    fail("unterminated literal string");
  };

  const readKeySegment = () => {
    skipInlineSpace();
    if (src[pos] === '"') {
      if (src.startsWith('"""', pos)) fail("multiline string is not allowed in key");
      pos += 1;
      return readBasicString(false);
    }
    if (src[pos] === "'") {
      if (src.startsWith("'''", pos)) fail("multiline string is not allowed in key");
      pos += 1;
      return readLiteralString(false);
    }
    const start = pos;
    while (pos < src.length && /[A-Za-z0-9_-]/.test(src[pos])) pos += 1;
    if (pos === start) fail("expected key");
    return src.slice(start, pos);
  };

  const readKeyPath = () => {
    const parts = [readKeySegment()];
    while (pos < src.length) {
      skipInlineSpace();
      if (src[pos] !== ".") break;
      pos += 1;
      parts.push(readKeySegment());
    }
    return parts;
  };

  const setPath = (root, pathSegments, val) => {
    let cur = root;
    for (let i = 0; i < pathSegments.length - 1; i += 1) {
      const seg = pathSegments[i];
      if (!Object.hasOwn(cur, seg)) {
        cur[seg] = Object.create(null);
      } else if (!cur[seg] || typeof cur[seg] !== "object" || Array.isArray(cur[seg])) {
        fail(`cannot redefine "${pathSegments.slice(0, i + 1).join(".")}" as a table`);
      }
      cur = cur[seg];
    }
    const leaf = pathSegments[pathSegments.length - 1];
    if (Object.hasOwn(cur, leaf)) fail(`duplicate key "${pathSegments.join(".")}"`);
    cur[leaf] = val;
  };

  const ensureTable = (root, pathSegments) => {
    let cur = root;
    for (let i = 0; i < pathSegments.length; i += 1) {
      const seg = pathSegments[i];
      if (!Object.hasOwn(cur, seg)) {
        cur[seg] = Object.create(null);
      } else if (!cur[seg] || typeof cur[seg] !== "object" || Array.isArray(cur[seg])) {
        fail(`cannot redefine "${pathSegments.slice(0, i + 1).join(".")}" as a table`);
      }
      cur = cur[seg];
    }
    return cur;
  };

  const readValue = () => {
    skipInlineSpace();
    if (pos >= src.length) fail("expected value");
    if (src.startsWith('"""', pos)) {
      pos += 3;
      return readBasicString(true);
    }
    if (src[pos] === '"') {
      pos += 1;
      return readBasicString(false);
    }
    if (src.startsWith("'''", pos)) {
      pos += 3;
      return readLiteralString(true);
    }
    if (src[pos] === "'") {
      pos += 1;
      return readLiteralString(false);
    }
    if (src[pos] === "[") {
      pos += 1;
      const arr = [];
      while (pos < src.length) {
        skipSpaceAndComments();
        if (src[pos] === "]") {
          pos += 1;
          return arr;
        }
        arr.push(readValue());
        skipSpaceAndComments();
        if (src[pos] === ",") {
          pos += 1;
          continue;
        }
        if (src[pos] === "]") {
          pos += 1;
          return arr;
        }
        fail("expected ',' or ']' in array");
      }
      fail("unterminated array");
    }
    if (src[pos] === "{") {
      pos += 1;
      const tbl = Object.create(null);
      while (pos < src.length) {
        skipInlineSpace();
        if (src[pos] === "}") {
          pos += 1;
          return tbl;
        }
        const keyPath = readKeyPath();
        skipInlineSpace();
        if (src[pos] !== "=") fail("expected '=' in inline table");
        pos += 1;
        setPath(tbl, keyPath, readValue());
        skipInlineSpace();
        if (src[pos] === ",") {
          pos += 1;
          continue;
        }
        if (src[pos] === "}") {
          pos += 1;
          return tbl;
        }
        fail("expected ',' or '}' in inline table");
      }
      fail("unterminated inline table");
    }

    const start = pos;
    while (pos < src.length && !/[ \t\r\n#,\]}]/.test(src[pos])) pos += 1;
    const raw = src.slice(start, pos);
    if (!raw) fail("expected value");
    if (raw === "true") return true;
    if (raw === "false") return false;

    const cleaned = raw.replace(/_/g, "");
    if (/^[+-]?0x[0-9a-fA-F]+$/.test(cleaned)) {
      const sign = cleaned.startsWith("-") ? -1 : 1;
      return sign * Number.parseInt(cleaned.replace(/^[+-]?0x/, ""), 16);
    }
    if (/^[+-]?0o[0-7]+$/.test(cleaned)) {
      const sign = cleaned.startsWith("-") ? -1 : 1;
      return sign * Number.parseInt(cleaned.replace(/^[+-]?0o/, ""), 8);
    }
    if (/^[+-]?0b[01]+$/.test(cleaned)) {
      const sign = cleaned.startsWith("-") ? -1 : 1;
      return sign * Number.parseInt(cleaned.replace(/^[+-]?0b/, ""), 2);
    }
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(cleaned) && !/^_|_$|__/.test(raw)) {
      const num = Number(cleaned);
      if (Number.isFinite(num)) return num;
    }
    fail(`invalid value "${raw}"`);
  };

  const root = Object.create(null);
  let currentTable = [];

  while (pos < src.length) {
    skipSpaceAndComments();
    if (pos >= src.length) break;
    if (src[pos] === "[") {
      if (src[pos + 1] === "[") fail("array-of-tables [[...]] is not supported in profile config");
      pos += 1;
      currentTable = readKeyPath();
      skipInlineSpace();
      if (src[pos] !== "]") fail("expected ']' after table header");
      pos += 1;
      ensureTable(root, currentTable);
      expectLineEnd();
      continue;
    }
    const keyPath = readKeyPath();
    skipInlineSpace();
    if (src[pos] !== "=") fail("expected '=' after key");
    pos += 1;
    const val = readValue();
    setPath(root, [...currentTable, ...keyPath], val);
    expectLineEnd();
  }

  return JSON.parse(JSON.stringify(root));
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function flattenTomlPairs(obj, prefix = [], out = [], { skipTui = false } = {}) {
  for (const [rawKey, val] of Object.entries(obj || {})) {
    if (val === undefined || val === null) continue;
    // Keys in `options.config` may already be dotted (`"features.web_search": true`) or nested objects.
    const keyParts = prefix.length === 0 && rawKey.includes(".") && rawKey.split(".").every((s) => BARE_KEY_RE.test(s))
      ? rawKey.split(".")
      : [...prefix, rawKey];
    if (skipTui && keyParts[0] === "tui") continue;
    if (isPlainObject(val)) {
      flattenTomlPairs(val, keyParts, out, { skipTui });
    } else {
      out.push([formatTomlKey(keyParts), encodeTomlValue(val)]);
    }
  }
  return out;
}

export function resolveCodexHome(env = {}, homeDir = homedir()) {
  if (env.CODEX_HOME && String(env.CODEX_HOME).trim()) return resolve(String(env.CODEX_HOME).trim());
  return join(homeDir, ".codex");
}

/** Build the full CLI argument list (`app-server` + flattened profile `-c` + `options.config` `-c`). */
export function buildCodexArgs(agent, env = {}, { home = homedir() } = {}) {
  const baseArgs = Array.isArray(agent?.args) && agent.args.length ? [...agent.args] : ["app-server"];
  const overrides = new Map();

  const profileName = typeof agent?.options?.profile === "string" ? agent.options.profile.trim() : "";
  if (profileName) {
    const codexHome = resolveCodexHome(env, home);
    const profilePath = join(codexHome, `${profileName}.config.toml`);
    let rawToml;
    try {
      rawToml = readFileSync(profilePath, "utf8");
    } catch (error) {
      throw new Error(`Cannot read Codex profile "${profileName}" (${profilePath}): ${error.message}`, { cause: error });
    }
    const parsed = parseProfileToml(rawToml);
    for (const [key, encoded] of flattenTomlPairs(parsed, [], [], { skipTui: true })) {
      overrides.set(key, encoded);
    }
  }

  const extraConfig = agent?.options?.config;
  if (Array.isArray(extraConfig)) {
    for (const entry of extraConfig) {
      const str = String(entry || "").trim();
      if (!str) continue;
      const eq = str.indexOf("=");
      if (eq > 0) overrides.set(str.slice(0, eq).trim(), str.slice(eq + 1).trim());
    }
  } else if (isPlainObject(extraConfig)) {
    for (const [key, encoded] of flattenTomlPairs(extraConfig, [], [], { skipTui: true })) {
      overrides.set(key, encoded);
    }
  }

  const out = [...baseArgs];
  for (const [key, encoded] of overrides) {
    out.push("-c", `${key}=${encoded}`);
  }
  return out;
}

// ---- cross-platform child spawning (including Windows .cmd / .bat shims) ----------

function escapeWinCmdArg(arg) {
  let s = String(arg ?? "");
  s = s.replace(/(\\*)"/g, '$1$1\\"');
  s = s.replace(/(\\*)$/, "$1$1");
  s = `"${s}"`;
  return s.replace(/([()%!^"<>&|])/g, "^$1");
}

function resolveWindowsShimScript(cmdFile) {
  const dir = dirname(cmdFile);
  const directCodex = join(dir, "node_modules", "@openai", "codex", "bin", "codex.js");
  if (existsSync(directCodex)) return directCodex;
  try {
    const body = readFileSync(cmdFile, "utf8");
    const match = /"%~?dp0%?\\([^"]+\.(?:m?js|cjs))"/i.exec(body);
    if (match) {
      const candidate = resolve(dir, match[1]);
      if (existsSync(candidate)) return candidate;
    }
  } catch { /* fall back to cmd.exe */ }
  return null;
}

function spawnCodexProcess(command, args, { cwd, env }) {
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(command)) {
    const jsEntry = resolveWindowsShimScript(command);
    if (jsEntry) {
      return spawn(process.execPath, [jsEntry, ...args], {
        cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    }
    const comspec = env?.ComSpec || process.env.ComSpec || "cmd.exe";
    const line = [escapeWinCmdArg(command), ...args.map(escapeWinCmdArg)].join(" ");
    return spawn(comspec, ["/d", "/s", "/c", `"${line}"`], {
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

// ---- permission presets & sandbox policy helpers ----------------------------------

function resolvePreset(mode, sandboxBroken) {
  const normalized = !mode || mode === "default" ? "ask" : String(mode);
  if (normalized === "read-only" && !sandboxBroken) {
    return { id: "read-only", approvalPolicy: "untrusted", sandbox: "read-only" };
  }
  if (normalized === "read-only" && sandboxBroken) {
    return { id: "ask", approvalPolicy: "untrusted", sandbox: "danger-full-access" };
  }
  if (normalized === "ask") {
    return { id: "ask", approvalPolicy: "untrusted", sandbox: sandboxBroken ? "danger-full-access" : "workspace-write" };
  }
  if (normalized === "auto" || normalized === "acceptEdits") {
    return { id: "auto", approvalPolicy: "on-request", sandbox: sandboxBroken ? "danger-full-access" : "workspace-write" };
  }
  if (normalized === "full" || normalized === "bypassPermissions") {
    return { id: "full", approvalPolicy: "never", sandbox: "danger-full-access" };
  }
  throw new Error(`Unknown Codex permission mode: ${mode}`);
}

function sandboxPolicyObject(sandboxMode) {
  switch (sandboxMode) {
    case "read-only":
      return { type: "readOnly", networkAccess: false };
    case "workspace-write":
      return {
        type: "workspaceWrite",
        writableRoots: [],
        networkAccess: false,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      };
    case "danger-full-access":
    default:
      return { type: "dangerFullAccess" };
  }
}

// ---- item & event translation (shared by live turns and history) ------------------

function unwrapShellCommand(rawCommand) {
  const cmd = String(rawCommand || "").trim();
  const match = /^(?:\/[\w./-]+\/)?(?:zsh|bash|sh|dash)\s+-(?:l?c)\s+([\s\S]+)$/.exec(cmd);
  if (!match) return cmd;
  const body = match[1].trim();
  if (body.length >= 2 && body.startsWith("'") && body.endsWith("'")) {
    return body.slice(1, -1).replace(/'\\''/g, "'");
  }
  if (body.length >= 2 && body.startsWith('"') && body.endsWith('"')) {
    try {
      return JSON.parse(body);
    } catch {
      return body.slice(1, -1);
    }
  }
  return body;
}

export function extractDisplayCommand(item) {
  const actions = Array.isArray(item?.commandActions)
    ? item.commandActions.map((a) => (typeof a?.command === "string" ? a.command.trim() : "")).filter(Boolean)
    : [];
  if (actions.length === 1) return actions[0];
  if (actions.length > 1) {
    // When Codex parsed individual pipeline steps out of a shell line, prefer the unwrapped command if it preserves operators;
    // otherwise join the actions cleanly.
    const unwrapped = unwrapShellCommand(item?.command);
    if (unwrapped && actions.every((act) => unwrapped.includes(act))) return unwrapped;
    return actions.join(" && ");
  }
  return unwrapShellCommand(item?.command);
}

function mapCommandInput(item) {
  return { command: extractDisplayCommand(item) };
}

export function mapFileChangeItem(item) {
  const changes = Array.isArray(item?.changes) ? item.changes : [];
  if (changes.length === 1 && changes[0]?.kind?.type === "add") {
    return {
      name: "Write",
      input: {
        file_path: changes[0].path || "",
        content: changes[0].diff ?? "",
      },
    };
  }
  const files = changes.map((change) => {
    const rawKind = change?.kind?.type || "update";
    const movePath = change?.kind?.move_path || change?.kind?.movePath || null;
    if (rawKind === "add") {
      return { file_path: change?.path || "", kind: "add", content: change?.diff ?? "" };
    }
    if (rawKind === "delete") {
      return {
        file_path: change?.path || "",
        kind: "delete",
        ...(change?.diff ? { diff: change.diff } : {}),
      };
    }
    if (movePath) {
      return {
        file_path: change?.path || "",
        kind: "move",
        move_path: movePath,
        ...(change?.diff ? { diff: change.diff } : {}),
      };
    }
    return {
      file_path: change?.path || "",
      kind: "update",
      diff: change?.diff ?? "",
    };
  });
  return { name: "ApplyPatch", input: { files } };
}

function mapMcpArgs(args) {
  if (args && typeof args === "object" && !Array.isArray(args)) return args;
  if (args === null || args === undefined) return {};
  return { value: args };
}

function formatMcpResult(res) {
  if (!res || typeof res !== "object") return "";
  if (Array.isArray(res.content) && res.content.length) {
    if (res.content.length === 1 && res.content[0]?.type === "text") {
      return String(res.content[0].text ?? "");
    }
    return res.content;
  }
  if (res.structuredContent !== null && res.structuredContent !== undefined) {
    return typeof res.structuredContent === "string"
      ? res.structuredContent
      : JSON.stringify(res.structuredContent, null, 2);
  }
  return "";
}

export function mapWebSearchItem(item) {
  const action = item?.action || {};
  const type = action.type || "other";
  if (type === "openPage" || type === "open_page") {
    return {
      name: "WebFetch",
      input: { url: action.url || item?.query || "" },
    };
  }
  if (type === "findInPage" || type === "find_in_page") {
    const pattern = action.pattern || "";
    return {
      name: "WebFetch",
      input: {
        url: action.url || item?.query || "",
        ...(pattern ? { prompt: `Find in page: ${pattern}`, pattern } : {}),
      },
    };
  }
  const queries = Array.isArray(action.queries) && action.queries.length ? action.queries : null;
  const query = action.query || item?.query || (queries ? queries.join(", ") : "");
  return {
    name: "WebSearch",
    input: {
      query,
      ...(queries ? { queries } : {}),
    },
  };
}

function formatWebSearchResults(results) {
  if (!results) return "";
  if (typeof results === "string") return results;
  if (Array.isArray(results)) {
    return results
      .map((entry) => {
        if (typeof entry === "string") return entry;
        if (entry?.title && entry?.url) return `- [${entry.title}](${entry.url})${entry.snippet ? ` — ${entry.snippet}` : ""}`;
        return JSON.stringify(entry);
      })
      .join("\n");
  }
  return JSON.stringify(results, null, 2);
}

function mapPlanStep(step) {
  const rawStatus = String(step?.status || "pending");
  const status = rawStatus === "inProgress" || rawStatus === "in_progress"
    ? "in_progress"
    : rawStatus === "completed"
      ? "completed"
      : "pending";
  const content = String(step?.step || step?.content || "");
  return { content, status, activeForm: content };
}

function formatAgentPath(agentPath) {
  const raw = String(agentPath || "").trim();
  if (!raw) return "subagent";
  return raw.replace(/^\/root\//, "") || raw;
}

function formatDynamicToolName(item) {
  if (item?.namespace && item?.tool) return `${item.namespace}__${item.tool}`;
  return String(item?.tool || "DynamicTool");
}

function formatDynamicResult(contentItems) {
  if (!Array.isArray(contentItems) || !contentItems.length) return "";
  return contentItems
    .map((part) => (typeof part?.text === "string" ? part.text : JSON.stringify(part)))
    .join("\n");
}

function parseDataUrlImage(url) {
  const match = /^data:(image\/[A-Za-z0-9.+-]+);base64,([\s\S]+)$/.exec(String(url || ""));
  if (!match) return null;
  return { mediaType: match[1], data: match[2] };
}

function guessMediaTypeFromPath(filePath) {
  const lower = String(filePath || "").toLowerCase();
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  return "image/png";
}

function extractUserInputPartsSync(content) {
  const texts = [];
  const images = [];
  for (const part of Array.isArray(content) ? content : []) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "text" && typeof part.text === "string") {
      texts.push(part.text);
    } else if (part.type === "image" && typeof part.url === "string") {
      const parsed = parseDataUrlImage(part.url);
      if (parsed) images.push(parsed);
    }
  }
  return { text: texts.join("\n"), images };
}

async function extractUserInputPartsWithFiles(content) {
  const { text, images } = extractUserInputPartsSync(content);
  for (const part of Array.isArray(content) ? content : []) {
    if (part?.type === "localImage" && typeof part.path === "string") {
      try {
        const buf = await readFile(part.path);
        if (buf.length <= 5 * 1024 * 1024) {
          images.push({ mediaType: guessMediaTypeFromPath(part.path), data: buf.toString("base64") });
        }
      } catch { /* temporary image was already cleaned up */ }
    }
  }
  return { text, images };
}

function extractErrorHttpStatus(codexErrorInfo, fallbackText = "") {
  if (codexErrorInfo && typeof codexErrorInfo === "object") {
    for (const val of Object.values(codexErrorInfo)) {
      if (val && typeof val === "object" && typeof val.httpStatusCode === "number") {
        return val.httpStatusCode;
      }
    }
  }
  const match = /\b(?:status|HTTP)\s+(\d{3})\b/i.exec(String(fallbackText || ""));
  return match ? Number(match[1]) : null;
}

function toSdkUsage(breakdown) {
  if (!breakdown || typeof breakdown !== "object") {
    return { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  }
  const totalInput = Math.max(0, Number(breakdown.inputTokens) || 0);
  const cacheRead = Math.max(0, Number(breakdown.cachedInputTokens) || 0);
  const cacheWrite = Math.max(0, Number(breakdown.cacheWriteInputTokens) || 0);
  const uncachedInput = Math.max(0, totalInput - cacheRead - cacheWrite);
  const output = Math.max(0, Number(breakdown.outputTokens) || 0);
  return {
    input_tokens: uncachedInput,
    output_tokens: output,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
  };
}

function diffTokenBreakdown(currentTotal, baselineTotal) {
  if (!currentTotal) return null;
  if (!baselineTotal) return currentTotal;
  const inputTokens = (Number(currentTotal.inputTokens) || 0) - (Number(baselineTotal.inputTokens) || 0);
  const outputTokens = (Number(currentTotal.outputTokens) || 0) - (Number(baselineTotal.outputTokens) || 0);
  const cachedInputTokens = (Number(currentTotal.cachedInputTokens) || 0) - (Number(baselineTotal.cachedInputTokens) || 0);
  const cacheWriteInputTokens = (Number(currentTotal.cacheWriteInputTokens) || 0) - (Number(baselineTotal.cacheWriteInputTokens) || 0);
  if (inputTokens < 0 || outputTokens < 0) return currentTotal;
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens: Math.max(0, cachedInputTokens),
    cacheWriteInputTokens: Math.max(0, cacheWriteInputTokens),
  };
}

/**
 * Translates Codex turn items and notifications into SDK-shaped messages.
 * Shared verbatim between live turn streams (`stream: true`) and `history()` (`stream: false`).
 */
class TurnTranslator {
  constructor({
    turnId,
    sessionId = null,
    model = null,
    parentToolUseId = null,
    stream = true,
    emit,
    loadLocalImages = false,
  }) {
    this.turnId = turnId || randomUUID();
    this.sessionId = sessionId;
    this.model = model;
    this.parentToolUseId = parentToolUseId;
    this.stream = Boolean(stream);
    this.emit = emit;
    this.loadLocalImages = loadLocalImages;
    this.replySeq = 0;
    this.todoSeq = 0;
    this.retrySeq = 0;
    this.reply = null;
    this.items = new Map(); // itemId -> tracked item state
    this.subAgents = new Map(); // agentThreadId -> { toolUseId, description, lastText, completed, translator }
    this.denyReasons = new Map(); // itemId -> reason
    this.deniedItems = new Set();
    this.lastText = "";
    this.lastError = null;
    this.finished = false;
  }

  ensureReply() {
    if (!this.reply) {
      this.replySeq += 1;
      const id = this.replySeq === 1 ? `reply_${this.turnId}` : `reply_${this.turnId}_${this.replySeq}`;
      this.reply = sdk.createReply({
        id,
        model: this.model,
        sessionId: this.sessionId,
        parentToolUseId: this.parentToolUseId,
        stream: this.stream,
        emit: this.emit,
      });
    }
    return this.reply;
  }

  finishReply(opts) {
    if (!this.reply) return;
    const current = this.reply;
    this.reply = null;
    current.finish(opts);
  }

  noteDenied(itemId, reason = "") {
    if (!itemId) return;
    this.deniedItems.add(itemId);
    if (reason) this.denyReasons.set(itemId, reason);
  }

  findActiveMcpItemId(serverName) {
    for (const [id, entry] of this.items) {
      if (entry.item?.type === "mcpToolCall" && !entry.completed && (!serverName || entry.item.server === serverName)) {
        return id;
      }
    }
    return null;
  }

  #ensureState(item) {
    let state = this.items.get(item.id);
    if (!state) {
      state = {
        item,
        toolEmitted: false,
        completed: false,
        streamedText: "",
        hasReasoningDeltas: false,
        streamedOutput: "",
        planText: item.type === "plan" ? String(item.text ?? "") : "",
      };
      this.items.set(item.id, state);
    } else {
      state.item = item;
    }
    return state;
  }

  onItemStarted(item) {
    if (!item || typeof item !== "object" || !item.id) return;
    const state = this.#ensureState(item);
    switch (item.type) {
      case "userMessage":
        break;
      case "agentMessage":
        if (item.text) {
          state.streamedText = String(item.text);
          this.lastText = state.streamedText;
          this.ensureReply().text(state.streamedText);
        }
        break;
      case "reasoning":
        break;
      case "commandExecution":
        state.toolEmitted = true;
        this.ensureReply().toolUse(item.id, "Bash", mapCommandInput(item));
        break;
      case "fileChange": {
        const fc = mapFileChangeItem(item);
        state.toolEmitted = true;
        this.ensureReply().toolUse(item.id, fc.name, fc.input);
        break;
      }
      case "mcpToolCall":
        state.toolEmitted = true;
        this.ensureReply().toolUse(item.id, `mcp__${item.server}__${item.tool}`, mapMcpArgs(item.arguments));
        break;
      case "webSearch": {
        const ws = mapWebSearchItem(item);
        state.toolEmitted = true;
        this.ensureReply().toolUse(item.id, ws.name, ws.input);
        break;
      }
      case "plan":
        state.planText = String(item.text ?? "");
        state.toolEmitted = true;
        this.ensureReply().toolUse(item.id, "ExitPlanMode", { plan: state.planText });
        break;
      case "subAgentActivity":
        if (item.kind === "started" && item.agentThreadId && !this.subAgents.has(item.agentThreadId)) {
          const description = formatAgentPath(item.agentPath);
          state.toolEmitted = true;
          this.ensureReply().toolUse(item.id, "Task", {
            subagent_type: item.model || "codex",
            description,
          });
          this.subAgents.set(item.agentThreadId, {
            toolUseId: item.id,
            description,
            lastText: "",
            completed: false,
            translator: null,
          });
        }
        break;
      case "collabAgentToolCall":
        if (item.tool === "spawnAgent" && item.receiverThreadIds?.[0] && !this.subAgents.has(item.receiverThreadIds[0])) {
          const childId = item.receiverThreadIds[0];
          state.toolEmitted = true;
          this.ensureReply().toolUse(item.id, "Task", {
            subagent_type: item.model || "codex",
            description: "subagent",
            ...(item.prompt ? { prompt: item.prompt } : {}),
          });
          this.subAgents.set(childId, {
            toolUseId: item.id,
            description: "subagent",
            lastText: "",
            completed: false,
            translator: null,
          });
        }
        break;
      case "imageView":
        state.toolEmitted = true;
        this.ensureReply().toolUse(item.id, "Read", { file_path: item.path || "" });
        break;
      case "dynamicToolCall":
        state.toolEmitted = true;
        this.ensureReply().toolUse(item.id, formatDynamicToolName(item), mapMcpArgs(item.arguments));
        break;
      default:
        break;
    }
  }

  onAgentMessageDelta(itemId, delta) {
    if (!delta) return;
    const state = this.#ensureState(this.items.get(itemId)?.item || { id: itemId, type: "agentMessage" });
    const chunk = String(delta);
    state.streamedText += chunk;
    this.lastText = state.streamedText;
    this.ensureReply().text(chunk);
  }

  onReasoningSummaryPartAdded(itemId, summaryIndex) {
    const state = this.items.get(itemId);
    if (state && Number(summaryIndex) > 0 && state.hasReasoningDeltas) {
      this.ensureReply().thinking("\n\n");
    }
  }

  onReasoningSummaryDelta(itemId, delta) {
    if (!delta) return;
    const state = this.#ensureState(this.items.get(itemId)?.item || { id: itemId, type: "reasoning" });
    state.hasReasoningDeltas = true;
    this.ensureReply().thinking(String(delta));
  }

  onCommandOutputDelta(itemId, delta) {
    if (!delta) return;
    const state = this.items.get(itemId);
    if (!state) return;
    state.streamedOutput += String(delta);
    this.ensureReply().toolResult(itemId, state.streamedOutput, false);
  }

  onFileChangePatchUpdated(itemId, changes) {
    const state = this.items.get(itemId);
    const updated = { ...(state?.item || { id: itemId, type: "fileChange" }), changes };
    this.#ensureState(updated);
    const fc = mapFileChangeItem(updated);
    this.ensureReply().toolUse(itemId, fc.name, fc.input);
  }

  onPlanDelta(itemId, delta) {
    if (!delta) return;
    const state = this.#ensureState(this.items.get(itemId)?.item || { id: itemId, type: "plan", text: "" });
    state.planText += String(delta);
    this.ensureReply().toolUse(itemId, "ExitPlanMode", { plan: state.planText });
  }

  onPlanUpdated(params) {
    const plan = Array.isArray(params?.plan) ? params.plan : [];
    const todos = plan.map(mapPlanStep);
    const todoId = `todo_${this.turnId}_${++this.todoSeq}`;
    this.ensureReply().toolUse(todoId, "TodoWrite", { todos });
    this.ensureReply().toolResult(todoId, params?.explanation || "", false);
  }

  onErrorNotification(params) {
    const errObj = params?.error || {};
    if (params?.willRetry) {
      const msg = String(errObj.message || "");
      const ratio = /(\d+)\s*\/\s*(\d+)/.exec(msg);
      this.retrySeq += 1;
      const attempt = ratio ? Number(ratio[1]) : this.retrySeq;
      const maxRetries = ratio ? Number(ratio[2]) : null;
      const status = extractErrorHttpStatus(errObj.codexErrorInfo, errObj.additionalDetails || msg);
      const errorText = errObj.additionalDetails || msg || "Retrying request";
      this.emit({
        type: "system",
        subtype: "api_retry",
        uuid: randomUUID(),
        ...(this.sessionId ? { session_id: this.sessionId } : {}),
        attempt,
        max_retries: maxRetries,
        error_status: status,
        error: errorText,
      });
      return;
    }
    this.lastError = errObj;
  }

  onItemCompleted(item, { skipUserEcho = false, preloadedUser = null } = {}) {
    if (!item || typeof item !== "object" || !item.id) return;
    const state = this.#ensureState(item);
    state.completed = true;

    switch (item.type) {
      case "userMessage": {
        this.finishReply();
        if (!skipUserEcho && !this.parentToolUseId) {
          const { text, images } = preloadedUser || extractUserInputPartsSync(item.content);
          if (text || images.length) {
            this.emit(sdk.userMessage(text, {
              uuid: item.clientId || item.id,
              sessionId: this.sessionId,
              images,
              timestamp: item.startedAtMs ? new Date(item.startedAtMs).toISOString() : undefined,
            }));
          }
        }
        break;
      }
      case "reasoning": {
        if (!state.hasReasoningDeltas) {
          const summary = Array.isArray(item.summary) ? item.summary.filter(Boolean).join("\n\n") : "";
          if (summary) this.ensureReply().thinking(summary);
        }
        break;
      }
      case "agentMessage": {
        const full = String(item.text ?? "");
        if (full) this.lastText = full;
        if (!state.streamedText && full) {
          this.ensureReply().text(full);
        } else if (full.length > state.streamedText.length && full.startsWith(state.streamedText)) {
          this.ensureReply().text(full.slice(state.streamedText.length));
        }
        break;
      }
      case "commandExecution": {
        this.ensureReply().toolUse(item.id, "Bash", mapCommandInput(item));
        if (item.status === "declined" || this.deniedItems.has(item.id)) {
          this.ensureReply().toolDenied(item.id, this.denyReasons.get(item.id) || "");
        } else if (item.status === "failed" || (typeof item.exitCode === "number" && item.exitCode !== 0)) {
          const out = item.aggregatedOutput ?? (typeof item.exitCode === "number" ? `Command exited with code ${item.exitCode}` : "Command failed");
          this.ensureReply().toolResult(item.id, out, true);
        } else {
          // Replace any streamed outputDelta chunks with the authoritative aggregatedOutput.
          this.ensureReply().toolResult(item.id, item.aggregatedOutput ?? "", false);
        }
        break;
      }
      case "fileChange": {
        const fc = mapFileChangeItem(item);
        this.ensureReply().toolUse(item.id, fc.name, fc.input);
        if (item.status === "declined" || this.deniedItems.has(item.id)) {
          this.ensureReply().toolDenied(item.id, this.denyReasons.get(item.id) || "");
        } else if (item.status === "failed") {
          this.ensureReply().toolResult(item.id, "Patch failed", true);
        } else {
          this.ensureReply().toolResult(item.id, "", false);
        }
        break;
      }
      case "mcpToolCall": {
        this.ensureReply().toolUse(item.id, `mcp__${item.server}__${item.tool}`, mapMcpArgs(item.arguments));
        if (item.status === "declined" || this.deniedItems.has(item.id)) {
          this.ensureReply().toolDenied(item.id, this.denyReasons.get(item.id) || item.error?.message || "");
        } else if (item.status === "failed" || item.error) {
          this.ensureReply().toolResult(item.id, item.error?.message || "MCP tool call failed", true);
        } else {
          this.ensureReply().toolResult(item.id, formatMcpResult(item.result), false);
        }
        break;
      }
      case "webSearch": {
        const ws = mapWebSearchItem(item);
        this.ensureReply().toolUse(item.id, ws.name, ws.input);
        this.ensureReply().toolResult(item.id, formatWebSearchResults(item.results), false);
        break;
      }
      case "plan": {
        const planText = String(item.text ?? state.planText ?? "");
        this.ensureReply().toolUse(item.id, "ExitPlanMode", { plan: planText });
        this.ensureReply().toolResult(item.id, planText, false);
        break;
      }
      case "subAgentActivity": {
        if (item.kind === "started" && item.agentThreadId) {
          if (!this.subAgents.has(item.agentThreadId)) {
            const description = formatAgentPath(item.agentPath);
            this.ensureReply().toolUse(item.id, "Task", {
              subagent_type: item.model || "codex",
              description,
            });
            this.subAgents.set(item.agentThreadId, {
              toolUseId: item.id,
              description,
              lastText: "",
              completed: false,
              translator: null,
            });
          }
        } else if ((item.kind === "completed" || item.kind === "interrupted") && item.agentThreadId) {
          const sub = this.subAgents.get(item.agentThreadId);
          if (sub && !sub.completed) {
            sub.completed = true;
            if (sub.translator) {
              if (sub.translator.lastText) sub.lastText = sub.translator.lastText;
              sub.translator.finishReply();
            }
            this.ensureReply().toolResult(sub.toolUseId, sub.lastText || "", item.kind === "interrupted");
          }
        }
        break;
      }
      case "collabAgentToolCall": {
        if (item.tool === "spawnAgent" && item.receiverThreadIds?.[0] && !this.subAgents.has(item.receiverThreadIds[0])) {
          const childId = item.receiverThreadIds[0];
          this.ensureReply().toolUse(item.id, "Task", {
            subagent_type: item.model || "codex",
            description: "subagent",
            ...(item.prompt ? { prompt: item.prompt } : {}),
          });
          this.subAgents.set(childId, {
            toolUseId: item.id,
            description: "subagent",
            lastText: "",
            completed: false,
            translator: null,
          });
        }
        break;
      }
      case "imageView":
        if (!state.toolEmitted) this.ensureReply().toolUse(item.id, "Read", { file_path: item.path || "" });
        this.ensureReply().toolResult(item.id, item.path || "", false);
        break;
      case "dynamicToolCall": {
        if (!state.toolEmitted) {
          this.ensureReply().toolUse(item.id, formatDynamicToolName(item), mapMcpArgs(item.arguments));
        }
        const isErr = item.status === "failed" || item.success === false;
        this.ensureReply().toolResult(item.id, formatDynamicResult(item.contentItems), isErr);
        break;
      }
      case "contextCompaction":
        this.finishReply();
        this.emit({
          type: "system",
          subtype: "compact_boundary",
          uuid: item.id || randomUUID(),
          ...(this.sessionId ? { session_id: this.sessionId } : {}),
        });
        break;
      case "exitedReviewMode":
        if (item.review) this.ensureReply().text(String(item.review));
        break;
      default:
        break;
    }
  }

  async onItemCompletedHistory(item, { resolveChildItems = null } = {}) {
    if (!item || typeof item !== "object" || !item.id) return;
    const preloadedUser = item.type === "userMessage" && this.loadLocalImages && !this.parentToolUseId
      ? await extractUserInputPartsWithFiles(item.content)
      : null;
    this.onItemCompleted(item, { skipUserEcho: Boolean(this.parentToolUseId), preloadedUser });
    if (resolveChildItems && item.type === "subAgentActivity" && item.kind === "started" && item.agentThreadId) {
      const sub = this.subAgents.get(item.agentThreadId);
      if (sub) {
        const childText = await resolveChildItems(item.agentThreadId, sub.toolUseId);
        if (childText) sub.lastText = childText;
      }
    } else if (resolveChildItems && item.type === "collabAgentToolCall" && item.tool === "spawnAgent" && item.receiverThreadIds?.[0]) {
      const sub = this.subAgents.get(item.receiverThreadIds[0]);
      if (sub) {
        const childText = await resolveChildItems(item.receiverThreadIds[0], sub.toolUseId);
        if (childText) sub.lastText = childText;
      }
    }
  }

  finishTurn(turn, { usage = {} } = {}) {
    if (this.finished) return;
    this.finished = true;
    for (const sub of this.subAgents.values()) {
      if (!sub.completed) {
        sub.completed = true;
        if (sub.translator) {
          if (sub.translator.lastText) sub.lastText = sub.translator.lastText;
          sub.translator.finishReply();
        }
        const interrupted = turn?.status === "interrupted" || turn?.status === "failed";
        this.ensureReply().toolResult(sub.toolUseId, sub.lastText || "", interrupted);
      }
    }
    const status = turn?.status || "completed";
    const stopReason = status === "interrupted" ? "interrupted" : status === "failed" ? "error" : "end_turn";
    this.finishReply({ stopReason });
    if (this.parentToolUseId || status === "inProgress") return;
    const isError = status === "failed";
    const errObj = turn?.error || this.lastError;
    const errText = isError
      ? ([errObj?.message, errObj?.additionalDetails].filter(Boolean).join("\n") || "Turn failed")
      : undefined;
    this.emit(sdk.result({
      sessionId: this.sessionId,
      isError,
      subtype: isError ? "error_during_execution" : "success",
      durationMs: Number(turn?.durationMs) || 0,
      numTurns: 1,
      usage,
      stopReason,
      ...(errText !== undefined ? { result: errText } : {}),
    }));
  }
}

// ---- helpers for listing, MCP & timestamps ----------------------------------------

function toMs(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return n < 1e12 ? n * 1000 : n;
}

function threadToSessionInfo(thread, agentId) {
  if (!thread || !thread.id) return null;
  const customTitle = typeof thread.name === "string" && thread.name.trim() ? thread.name.trim() : undefined;
  const firstPrompt = typeof thread.preview === "string" ? thread.preview : "";
  const createdAt = toMs(thread.createdAt);
  const lastModified = toMs(thread.updatedAt ?? thread.recencyAt ?? thread.createdAt);
  const gitBranch = thread.gitInfo?.branch || undefined;
  return {
    sessionId: thread.id,
    agentId,
    ...(thread.cwd ? { cwd: thread.cwd } : {}),
    ...(customTitle ? { customTitle } : {}),
    firstPrompt,
    ...(lastModified !== undefined ? { lastModified } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(gitBranch ? { gitBranch } : {}),
  };
}

function mapMcpStatusEntry(entry) {
  const toolsObj = entry?.tools && typeof entry.tools === "object" && !Array.isArray(entry.tools) ? entry.tools : {};
  const tools = Object.values(toolsObj).map((tool) => ({
    name: tool?.name || "",
    description: tool?.description || "",
  })).filter((tool) => tool.name);

  let status = "pending";
  if (entry?.runtimeStatus === "authenticationRequired" || entry?.authStatus === "notLoggedIn") status = "needs-auth";
  else if (entry?.runtimeStatus === "failed" || entry?.toolsError) status = "failed";
  else if (entry?.runtimeStatus === "disabled") status = "disabled";
  else if (entry?.runtimeStatus === "starting") status = "pending";
  else if (entry?.runtimeStatus === "connected" || (!entry?.runtimeStatus && !entry?.toolsError && (entry?.serverInfo || tools.length))) {
    status = "connected";
  }

  return {
    name: entry?.name || "",
    status,
    scope: entry?.pluginId ? "plugin" : "user",
    ...(entry?.serverInfo ? { serverInfo: { name: entry.serverInfo.name || entry.name, version: entry.serverInfo.version || "" } } : {}),
    ...(entry?.toolsError ? { error: entry.toolsError } : {}),
    tools,
  };
}

function imageExtension(mediaType) {
  const sub = String(mediaType || "").split("/")[1] || "png";
  if (sub === "jpeg") return "jpg";
  if (sub === "svg+xml") return "svg";
  return sub.replace(/[^a-z0-9]/gi, "") || "png";
}

function extractCustomDenyReason(answer) {
  const msg = String(answer?.message || "").trim();
  if (!msg || DEFAULT_DENY_MESSAGES.has(msg)) return "";
  return msg;
}

// ---- driver factory ---------------------------------------------------------------

export function createDriver(agent, deps = {}) {
  const { config, store, manager } = deps;
  const homeDir = deps.home || config?.baseline?.HOME || config?.baseline?.USERPROFILE || homedir();

  let sandboxBroken = false;
  let currentRpc = null;
  let initPromise = null;
  let intentionalClose = false;
  let idleTimer = null;

  const liveSessions = new Set(); // CodexSession instances currently alive
  const sessionsByThread = new Map(); // nativeThreadId -> CodexSession
  const childThreads = new Map(); // childThreadId -> { parentSession, parentTurnId, toolUseId }
  const activeServerRequests = new Map(); // String(rpcReqId) -> { controller, session }

  const buildCapabilities = () =>
    Object.freeze({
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
      permissionModes: sandboxBroken ? CODEX_UNSANDBOXED_PERMISSION_MODES : CODEX_PERMISSION_MODES,
      approvals: "ask",
      alwaysAllow: "native",
      denyWithReason: true,
      askUser: true,
      planMode: false,
      subagents: true,
      todos: true,
      usage: true,
      contextUsage: true,
      rateLimits: false,
      cost: false,
      commands: false,
      mcpStatus: true,
      skills: true,
      claudeOnly: false,
    });

  let cachedCapabilities = buildCapabilities();

  const updateSandboxBroken = () => {
    if (sandboxBroken) return;
    sandboxBroken = true;
    cachedCapabilities = buildCapabilities();
    if (agent && typeof agent === "object") agent.capabilities = cachedCapabilities;
    for (const session of liveSessions) {
      manager?.emit?.("session.state", session.summary());
    }
  };

  const getIdleMs = () => {
    const optMs = Number(agent?.options?.idleMs);
    if (Number.isFinite(optMs) && optMs > 0) return optMs;
    if (Number.isFinite(deps.agents?.idleMs) && deps.agents.idleMs > 0) return deps.agents.idleMs;
    const mins = Number(config?.agentIdleMinutes);
    return (Number.isFinite(mins) && mins > 0 ? mins : 15) * 60_000;
  };

  const clearIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const stopProcess = async () => {
    clearIdleTimer();
    const rpc = currentRpc;
    currentRpc = null;
    initPromise = null;
    if (!rpc) return;
    intentionalClose = true;
    await rpc.close();
  };

  const touchIdle = () => {
    clearIdleTimer();
    if (!currentRpc && !initPromise) return;
    const ms = getIdleMs();
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (!currentRpc) return;
      if (liveSessions.size > 0 || currentRpc.pending.size > 0) {
        touchIdle();
        return;
      }
      stopProcess().catch(() => {});
    }, ms);
    idleTimer.unref?.();
  };

  const resolveEnv = () => agent?.env || agentEnv(config || {}, agent || {});
  const resolveBin = () => agent?.executable?.path || agent?.command || "codex";

  const steerReason = (rpc, threadId, turnId, session, reason) => {
    if (!reason || !threadId || !turnId || !rpc?.alive) return;
    session?.noteSteerEcho?.();
    setImmediate(() => {
      if (!rpc.alive) return;
      rpc.request("turn/steer", {
        threadId,
        expectedTurnId: turnId,
        input: [{ type: "text", text: reason, text_elements: [] }],
      }).catch(() => {});
    });
  };

  const resolveOwner = (threadId) => {
    if (!threadId) return null;
    const direct = sessionsByThread.get(threadId);
    if (direct) return { session: direct, child: null };
    const child = childThreads.get(threadId);
    if (child) return { session: child.parentSession, child };
    return null;
  };

  const handleServerRequest = async (rpc, method, params, reqId) => {
    touchIdle();
    const key = String(reqId);

    if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
      const owner = resolveOwner(params?.threadId);
      if (!owner?.session?.alive) return { decision: "cancel" };
      const { session, child } = owner;
      const translator = child ? session.getChildTranslator(params.threadId) : session.activeTurn;
      const tracked = translator?.items.get(params.itemId)?.item;

      let toolName;
      let input;
      if (method === "item/commandExecution/requestApproval") {
        toolName = "Bash";
        input = mapCommandInput(tracked || params);
      } else {
        const fc = mapFileChangeItem(tracked || { changes: [] });
        toolName = fc.name;
        input = fc.input;
      }

      const pendingId = randomUUID();
      const controller = new AbortController();
      const tracking = { controller, session, pendingId, resolvedExternally: false };
      activeServerRequests.set(key, tracking);
      let answer;
      try {
        answer = await session.requestPermission(toolName, input, {
          requestId: pendingId,
          toolUseID: params.itemId,
          ...(params.reason ? { decisionReason: params.reason } : {}),
          ...(params.networkApprovalContext?.host ? { decisionReason: `Network access: ${params.networkApprovalContext.host}` } : {}),
          ...(params.grantRoot ? { blockedPath: params.grantRoot } : {}),
          signal: controller.signal,
        });
      } finally {
        activeServerRequests.delete(key);
      }

      if (tracking.resolvedExternally || controller.signal.aborted) return { decision: "accept" };
      if (answer?.cancelled || answer?.behavior === "cancelled") {
        translator?.noteDenied(params.itemId);
        return { decision: "cancel" };
      }
      if (answer?.behavior === "allow") {
        if (Array.isArray(answer.updatedPermissions) && answer.updatedPermissions.length > 0) {
          return { decision: "acceptForSession" };
        }
        return { decision: "accept" };
      }
      const customReason = extractCustomDenyReason(answer);
      translator?.noteDenied(params.itemId, customReason);
      if (customReason) {
        steerReason(rpc, params.threadId, params.turnId || session.activeTurnId, session, customReason);
      }
      return { decision: "decline" };
    }

    if (method === "mcpServer/elicitation/request") {
      const owner = resolveOwner(params?.threadId);
      if (!owner?.session?.alive) return { action: "cancel", content: null, _meta: null };
      const { session, child } = owner;
      const translator = child ? session.getChildTranslator(params.threadId) : session.activeTurn;
      const toolUseID = translator?.findActiveMcpItemId(params.serverName) || undefined;

      const pendingId = randomUUID();
      const controller = new AbortController();
      const tracking = { controller, session, pendingId, resolvedExternally: false };
      activeServerRequests.set(key, tracking);
      let answer;
      try {
        answer = await session.requestElicitation(
          {
            serverName: params.serverName || "mcp",
            mode: params.mode || "form",
            message: params.message || params.description || "",
            ...(params.title ? { title: params.title } : {}),
            ...(params.url ? { url: params.url } : {}),
            ...(params.elicitationId ? { elicitationId: params.elicitationId } : {}),
            ...(params.requestedSchema ? { requestedSchema: params.requestedSchema } : {}),
            ...(params._meta ? { _meta: params._meta } : {}),
            ...(toolUseID ? { toolUseID } : {}),
          },
          { requestId: pendingId, signal: controller.signal },
        );
      } finally {
        activeServerRequests.delete(key);
      }

      if (tracking.resolvedExternally || controller.signal.aborted) return { action: "accept", content: null, _meta: null };
      if (answer?.cancelled || answer?.action === "cancel" || answer?.behavior === "cancelled") {
        if (toolUseID) translator?.noteDenied(toolUseID);
        return { action: "cancel", content: null, _meta: null };
      }
      if (answer?.action === "accept" || answer?.behavior === "allow") {
        const isForm = !params.mode || params.mode === "form" || params.mode === "openai/form" || params.mode === "openaiForm";
        const content = answer.content !== undefined ? answer.content : (isForm ? {} : null);
        const meta = answer._meta !== undefined
          ? answer._meta
          : (Array.isArray(answer.updatedPermissions) && answer.updatedPermissions.length ? { persist: "session" } : null);
        return { action: "accept", content, _meta: meta };
      }
      const customReason = extractCustomDenyReason(answer);
      if (toolUseID) translator?.noteDenied(toolUseID, customReason);
      if (customReason && params.turnId) {
        steerReason(rpc, params.threadId, params.turnId, session, customReason);
      }
      return { action: "decline", content: null, _meta: null };
    }

    if (method === "item/tool/requestUserInput") {
      const owner = resolveOwner(params?.threadId);
      if (!owner?.session?.alive) return { answers: {} };
      const { session, child } = owner;
      const translator = child
        ? session.ensureChildTranslator(params.threadId, params.turnId)
        : session.ensureActiveTurn(params.turnId);

      const rawQuestions = Array.isArray(params?.questions) ? params.questions : [];
      const questions = rawQuestions.map((q) => ({
        id: q.id,
        header: q.header || "",
        question: q.question || "",
        multiSelect: false,
        isOther: q.isOther !== false,
        options: Array.isArray(q.options)
          ? q.options.map((opt) => ({ label: opt.label || "", description: opt.description || "" }))
          : [],
      }));
      const input = { questions };
      const itemId = params.itemId || `ask_${randomUUID()}`;
      translator.ensureReply().toolUse(itemId, "AskUserQuestion", input);

      const pendingId = randomUUID();
      const controller = new AbortController();
      const tracking = { controller, session, pendingId, resolvedExternally: false };
      activeServerRequests.set(key, tracking);
      let answer;
      try {
        answer = await session.requestPermission("AskUserQuestion", input, {
          requestId: pendingId,
          toolUseID: itemId,
          suggestions: [],
          signal: controller.signal,
        });
      } finally {
        activeServerRequests.delete(key);
      }

      if (tracking.resolvedExternally || controller.signal.aborted || answer?.cancelled || answer?.behavior === "cancelled") {
        return { answers: {} };
      }
      if (answer?.behavior === "deny") {
        translator.ensureReply().toolDenied(itemId, extractCustomDenyReason(answer));
        return { answers: {} };
      }

      const given = answer?.updatedInput?.answers || answer?.answers || {};
      const rpcAnswers = {};
      const uiAnswers = {};
      const summaryLines = [];
      for (const q of rawQuestions) {
        const val = given[q.id] ?? given[q.question];
        let arr = [];
        if (Array.isArray(val?.answers)) arr = val.answers.map(String).filter(Boolean);
        else if (Array.isArray(val)) arr = val.map(String).filter(Boolean);
        else if (typeof val === "string" && val.trim()) arr = [val.trim()];
        if (arr.length) {
          rpcAnswers[q.id] = { answers: arr };
          uiAnswers[q.question] = arr.join(", ");
          summaryLines.push(`${q.question}: ${arr.join(", ")}`);
        }
      }

      const resultMsg = sdk.toolResult(itemId, summaryLines.join("\n"), false, {
        sessionId: session.id,
        parentToolUseId: translator.parentToolUseId,
      });
      resultMsg.tool_use_result = { answers: uiAnswers };
      translator.finishReply();
      session.emitMessage(resultMsg);
      return { answers: rpcAnswers };
    }

    const err = new Error(`Method not found: ${method}`);
    err.code = METHOD_NOT_FOUND;
    throw err;
  };

  const handleNotification = (method, params) => {
    touchIdle();
    if (method === "configWarning") {
      const text = `${params?.summary || ""}\n${params?.details || ""}`;
      if (/bubblewrap|\bbwrap\b|user\s+namespaces?/i.test(text)) {
        updateSandboxBroken();
      }
      return;
    }

    if (method === "serverRequest/resolved") {
      if (params?.requestId !== undefined && params?.requestId !== null) {
        const entry = activeServerRequests.get(String(params.requestId));
        if (entry) {
          activeServerRequests.delete(String(params.requestId));
          entry.resolvedExternally = true;
          if (entry.session?.pending?.has(entry.pendingId)) {
            entry.session.respond(entry.pendingId, { behavior: "external" });
          } else {
            entry.controller.abort();
          }
        }
      }
      return;
    }

    const threadId = params?.threadId || params?.thread?.id;
    if (!threadId) return;
    const owner = resolveOwner(threadId);
    if (!owner) return;

    if (owner.child) {
      owner.session.onChildNotification(threadId, owner.child, method, params);
    } else {
      owner.session.onThreadNotification(method, params);
    }
  };

  const ensureRpc = async () => {
    touchIdle();
    if (currentRpc?.alive && !initPromise) return currentRpc;
    if (initPromise) return initPromise;

    const startRun = (async () => {
      const env = resolveEnv();
      const bin = resolveBin();
      const args = buildCodexArgs(agent, env, { home: homeDir });
      intentionalClose = false;

      const child = spawnCodexProcess(bin, args, {
        cwd: config?.defaultCwd || process.cwd(),
        env,
      });

      let rpc;
      rpc = createRpc({
        child,
        jsonrpc: false,
        onNotification: (method, params) => handleNotification(method, params),
        onRequest: (method, params, id) => handleServerRequest(rpc, method, params, id),
      });

      rpc.on("stderr", (line) => {
        for (const session of liveSessions) session.pushStderr(line);
      });

      rpc.on("exit", (info) => {
        const wasCurrent = currentRpc === rpc;
        if (wasCurrent) {
          currentRpc = null;
          initPromise = null;
          clearIdleTimer();
        }
        for (const [reqKey, entry] of activeServerRequests) {
          activeServerRequests.delete(reqKey);
          entry.controller.abort();
        }
        if (wasCurrent && !intentionalClose) {
          const detail = info?.error?.message
            || `Codex app-server exited unexpectedly (${info?.signal ? `signal ${info.signal}` : `code ${info?.code ?? "unknown"}`})`;
          const err = new Error(detail);
          for (const session of [...liveSessions]) {
            for (const line of rpc.stderr.slice(-20)) {
              if (!session.stderr.includes(line)) session.pushStderr(line);
            }
            session.handleProcessExit(err);
          }
        }
      });

      currentRpc = rpc;
      try {
        await rpc.request("initialize", {
          clientInfo: CLIENT_INFO,
          capabilities: { experimentalApi: true },
        });
        rpc.notify("initialized");
        // Yield briefly so any startup `configWarning` flushed alongside `initialize` is processed first.
        await new Promise((r) => setTimeout(r, 15));
        touchIdle();
        return rpc;
      } catch (error) {
        if (currentRpc === rpc) currentRpc = null;
        intentionalClose = true;
        await rpc.close().catch(() => {});
        throw error;
      } finally {
        if (initPromise === startRun) initPromise = null;
      }
    })();

    initPromise = startRun;
    return startRun;
  };

  const rpcRequest = async (method, params, opts) => {
    const rpc = await ensureRpc();
    touchIdle();
    try {
      return await rpc.request(method, params, opts);
    } finally {
      touchIdle();
    }
  };

  // ---- session class --------------------------------------------------------------

  class CodexSession extends AgentSession {
    constructor(mgr, meta) {
      super(mgr, meta, { agent, store });
      this.activeTurnId = null;
      this.activeTurn = null;
      this.turnBaselineTotal = null;
      this.latestTokenUsage = null;
      this.totalDurationMs = 0;
      this.pendingUserEchoes = 0;
      this.threadPromise = null;
      this.tempDirs = new Set();
    }

    get capabilities() {
      return cachedCapabilities;
    }

    effectiveMode() {
      const wanted = this.meta.permissionMode && this.meta.permissionMode !== "default"
        ? this.meta.permissionMode
        : "ask";
      if (wanted === "read-only" && sandboxBroken) return "ask";
      return wanted;
    }

    effectiveModel() {
      if (this.meta.model && this.meta.model !== "default") return this.meta.model;
      return this.init?.model || null;
    }

    effectiveEffort() {
      return this.meta.effort || null;
    }

    noteSteerEcho() {
      this.pendingUserEchoes += 1;
    }

    async onStart() {
      const rpc = await ensureRpc();
      for (const line of rpc.stderr.slice(-20)) this.pushStderr(line);
      liveSessions.add(this);

      if (this.nativeId) {
        sessionsByThread.set(this.nativeId, this);
        const preset = resolvePreset(this.effectiveMode(), sandboxBroken);
        const model = this.meta.model && this.meta.model !== "default" ? this.meta.model : undefined;
        const effort = this.effectiveEffort();
        const res = await rpcRequest("thread/resume", {
          threadId: this.nativeId,
          excludeTurns: true,
          ...(this.cwd ? { cwd: this.cwd } : {}),
          approvalPolicy: preset.approvalPolicy,
          sandbox: preset.sandbox,
          ...(model ? { model } : {}),
          ...(effort ? { config: { model_reasoning_effort: effort } } : {}),
        });
        const resolvedModel = model || res?.model || res?.thread?.model || null;
        const resolvedEffort = effort || res?.reasoningEffort || res?.thread?.reasoningEffort || null;
        const initMsg = sdk.init({
          sessionId: this.id,
          model: resolvedModel,
          permissionMode: preset.id,
        });
        if (resolvedEffort) initMsg.effort = resolvedEffort;
        this.emitMessage(initMsg);
        if (res?.thread?.status?.type === "active") {
          const waiting = Array.isArray(res.thread.status.activeFlags) && res.thread.status.activeFlags.length > 0;
          this.setState(waiting ? "requires_action" : "running");
        }
        return;
      }

      // Draft session: thread/start happens on the first user message so unused drafts leave no empty rollouts.
      const preset = resolvePreset(this.effectiveMode(), sandboxBroken);
      const initMsg = sdk.init({
        sessionId: this.id,
        model: this.meta.model && this.meta.model !== "default" ? this.meta.model : null,
        permissionMode: preset.id,
      });
      if (this.meta.effort) initMsg.effort = this.meta.effort;
      this.emitMessage(initMsg);
    }

    async ensureThread() {
      if (this.nativeId) {
        sessionsByThread.set(this.nativeId, this);
        return this.nativeId;
      }
      if (this.threadPromise) return this.threadPromise;
      const run = (async () => {
        const preset = resolvePreset(this.effectiveMode(), sandboxBroken);
        const model = this.meta.model && this.meta.model !== "default" ? this.meta.model : undefined;
        const effort = this.effectiveEffort();
        const res = await rpcRequest("thread/start", {
          cwd: this.cwd,
          approvalPolicy: preset.approvalPolicy,
          sandbox: preset.sandbox,
          ...(model ? { model } : {}),
          ...(effort ? { config: { model_reasoning_effort: effort } } : {}),
        });
        const threadId = res?.thread?.id;
        if (!threadId) throw new Error("Codex thread/start returned no thread id");
        sessionsByThread.set(threadId, this);
        await this.setNativeId(threadId);
        const resolvedModel = model || res?.model || res?.thread?.model || null;
        if (resolvedModel && (!this.init?.model || this.init.model === "default")) {
          const initMsg = sdk.init({
            sessionId: this.id,
            model: resolvedModel,
            permissionMode: preset.id,
          });
          if (effort || res?.reasoningEffort) initMsg.effort = effort || res?.reasoningEffort;
          this.emitMessage(initMsg);
        }
        if (this.meta.title) {
          rpcRequest("thread/name/set", { threadId, name: this.meta.title }).catch(() => {});
        }
        return threadId;
      })();
      this.threadPromise = run.finally(() => {
        if (this.threadPromise === run) this.threadPromise = null;
      });
      return this.threadPromise;
    }

    async #writeTempAttachments(images, files) {
      const paths = [];
      const pdfNotes = [];
      if (!images.length && !files.some((f) => f.kind === "pdf")) return { paths, pdfNotes, dir: null };
      const dir = await mkdtemp(join(tmpdir(), "any-agent-gui-codex-"));
      this.tempDirs.add(dir);
      for (let i = 0; i < images.length; i += 1) {
        const img = images[i];
        const ext = imageExtension(img.mediaType);
        const filePath = join(dir, `image-${i + 1}-${randomUUID().slice(0, 8)}.${ext}`);
        await writeFile(filePath, Buffer.from(String(img.data || ""), "base64"), { mode: 0o600 });
        paths.push(filePath);
      }
      for (let i = 0; i < files.length; i += 1) {
        const f = files[i];
        if (f.kind !== "pdf") continue;
        const safeName = String(f.name || `document-${i + 1}.pdf`).replace(/[^A-Za-z0-9._-]/g, "_");
        const filePath = join(dir, safeName);
        await writeFile(filePath, Buffer.from(String(f.data || ""), "base64"), { mode: 0o600 });
        pdfNotes.push(`<file name="${f.name}" path="${filePath}" />`);
      }
      return { paths, pdfNotes, dir };
    }

    async #cleanupTempDirs() {
      const dirs = [...this.tempDirs];
      this.tempDirs.clear();
      await Promise.allSettled(dirs.map((d) => rm(d, { recursive: true, force: true })));
    }

    ensureActiveTurn(turnId) {
      if (this.activeTurn && (!turnId || this.activeTurn.turnId === turnId)) return this.activeTurn;
      const id = turnId || this.activeTurnId || randomUUID();
      this.activeTurnId = id;
      this.turnBaselineTotal = this.latestTokenUsage?.total ? { ...this.latestTokenUsage.total } : null;
      this.activeTurn = new TurnTranslator({
        turnId: id,
        sessionId: this.id,
        model: this.effectiveModel(),
        stream: true,
        emit: (msg) => this.emitMessage(msg),
      });
      return this.activeTurn;
    }

    getChildTranslator(childThreadId) {
      const sub = this.activeTurn?.subAgents.get(childThreadId);
      return sub?.translator || null;
    }

    ensureChildTranslator(childThreadId, childTurnId) {
      const sub = this.activeTurn?.subAgents.get(childThreadId);
      if (!sub) return null;
      if (!sub.translator) {
        sub.translator = new TurnTranslator({
          turnId: childTurnId || `sub_${childThreadId}`,
          sessionId: this.id,
          model: this.effectiveModel(),
          parentToolUseId: sub.toolUseId,
          stream: false,
          emit: (msg) => this.emitMessage(msg),
        });
      }
      return sub.translator;
    }

    async onSend({ text, images = [], files = [], uuid }) {
      const threadId = await this.ensureThread();
      const { paths, pdfNotes, dir } = await this.#writeTempAttachments(images, files);
      const combinedText = [...pdfNotes, text].filter(Boolean).join("\n\n");
      const input = [];
      if (combinedText || !paths.length) {
        input.push({ type: "text", text: combinedText, text_elements: [] });
      }
      for (const imgPath of paths) {
        input.push({ type: "localImage", path: imgPath });
      }

      this.pendingUserEchoes += 1;
      try {
        if (this.activeTurnId) {
          try {
            await rpcRequest("turn/steer", {
              threadId,
              expectedTurnId: this.activeTurnId,
              input,
            });
            return;
          } catch (error) {
            // If the previous turn completed right before `turn/steer` arrived, start a fresh turn instead.
            if (this.activeTurnId) throw error;
          }
        }

        const preset = resolvePreset(this.effectiveMode(), sandboxBroken);
        const model = this.meta.model && this.meta.model !== "default" ? this.meta.model : undefined;
        const effort = this.effectiveEffort() || undefined;
        const res = await rpcRequest("turn/start", {
          threadId,
          clientUserMessageId: uuid,
          input,
          approvalPolicy: preset.approvalPolicy,
          sandboxPolicy: sandboxPolicyObject(preset.sandbox),
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
        });
        if (res?.turn?.id && !this.activeTurnId) {
          this.ensureActiveTurn(res.turn.id);
        }
      } catch (error) {
        this.pendingUserEchoes = Math.max(0, this.pendingUserEchoes - 1);
        if (dir) {
          this.tempDirs.delete(dir);
          await rm(dir, { recursive: true, force: true }).catch(() => {});
        }
        throw error;
      }
    }

    async onInterrupt() {
      if (!this.nativeId || !this.activeTurnId) return null;
      const turnId = this.activeTurnId;
      try {
        return await rpcRequest("turn/interrupt", { threadId: this.nativeId, turnId });
      } catch {
        return null;
      }
    }

    async onControl(op, args = {}) {
      touchIdle();
      switch (op) {
        case "setModel":
          return { ok: true };
        case "setEffort":
          return { ok: true };
        case "setPermissionMode":
          resolvePreset(args.mode, sandboxBroken);
          return { ok: true };
        case "models": {
          const cat = await driver.catalog({ cwd: this.cwd });
          return cat.models;
        }
        case "context": {
          const last = this.latestTokenUsage?.last;
          const used = Math.max(0, Number(last?.totalTokens) || 0);
          const max = Math.max(0, Number(this.latestTokenUsage?.modelContextWindow) || 0);
          const percentage = max > 0 ? Math.min(100, Math.round((used / max) * 1000) / 10) : 0;
          return {
            totalTokens: used,
            maxTokens: max,
            percentage,
            model: this.effectiveModel() || "",
            categories: [
              { id: "messages", name: "Messages", kind: "used", tokens: used },
              ...(max > used ? [{ id: "free_space", name: "Free space", kind: "free", tokens: max - used }] : []),
            ],
            ...(last ? { apiUsage: toSdkUsage(last) } : {}),
          };
        }
        case "usage": {
          const tot = this.latestTokenUsage?.total;
          const modelName = this.effectiveModel() || "codex";
          return {
            session: {
              total_cost_usd: null,
              total_api_duration_ms: this.totalDurationMs,
              total_lines_added: 0,
              total_lines_removed: 0,
              model_usage: tot ? { [modelName]: { ...toSdkUsage(tot), cost_usd: null } } : {},
            },
            rate_limits: null,
          };
        }
        default:
          return super.onControl(op, args);
      }
    }

    onThreadNotification(method, params) {
      switch (method) {
        case "turn/started": {
          const turnId = params?.turn?.id;
          if (turnId) {
            if (!this.activeTurn || this.activeTurn.turnId !== turnId) {
              this.ensureActiveTurn(turnId);
            }
            if (this.state === "idle") this.setState("running");
          }
          break;
        }
        case "item/started": {
          const item = params?.item;
          if (!item) break;
          const translator = this.ensureActiveTurn(params?.turnId);
          translator.onItemStarted(item);
          if (item.type === "subAgentActivity" && item.kind === "started" && item.agentThreadId) {
            childThreads.set(item.agentThreadId, {
              parentSession: this,
              parentTurnId: translator.turnId,
              toolUseId: item.id,
            });
            this.agentTasks += 1;
            this.manager?.emit?.("session.state", this.summary());
          } else if (item.type === "collabAgentToolCall" && item.tool === "spawnAgent" && item.receiverThreadIds?.[0]) {
            const cid = item.receiverThreadIds[0];
            if (!childThreads.has(cid)) {
              childThreads.set(cid, {
                parentSession: this,
                parentTurnId: translator.turnId,
                toolUseId: item.id,
              });
              this.agentTasks += 1;
              this.manager?.emit?.("session.state", this.summary());
            }
          }
          break;
        }
        case "item/agentMessage/delta":
          this.ensureActiveTurn(params?.turnId).onAgentMessageDelta(params?.itemId, params?.delta);
          break;
        case "item/reasoning/summaryPartAdded":
          this.ensureActiveTurn(params?.turnId).onReasoningSummaryPartAdded(params?.itemId, params?.summaryIndex);
          break;
        case "item/reasoning/summaryTextDelta":
          this.ensureActiveTurn(params?.turnId).onReasoningSummaryDelta(params?.itemId, params?.delta);
          break;
        case "item/commandExecution/outputDelta":
          this.ensureActiveTurn(params?.turnId).onCommandOutputDelta(params?.itemId, params?.delta);
          break;
        case "item/fileChange/patchUpdated":
          this.ensureActiveTurn(params?.turnId).onFileChangePatchUpdated(params?.itemId, params?.changes);
          break;
        case "item/plan/delta":
          this.ensureActiveTurn(params?.turnId).onPlanDelta(params?.itemId, params?.delta);
          break;
        case "turn/plan/updated":
          this.ensureActiveTurn(params?.turnId).onPlanUpdated(params);
          break;
        case "item/completed": {
          const item = params?.item;
          if (!item) break;
          const translator = this.ensureActiveTurn(params?.turnId);
          let skipUserEcho = false;
          if (item.type === "userMessage" && this.pendingUserEchoes > 0) {
            this.pendingUserEchoes -= 1;
            skipUserEcho = true;
          }
          if (item.type === "subAgentActivity" && (item.kind === "completed" || item.kind === "interrupted") && item.agentThreadId) {
            if (childThreads.delete(item.agentThreadId)) {
              this.agentTasks = Math.max(0, this.agentTasks - 1);
              this.manager?.emit?.("session.state", this.summary());
            }
          }
          translator.onItemCompleted(item, { skipUserEcho });
          break;
        }
        case "thread/tokenUsage/updated":
          if (params?.tokenUsage) {
            this.latestTokenUsage = params.tokenUsage;
          }
          break;
        case "error":
          if (this.activeTurn || params?.turnId) {
            this.ensureActiveTurn(params?.turnId).onErrorNotification(params);
          } else if (!params?.willRetry && params?.error?.message) {
            this.emitMessage(sdk.error("stream", params.error.message, this.stderr.slice(-20)));
          }
          break;
        case "thread/name/updated":
          if (typeof params?.threadName === "string" && params.threadName.trim()) {
            this.meta.title = params.threadName.trim();
            this.manager?.emit?.("sessions.changed");
          }
          break;
        case "turn/completed": {
          const turn = params?.turn || { id: params?.turnId, status: "completed" };
          const translator = this.activeTurn || this.ensureActiveTurn(turn.id);
          const turnBreakdown = diffTokenBreakdown(this.latestTokenUsage?.total, this.turnBaselineTotal)
            || this.latestTokenUsage?.last;
          const usage = toSdkUsage(turnBreakdown);
          this.totalDurationMs += Number(turn.durationMs) || 0;
          this.activeTurn = null;
          this.activeTurnId = null;
          this.turnBaselineTotal = null;
          this.pendingUserEchoes = 0;
          this.cancelAllPending("turn completed");
          for (const [cid, info] of childThreads) {
            if (info.parentSession === this) childThreads.delete(cid);
          }
          if (this.agentTasks !== 0) {
            this.agentTasks = 0;
            this.manager?.emit?.("session.state", this.summary());
          }
          translator.finishTurn(turn, { usage });
          if (this.state !== "idle" && this.state !== "closed") this.setState("idle");
          this.#cleanupTempDirs().catch(() => {});
          break;
        }
        default:
          break;
      }
    }

    onChildNotification(childThreadId, _childMeta, method, params) {
      const translator = this.ensureChildTranslator(childThreadId, params?.turnId || params?.turn?.id);
      if (!translator) return;
      switch (method) {
        case "item/started":
          translator.onItemStarted(params?.item);
          break;
        case "item/agentMessage/delta":
          translator.onAgentMessageDelta(params?.itemId, params?.delta);
          break;
        case "item/reasoning/summaryPartAdded":
          translator.onReasoningSummaryPartAdded(params?.itemId, params?.summaryIndex);
          break;
        case "item/reasoning/summaryTextDelta":
          translator.onReasoningSummaryDelta(params?.itemId, params?.delta);
          break;
        case "item/commandExecution/outputDelta":
          translator.onCommandOutputDelta(params?.itemId, params?.delta);
          break;
        case "item/fileChange/patchUpdated":
          translator.onFileChangePatchUpdated(params?.itemId, params?.changes);
          break;
        case "item/plan/delta":
          translator.onPlanDelta(params?.itemId, params?.delta);
          break;
        case "turn/plan/updated":
          translator.onPlanUpdated(params);
          break;
        case "item/completed":
          translator.onItemCompleted(params?.item, { skipUserEcho: true });
          break;
        case "turn/completed": {
          const sub = this.activeTurn?.subAgents.get(childThreadId);
          if (sub && translator.lastText) sub.lastText = translator.lastText;
          translator.finishReply();
          break;
        }
        default:
          break;
      }
    }

    async onClose() {
      liveSessions.delete(this);
      if (this.nativeId && sessionsByThread.get(this.nativeId) === this) {
        sessionsByThread.delete(this.nativeId);
      }
      for (const [cid, info] of childThreads) {
        if (info.parentSession === this) childThreads.delete(cid);
      }
      this.activeTurn = null;
      this.activeTurnId = null;
      this.pendingUserEchoes = 0;
      await this.#cleanupTempDirs();
      if (this.nativeId && currentRpc?.alive && !intentionalClose) {
        currentRpc.request("thread/unsubscribe", { threadId: this.nativeId }, { timeout: 2_000 }).catch(() => {});
      }
      touchIdle();
    }
  }

  // ---- history pagination & translation -------------------------------------------

  async function fetchThreadTurns(threadId) {
    const turns = [];
    let cursor = null;
    while (true) {
      let res;
      try {
        res = await rpcRequest("thread/turns/list", {
          threadId,
          itemsView: "notLoaded",
          sortDirection: "asc",
          limit: 100,
          ...(cursor ? { cursor } : {}),
        });
      } catch (error) {
        if (error instanceof RpcError && error.code === METHOD_NOT_FOUND) return [];
        throw error;
      }
      const page = Array.isArray(res?.data) ? res.data : [];
      turns.push(...page);
      if (!res?.nextCursor || res.nextCursor === cursor || !page.length) break;
      cursor = res.nextCursor;
    }
    return turns;
  }

  async function fetchThreadItems(threadId) {
    const entries = [];
    let cursor = null;
    while (true) {
      let res;
      try {
        res = await rpcRequest("thread/items/list", {
          threadId,
          sortDirection: "asc",
          limit: 200,
          ...(cursor ? { cursor } : {}),
        });
      } catch (error) {
        if (error instanceof RpcError && error.code === METHOD_NOT_FOUND) return [];
        throw error;
      }
      const page = Array.isArray(res?.data) ? res.data : [];
      entries.push(...page);
      if (!res?.nextCursor || res.nextCursor === cursor || !page.length) break;
      cursor = res.nextCursor;
    }
    return entries;
  }

  // ---- driver object --------------------------------------------------------------

  const driver = {
    get capabilities() {
      return cachedCapabilities;
    },

    createSession(mgr, meta) {
      return new CodexSession(mgr, meta);
    },

    async listSessions({ cwd, limit = 300 } = {}) {
      const targetLimit = Math.max(1, Number(limit) || 300);
      const threads = [];
      let cursor = null;
      while (threads.length < targetLimit) {
        const pageSize = Math.min(targetLimit - threads.length, 100);
        const res = await rpcRequest("thread/list", {
          ...(cwd ? { cwd } : {}),
          modelProviders: [],
          sourceKinds: ["cli", "vscode", "exec"],
          sortKey: "updated_at",
          limit: pageSize,
          ...(cursor ? { cursor } : {}),
        });
        const page = Array.isArray(res?.data) ? res.data : [];
        for (const thread of page) {
          if (cwd && thread?.cwd && thread.cwd !== cwd && resolve(thread.cwd) !== resolve(cwd)) continue;
          threads.push(thread);
          if (threads.length >= targetLimit) break;
        }
        if (!res?.nextCursor || res.nextCursor === cursor || !page.length) break;
        cursor = res.nextCursor;
      }
      return threads.map((t) => threadToSessionInfo(t, agent.id)).filter(Boolean);
    },

    async history(nativeId) {
      if (!nativeId) return [];
      const publicId = deps.agents?.publicId ? deps.agents.publicId(agent.id, nativeId) : nativeId;
      const [turns, entries, threadRes] = await Promise.all([
        fetchThreadTurns(nativeId),
        fetchThreadItems(nativeId),
        rpcRequest("thread/read", { threadId: nativeId }).catch(() => null),
      ]);
      if (!turns.length && !entries.length) return [];

      const model = threadRes?.thread?.model || null;
      const turnById = new Map(turns.map((t) => [t.id, t]));
      const itemsByTurn = new Map();
      const orderedTurnIds = [];
      for (const turn of turns) {
        if (turn?.id && !itemsByTurn.has(turn.id)) {
          itemsByTurn.set(turn.id, []);
          orderedTurnIds.push(turn.id);
        }
      }
      for (const entry of entries) {
        const tId = entry?.turnId || "turn_unknown";
        if (!itemsByTurn.has(tId)) {
          itemsByTurn.set(tId, []);
          orderedTurnIds.push(tId);
        }
        if (entry?.item) itemsByTurn.get(tId).push(entry.item);
      }

      const out = [];
      const resolveChildItems = async (childThreadId, parentToolUseId) => {
        const childEntries = await fetchThreadItems(childThreadId).catch(() => []);
        if (!childEntries.length) return "";
        const childTranslator = new TurnTranslator({
          turnId: `sub_${childThreadId}`,
          sessionId: publicId,
          model,
          parentToolUseId,
          stream: false,
          emit: (msg) => out.push(msg),
          loadLocalImages: true,
        });
        for (const childEntry of childEntries) {
          if (childEntry?.item) {
            await childTranslator.onItemCompletedHistory(childEntry.item);
          }
        }
        childTranslator.finishReply();
        return childTranslator.lastText;
      };

      for (const turnId of orderedTurnIds) {
        const turn = turnById.get(turnId) || { id: turnId, status: "completed", durationMs: 0 };
        const turnItems = itemsByTurn.get(turnId) || [];
        const translator = new TurnTranslator({
          turnId,
          sessionId: publicId,
          model,
          stream: false,
          emit: (msg) => out.push(msg),
          loadLocalImages: true,
        });
        for (const item of turnItems) {
          await translator.onItemCompletedHistory(item, { resolveChildItems });
        }
        translator.finishTurn(turn);
      }
      return out;
    },

    async info(nativeId) {
      if (!nativeId) return null;
      try {
        const res = await rpcRequest("thread/read", { threadId: nativeId });
        return threadToSessionInfo(res?.thread, agent.id);
      } catch {
        return null;
      }
    },

    async catalog({ cwd, force = false } = {}) {
      await ensureRpc();

      const fetchAllModels = async () => {
        const all = [];
        let cursor = null;
        while (true) {
          const res = await rpcRequest("model/list", {
            limit: 200,
            ...(cursor ? { cursor } : {}),
          });
          const page = Array.isArray(res?.data) ? res.data : [];
          all.push(...page);
          if (!res?.nextCursor || res.nextCursor === cursor || !page.length) break;
          cursor = res.nextCursor;
        }
        return all;
      };

      const fetchAllMcp = async () => {
        const all = [];
        let cursor = null;
        while (true) {
          const res = await rpcRequest("mcpServerStatus/list", {
            ...(cursor ? { cursor } : {}),
          });
          const page = Array.isArray(res?.data) ? res.data : [];
          all.push(...page);
          if (!res?.nextCursor || res.nextCursor === cursor || !page.length) break;
          cursor = res.nextCursor;
        }
        return all;
      };

      const [modelsRes, skillsRes, mcpRes, accountRes] = await Promise.allSettled([
        fetchAllModels(),
        rpcRequest("skills/list", {
          ...(cwd ? { cwds: [cwd] } : {}),
          ...(force ? { forceReload: true } : {}),
        }),
        fetchAllMcp(),
        rpcRequest("account/read", {}),
      ]);

      const rawModels = modelsRes.status === "fulfilled" ? modelsRes.value : [];
      const visibleModels = rawModels.filter((m) => !m?.hidden);
      const chosenModels = visibleModels.length ? visibleModels : rawModels;
      const effortMap = new Map();

      const models = chosenModels.map((m) => {
        const rawEfforts = Array.isArray(m?.supportedReasoningEfforts) ? m.supportedReasoningEfforts : [];
        const effortLevels = [];
        for (const entry of rawEfforts) {
          const id = typeof entry === "string" ? entry : entry?.reasoningEffort;
          if (!id) continue;
          effortLevels.push(id);
          if (!effortMap.has(id)) {
            effortMap.set(id, { id, description: (typeof entry === "object" && entry?.description) || "" });
          }
        }
        const value = m?.model || m?.id || "";
        return {
          value,
          id: m?.id || value,
          displayName: m?.displayName || value,
          description: m?.description || "",
          resolvedModel: value,
          isDefault: Boolean(m?.isDefault),
          supportsEffort: effortLevels.length > 0,
          supportedEffortLevels: effortLevels,
          supportedReasoningEfforts: rawEfforts,
          defaultReasoningEffort: m?.defaultReasoningEffort || null,
          inputModalities: Array.isArray(m?.inputModalities) ? m.inputModalities : [],
        };
      }).filter((m) => m.value);

      const skills = [];
      const seenSkills = new Set();
      if (skillsRes.status === "fulfilled") {
        for (const group of skillsRes.value?.data || []) {
          for (const skill of group?.skills || []) {
            const key = skill?.path || skill?.name;
            if (!key || seenSkills.has(key)) continue;
            seenSkills.add(key);
            skills.push({
              name: skill.name,
              displayName: skill.interface?.displayName || skill.name,
              description: skill.interface?.shortDescription || skill.shortDescription || skill.description || "",
              fullDescription: skill.description || "",
              defaultPrompt: skill.interface?.defaultPrompt || null,
              path: skill.path || null,
              scope: skill.scope || "user",
              enabled: skill.enabled !== false,
              pluginId: skill.pluginId || null,
            });
          }
        }
      }

      const mcp = mcpRes.status === "fulfilled"
        ? mcpRes.value.map(mapMcpStatusEntry).filter((s) => s.name)
        : [];

      let account = null;
      if (accountRes.status === "fulfilled" && accountRes.value?.account) {
        const acc = accountRes.value.account;
        account = {
          authMethod: acc.type || null,
          email: acc.email || null,
          subscriptionType: acc.planType || null,
          organization: acc.workspaceName || null,
        };
      }

      const caps = cachedCapabilities;
      return {
        models,
        efforts: [...effortMap.values()],
        permissionModes: caps.permissionModes,
        skills,
        commands: [],
        agents: [],
        mcp,
        account,
        capabilities: caps,
        loadedAt: Date.now(),
      };
    },

    async rename(nativeId, title) {
      await rpcRequest("thread/name/set", { threadId: nativeId, name: title });
    },

    async remove(nativeId) {
      await rpcRequest("thread/delete", { threadId: nativeId });
    },

    async fork(nativeId, { cwd, upToMessageId, title } = {}) {
      let lastTurnId;
      if (upToMessageId) {
        const entries = await fetchThreadItems(nativeId).catch(() => []);
        for (const entry of entries) {
          if (
            entry?.turnId === upToMessageId
            || entry?.item?.id === upToMessageId
            || entry?.item?.clientId === upToMessageId
          ) {
            lastTurnId = entry.turnId;
            break;
          }
        }
      }
      const res = await rpcRequest("thread/fork", {
        threadId: nativeId,
        excludeTurns: true,
        ...(cwd ? { cwd } : {}),
        ...(lastTurnId ? { lastTurnId } : {}),
      });
      const forkedId = res?.thread?.id;
      if (!forkedId) throw new Error("Codex thread/fork returned no thread id");
      if (title) {
        await rpcRequest("thread/name/set", { threadId: forkedId, name: title }).catch(() => {});
      }
      rpcRequest("thread/unsubscribe", { threadId: forkedId }).catch(() => {});
      return { sessionId: forkedId };
    },

    async test() {
      const env = resolveEnv();
      const bin = resolveBin();
      let args;
      try {
        args = buildCodexArgs(agent, env, { home: homeDir });
      } catch (error) {
        return { ok: false, error: error.message };
      }

      const runOnce = (cliArgs) =>
        new Promise((resolvePromise) => {
          let child;
          try {
            child = spawnCodexProcess(bin, cliArgs, { cwd: config?.defaultCwd || process.cwd(), env });
          } catch (error) {
            resolvePromise({ ok: false, stdout: "", stderr: error.message });
            return;
          }
          let stdout = "";
          let stderr = "";
          const timer = setTimeout(() => {
            try { child.kill("SIGTERM"); } catch { /* ignore */ }
          }, 15_000);
          timer.unref?.();
          child.stdout?.on("data", (c) => { stdout += String(c); });
          child.stderr?.on("data", (c) => { stderr += String(c); });
          child.once("error", (err) => {
            clearTimeout(timer);
            resolvePromise({ ok: false, stdout, stderr: err.message });
          });
          child.once("exit", (code) => {
            clearTimeout(timer);
            resolvePromise({ ok: code === 0, stdout: stdout.trim(), stderr: stderr.trim() });
          });
        });

      const probe = await runOnce([...args, "--print-startup-config"]);
      if (probe.ok && probe.stdout) {
        try {
          const firstJsonLine = probe.stdout.split("\n").map((l) => l.trim()).find((l) => l.startsWith("{"));
          const parsed = firstJsonLine ? JSON.parse(firstJsonLine) : null;
          if (parsed?.appServerVersion) {
            return { ok: true, path: bin, version: `codex ${parsed.appServerVersion}` };
          }
        } catch { /* fall through to --version */ }
      }
      const ver = await runOnce(["--version"]);
      if (ver.ok) {
        return { ok: true, path: bin, version: ver.stdout.split("\n")[0] || "codex" };
      }
      return { ok: false, error: probe.stderr || ver.stderr || `Could not run ${bin}` };
    },

    async shutdown() {
      clearIdleTimer();
      for (const session of [...liveSessions]) {
        session.close();
      }
      await stopProcess();
    },
  };

  return driver;
}
