// Configuration: file + CLI flags + environment, and "profiles" (which Claude Code executable to run and with
// what environment). A profile is how Any Agent GUI is pointed at a gateway, a wrapper script or another
// Claude Code installation. See docs/CONFIGURATION.md.
import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { trackClaude } from "./claude-processes.mjs";

export const APP_NAME = "Any Agent GUI";

export const DEFAULT_SYSTEM_PROMPT =
  "Reply in the language the user writes in. Keep code, shell commands, file paths and identifiers unchanged, in their original left-to-right form. Use clear, well-structured Markdown.";

/** JSON with // and /* *\/ comments and trailing commas. */
export function parseJsonc(text) {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (ch === "\\") out += text[++i] ?? "";
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      out += "\n";
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 1;
    } else out += ch;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

/** ${VAR} and ${VAR:-fallback} from `env`; a leading ~ expands to the home directory. */
export function interpolate(value, env, { home = true } = {}) {
  if (typeof value !== "string") return value;
  const homeDir = typeof home === "string" ? home : homedir();
  let out = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, name, fallback) => env[name] ?? fallback ?? "");
  if (home && (out === "~" || out.startsWith("~/") || out.startsWith("~\\"))) out = join(homeDir, out.slice(1));
  return out;
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) { args._.push(arg); continue; }
    const [key, inline] = arg.slice(2).split("=");
    const flag = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (inline !== undefined) args[flag] = inline;
    else if (argv[i + 1] && !argv[i + 1].startsWith("--") && !["open", "app", "tray", "help", "version"].includes(flag)) args[flag] = argv[++i];
    else args[flag] = true;
  }
  return args;
}

function findConfigFile(args, env, { home, cwd }) {
  const candidates = [args.config, env.ANY_AGENT_GUI_CONFIG, resolve(cwd, "any-agent-gui.config.json"), join(home, ".any-agent-gui", "config.json")].filter(Boolean);
  return candidates.find((path) => existsSync(path)) || null;
}

/** Locate an executable the SDK or a driver can spawn. Returns { path, source, problem? }. */
export function resolveCommand(command, env = process.env, { shims = false } = {}) {
  const win = process.platform === "win32";
  const exts = win ? (shims ? [".exe", ".cmd", ".bat", ""] : [".exe"]) : [""];
  const wanted = command || "claude";
  const tryPath = (candidate) => {
    for (const ext of exts) {
      const full = candidate.toLowerCase().endsWith(ext) || !ext ? candidate : candidate + ext;
      try { if (statSync(full).isFile()) return full; } catch { /* keep looking */ }
    }
    return null;
  };
  if (isAbsolute(wanted) || /[\\/]/.test(wanted)) {
    const found = tryPath(resolve(wanted));
    if (found) return { path: found, source: command ? "config" : "path" };
    return { path: null, source: "config", problem: `Executable not found: ${wanted}` };
  }
  for (const dir of (env.PATH || env.Path || "").split(delimiter).filter(Boolean)) {
    const found = tryPath(join(dir, wanted));
    if (found) return { path: found, source: "path" };
    if (win) {
      // npm global installs expose claude.cmd; the real binary lives next to it.
      for (const shim of [".cmd", ".ps1", ""]) {
        if (!existsSync(join(dir, wanted + shim))) continue;
        const native = join(dir, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
        if (existsSync(native)) return { path: native, source: "path" };
      }
    }
  }
  if (!command) return { path: null, source: "bundled" }; // fall back to the binary shipped with the SDK
  return { path: null, source: "config", problem: `Command not found on PATH: ${wanted}` };
}

function normalizeProfile(name, raw, baseline, homeDir = homedir()) {
  const env = {};
  for (const [key, value] of Object.entries(raw.env || {})) env[key] = interpolate(String(value), baseline, { home: false });
  return {
    name,
    label: raw.label || name,
    description: raw.description || "",
    command: raw.command ? interpolate(raw.command, baseline, { home: homeDir }) : "",
    cli: raw.cli || raw.command || "claude",
    configDir: raw.configDir ? resolve(interpolate(raw.configDir, baseline, { home: homeDir })) : "",
    env,
    unset: Array.isArray(raw.unset) ? raw.unset : [],
    proxyBypass: Array.isArray(raw.proxyBypass) ? raw.proxyBypass : [],
  };
}

const AGENT_ID_RE = /^[A-Za-z0-9_-]+$/;

function normalizeAgent(id, raw, baseline, homeDir = homedir()) {
  const env = {};
  const rawEnv = raw.env && typeof raw.env === "object" && !Array.isArray(raw.env) ? raw.env : {};
  for (const [key, value] of Object.entries(rawEnv)) {
    const str = String(value);
    const expandHome = str === "~" || str.startsWith("~/") || str.startsWith("~\\");
    env[key] = interpolate(str, baseline, { home: expandHome ? homeDir : false });
  }
  return {
    id,
    driver: String(raw.driver || "").trim(),
    label: String(raw.label || id),
    description: String(raw.description || ""),
    command: raw.command ? interpolate(String(raw.command), baseline, { home: homeDir }) : "",
    args: Array.isArray(raw.args) ? raw.args.map((arg) => interpolate(String(arg), baseline, { home: homeDir })) : [],
    env,
    unset: Array.isArray(raw.unset) ? raw.unset.map(String) : [],
    options: raw.options && typeof raw.options === "object" && !Array.isArray(raw.options) ? { ...raw.options } : {},
  };
}

function normalizeAgents(hasAgentsKey, rawAgents, baseline, homeDir, warn) {
  if (!hasAgentsKey || rawAgents === undefined) return null;
  if (!rawAgents || typeof rawAgents !== "object" || Array.isArray(rawAgents)) {
    warn('[any-agent-gui] ignoring "agents" in config: expected an object');
    return {};
  }
  const out = {};
  for (const [id, raw] of Object.entries(rawAgents)) {
    if (id === "claude") {
      warn('[any-agent-gui] ignoring agent "claude" in config: id "claude" is reserved; configure Claude Code under "profiles"');
      continue;
    }
    if (!AGENT_ID_RE.test(id)) {
      warn(`[any-agent-gui] ignoring agent "${id}" in config: invalid agent id`);
      continue;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      const problem = "Invalid agent configuration: expected an object";
      warn(`[any-agent-gui] agent "${id}" in config: ${problem}`);
      out[id] = { id, driver: "", label: id, description: "", command: "", args: [], env: {}, unset: [], options: {}, problem };
      continue;
    }
    out[id] = normalizeAgent(id, raw, baseline, homeDir);
  }
  return out;
}

/** `home`, `cwd` and `warn` are injectable for tests. */
export function loadConfig({ argv = process.argv.slice(2), env = process.env, home = homedir(), cwd = process.cwd(), warn = console.warn } = {}) {
  const args = parseArgs(argv);
  const baseline = { ...env };
  const file = findConfigFile(args, env, { home, cwd });
  let raw = {};
  if (file) {
    try {
      raw = parseJsonc(readFileSync(file, "utf8"));
    } catch (error) {
      throw new Error(`Cannot read config ${file}: ${error.message}`, { cause: error });
    }
  }
  const rawProfiles = raw.profiles && Object.keys(raw.profiles).length ? raw.profiles : { default: { label: "Claude Code", ...(env.CLAUDE_BIN ? { command: env.CLAUDE_BIN } : {}) } };
  const profiles = Object.fromEntries(Object.entries(rawProfiles).map(([name, profile]) => [name, normalizeProfile(name, profile, baseline, home)]));
  const defaultProfile = Object.hasOwn(profiles, String(raw.defaultProfile)) ? raw.defaultProfile : Object.keys(profiles)[0];
  const agents = normalizeAgents(Object.hasOwn(raw, "agents"), raw.agents, baseline, home, warn);
  const defaultAgent = typeof raw.defaultAgent === "string" && raw.defaultAgent.trim() ? raw.defaultAgent.trim() : "claude";
  const idleMinutes = Number(raw.agentIdleMinutes);
  const agentIdleMinutes = Number.isFinite(idleMinutes) && idleMinutes > 0 ? idleMinutes : 15;
  const dataDir = resolve(interpolate(args.dataDir || env.ANY_AGENT_GUI_DATA_DIR || raw.dataDir || join(home, ".any-agent-gui"), baseline, { home }));
  return {
    file,
    baseline,
    port: Number(args.port || env.ANY_AGENT_GUI_PORT || raw.port || 4273),
    host: "127.0.0.1", // loopback only by design
    defaultCwd: resolve(interpolate(args.cwd || env.ANY_AGENT_GUI_CWD || raw.defaultCwd || home, baseline)),
    dataDir,
    workspaceRoot: raw.workspaceRoot ? resolve(interpolate(raw.workspaceRoot, baseline)) : env.ANY_AGENT_GUI_WORKSPACE_ROOT ? resolve(env.ANY_AGENT_GUI_WORKSPACE_ROOT) : "",
    systemPromptAppend: env.ANY_AGENT_GUI_SYSTEM_PROMPT ?? raw.systemPromptAppend ?? DEFAULT_SYSTEM_PROMPT,
    defaults: {
      model: raw.defaults?.model || "default",
      effort: raw.defaults?.effort || "",
      permissionMode: raw.defaults?.permissionMode || "default",
    },
    profiles,
    defaultProfile,
    agents,
    defaultAgent,
    agentIdleMinutes,
    // Give sessions the Claude-in-Chrome tools, which drive the Chrome that is already open (the Settings toggle wins).
    chrome: ["1", "true", "on", "yes"].includes(String(env.ANY_AGENT_GUI_CHROME ?? raw.chrome ?? false).toLowerCase()),
    // Tell Claude it can put visual deliverables in .wheelhouse/artifacts/ (shown in the Artifacts pane). The Settings toggle wins.
    artifacts: ["0", "false", "off", "no"].includes(String(env.ANY_AGENT_GUI_ARTIFACTS ?? raw.artifacts ?? true).toLowerCase()) ? false : true,
    // Where links clicked in the standalone window open: your default browser, or specifically Chrome.
    linkBrowser: raw.linkBrowser === "chrome" ? "chrome" : "default",
    // "Open in editor" on a file link: the editor's executable (empty = VS Code / Cursor where they are usually installed).
    editor: String(env.ANY_AGENT_GUI_EDITOR ?? raw.editor ?? "").trim(),
    // Name new sessions with a short model-written title after the first reply (one small extra request).
    autoTitle: !["0", "false", "off"].includes(String(env.ANY_AGENT_GUI_AUTO_TITLE ?? raw.autoTitle ?? true).toLowerCase()),
    tray: {
      enabled: Boolean(args.tray) || (raw.tray?.enabled ?? false),
      hotkey: raw.tray?.hotkey ?? "Ctrl+Alt+W",
      browserHotkey: raw.tray?.browserHotkey ?? "Ctrl+Alt+Shift+W",
    },
    open: Boolean(args.open),
    appWindow: Boolean(args.app),
    help: Boolean(args.help),
    version: Boolean(args.version),
    // filled by applyProfile():
    activeProfile: defaultProfile,
    claudeBin: undefined,
    claudeExecutable: { path: null, source: "bundled" },
  };
}

/** True when `name` is one of the configured profiles (not an Object.prototype key such as "constructor"). */
export const hasProfile = (config, name) => typeof name === "string" && Object.hasOwn(config.profiles, name);

/** Environment a profile runs with: the original process environment + the profile's changes. */
export function profileEnv(config, name) {
  if (!hasProfile(config, name)) throw new Error(`Unknown profile: ${name}`);
  const profile = config.profiles[name];
  const env = { ...config.baseline };
  for (const key of profile.unset) delete env[key];
  Object.assign(env, profile.env);
  if (profile.configDir) env.CLAUDE_CONFIG_DIR = profile.configDir;
  if (profile.proxyBypass.length) {
    const merged = [env.NO_PROXY || env.no_proxy, ...profile.proxyBypass].filter(Boolean).join(",");
    env.NO_PROXY = merged;
    env.no_proxy = merged;
  }
  return env;
}

/** Environment an agent process runs with: the original server environment + the agent's changes (never mutates process.env). */
export function agentEnv(config, agent) {
  const env = { ...(config.baseline || process.env) };
  for (const key of agent.unset || []) delete env[key];
  Object.assign(env, agent.env || {});
  return env;
}

/** Make `name` the active profile: process.env is reset to the baseline and the profile layered on top. */
export function applyProfile(config, name) {
  if (!hasProfile(config, name)) throw new Error(`Unknown profile: ${name}`);
  const next = profileEnv(config, name);
  for (const key of Object.keys(process.env)) if (!(key in next)) delete process.env[key];
  Object.assign(process.env, next);
  const executable = resolveCommand(config.profiles[name].command, next);
  config.activeProfile = name;
  config.claudeExecutable = executable;
  config.claudeBin = executable.path || undefined;
  return executable;
}

export function profileSummary(config) {
  return {
    active: config.activeProfile,
    configFile: config.file,
    profiles: Object.values(config.profiles).map((profile) => {
      const executable = profile.name === config.activeProfile ? config.claudeExecutable : resolveCommand(profile.command, profileEnv(config, profile.name));
      return {
        name: profile.name,
        label: profile.label,
        description: profile.description,
        command: profile.command || "claude",
        resolved: executable.path || (executable.source === "bundled" ? "(bundled with the SDK)" : ""),
        problem: executable.problem || "",
        cli: profile.cli,
        configDir: profile.configDir || profileEnv(config, profile.name).CLAUDE_CONFIG_DIR || "",
        envKeys: Object.keys(profile.env),
      };
    }),
  };
}

const run = (file, args, env, timeout = 20_000) =>
  new Promise((resolvePromise) => {
    trackClaude(file, execFile(file, args, { env, timeout, windowsHide: true, encoding: "utf8", maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      resolvePromise({ ok: !error, stdout: String(stdout || "").trim(), stderr: String(stderr || "").trim(), code: error?.code });
    }));
  });

/** Check a profile: does the executable run, which version, signed in? Never returns secrets. */
export async function testProfile(config, name) {
  if (!hasProfile(config, name)) throw new Error(`Unknown profile: ${name}`);
  const profile = config.profiles[name];
  const env = profileEnv(config, name);
  const executable = resolveCommand(profile.command, env);
  if (executable.problem) return { ok: false, error: executable.problem };
  const target = executable.path;
  if (!target) return { ok: true, bundled: true, version: "bundled with the SDK", loggedIn: null };
  const version = await run(target, ["--version"], env);
  if (!version.ok) return { ok: false, error: version.stderr || `Could not run ${target}` };
  const auth = await run(target, ["auth", "status"], env);
  let status = null;
  try { status = JSON.parse(auth.stdout); } catch { /* older CLIs */ }
  return {
    ok: true,
    path: target,
    version: version.stdout.split("\n")[0],
    loggedIn: status ? Boolean(status.loggedIn) : null,
    authMethod: status?.authMethod ?? null,
    apiProvider: status?.apiProvider ?? null,
  };
}

