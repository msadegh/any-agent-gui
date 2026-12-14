// Agent registry: loads configured (or PATH-detected) coding agents alongside the built-in `claude`
// agent, instantiates one driver per agent, and resolves which agent owns a given session id.
// See docs/DRIVERS.md.
import { agentEnv, resolveCommand } from "./config.mjs";
import { createDriver as createClaudeDriver } from "./drivers/claude.mjs";
import { createDriver as createAcpDriver } from "./drivers/acp.mjs";
import { createDriver as createCodexDriver } from "./drivers/codex.mjs";
import { createDriver as createZcodeDriver } from "./drivers/zcode.mjs";

/** Default agents offered when the config file has no `agents` key and the CLI is on PATH. */
export const DETECTED_AGENTS = Object.freeze([
  { id: "codex", driver: "codex", label: "Codex", command: "codex", args: ["app-server"] },
  { id: "antigravity", driver: "acp", label: "Antigravity", command: "agy", args: ["acp", "--disable-telemetry"] },
  { id: "zcode", driver: "zcode", label: "ZCode", command: "zcode", args: ["app-server", "--stdio"] },
]);

export const BUILTIN_DRIVERS = Object.freeze({
  claude: createClaudeDriver,
  acp: createAcpDriver,
  codex: createCodexDriver,
  zcode: createZcodeDriver,
});

/** Split `<agentId>~<nativeId>` when `~` separates a non-empty agent prefix and native id. */
export function parseSessionId(rawId) {
  const id = String(rawId || "");
  const tilde = id.indexOf("~");
  if (tilde > 0 && tilde < id.length - 1) {
    return { prefixed: true, agentId: id.slice(0, tilde), nativeId: id.slice(tilde + 1) };
  }
  return { prefixed: false, agentId: null, nativeId: id };
}

function detectAgentsOnPath(baseline) {
  const found = [];
  for (const spec of DETECTED_AGENTS) {
    const resolved = resolveCommand(spec.command, baseline, { shims: true });
    if (resolved.path) {
      found.push({
        ...spec,
        args: [...spec.args],
        description: "",
        env: {},
        unset: [],
        options: {},
      });
    }
  }
  return found;
}

const AGENT_ID_RE = /^[A-Za-z0-9_-]+$/;

function coerceAgentSpecs(rawAgents, warn) {
  if (!rawAgents || typeof rawAgents !== "object" || Array.isArray(rawAgents)) {
    warn('[any-agent-gui] ignoring "agents" in config: expected an object');
    return [];
  }
  const specs = [];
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
      specs.push({ id, driver: "", label: id, description: "", command: "", args: [], env: {}, unset: [], options: {}, problem });
      continue;
    }
    specs.push({
      id,
      driver: String(raw.driver || "").trim(),
      label: String(raw.label || id),
      description: String(raw.description || ""),
      command: String(raw.command || ""),
      args: Array.isArray(raw.args) ? [...raw.args] : [],
      env: raw.env && typeof raw.env === "object" && !Array.isArray(raw.env) ? { ...raw.env } : {},
      unset: Array.isArray(raw.unset) ? [...raw.unset] : [],
      options: raw.options && typeof raw.options === "object" && !Array.isArray(raw.options) ? { ...raw.options } : {},
      ...(raw.problem ? { problem: String(raw.problem) } : {}),
    });
  }
  return specs;
}

export class AgentRegistry {
  constructor(config, deps = {}) {
    this.config = config;
    this.store = deps.store || null;
    this.manager = deps.manager || null;
    this.drivers = { ...BUILTIN_DRIVERS, ...(deps.drivers || {}) };
    this.map = new Map();
    this.load(deps);
  }

  get idleMs() {
    const minutes = Number(this.config?.agentIdleMinutes);
    return (Number.isFinite(minutes) && minutes > 0 ? minutes : 15) * 60_000;
  }

  get defaultAgent() {
    const wanted = this.config?.defaultAgent || "claude";
    return this.map.has(wanted) ? wanted : "claude";
  }

  load(deps) {
    this.map.clear();
    // 1. Built-in Claude Code agent (driven through the active profile).
    const claudeSpec = {
      id: "claude",
      driver: "claude",
      label: "Claude Code",
      description: "",
      command: "claude",
      args: [],
      env: {},
      unset: [],
      options: {},
    };
    const claudeFactory = this.drivers.claude;
    const claudeInstance = claudeFactory(claudeSpec, { ...deps, config: this.config, agents: this });
    const config = this.config;
    this.map.set("claude", {
      ...claudeSpec,
      instance: claudeInstance,
      capabilities: claudeInstance.capabilities || null,
      version: undefined,
      get available() {
        return !config?.claudeExecutable?.problem;
      },
      get problem() {
        return config?.claudeExecutable?.problem || undefined;
      },
    });

    // 2. Configured agents, or PATH auto-detection when `agents` is absent from the config.
    const warn = deps.warn || console.warn;
    const hasConfiguredAgents = this.config?.agents !== null && this.config?.agents !== undefined;
    const specs = hasConfiguredAgents
      ? coerceAgentSpecs(this.config.agents, warn)
      : detectAgentsOnPath(this.config?.baseline || {});

    for (const spec of specs) {
      const factory = !spec.problem && spec.driver ? this.drivers[spec.driver] : null;
      const env = agentEnv(this.config || {}, spec);
      let executable = { path: null, source: "config" };
      let problem = spec.problem;
      if (!problem) {
        if (!spec.driver) {
          problem = "No driver configured";
        } else if (!factory) {
          problem = `Unknown driver: ${spec.driver}`;
        } else if (spec.command) {
          executable = resolveCommand(spec.command, env, { shims: true });
          if (executable.problem) problem = executable.problem;
        } else if (!factory.inProcess) {
          problem = "No command configured";
        }
      }

      const entry = {
        ...spec,
        env,
        executable,
        instance: null,
        capabilities: null,
        available: false,
        problem,
        version: undefined,
      };
      if (factory) {
        try {
          const instance = factory(entry, { ...deps, config: this.config, agents: this });
          entry.capabilities = instance?.capabilities || null;
          entry.instance = problem ? null : instance;
          entry.available = !problem && Boolean(instance);
        } catch (error) {
          entry.problem = error.message || problem || `Failed to initialize driver "${spec.driver}"`;
        }
      }

      this.map.set(spec.id, entry);
    }
  }

  has(agentId) {
    return typeof agentId === "string" && this.map.has(agentId);
  }

  get(agentId) {
    if (typeof agentId !== "string") return null;
    return this.map.get(agentId) || null;
  }

  entries() {
    return [...this.map.values()];
  }

  /** Public summary for GET /api/agents. */
  list() {
    return [...this.map.values()].map((entry) => ({
      id: entry.id,
      label: entry.label,
      driver: entry.driver,
      available: Boolean(entry.available),
      ...(entry.problem ? { problem: entry.problem } : {}),
      ...(entry.version ? { version: entry.version } : {}),
      capabilities: entry.capabilities || null,
    }));
  }

  /** Find an existing GUI session id that already tracks `(agentId, nativeId)`, if any. */
  findGuiSessionId(agentId, nativeId) {
    if (!nativeId) return null;
    if (this.manager?.sessions) {
      for (const live of this.manager.sessions.values()) {
        const liveAgent = live.agentId || live.meta?.agentId || "claude";
        if (liveAgent !== agentId) continue;
        if (live.id === nativeId || live.nativeId === nativeId || live.meta?.nativeId === nativeId) return live.id;
      }
    }
    const allMeta = this.store?.data?.sessionMeta;
    if (allMeta && typeof allMeta === "object") {
      for (const [guiId, meta] of Object.entries(allMeta)) {
        const metaAgent = meta?.agentId || "claude";
        if (metaAgent !== agentId) continue;
        if (guiId === nativeId || meta?.nativeId === nativeId) return guiId;
      }
    }
    return null;
  }

  /**
   * Public session id for an entry returned by `driver.listSessions`:
   * Claude keeps its SDK id; GUI-known sessions keep their original GUI id; unseen external sessions get `<agentId>~<nativeId>`.
   */
  publicId(agentId, rawSessionId) {
    const parsed = parseSessionId(rawSessionId);
    const nativeId = parsed.prefixed && parsed.agentId === agentId ? parsed.nativeId : String(rawSessionId || "");
    if (agentId === "claude") return nativeId;
    const known = this.findGuiSessionId(agentId, nativeId);
    return known || `${agentId}~${nativeId}`;
  }

  /**
   * Resolve which agent, driver, canonical GUI id and native CLI id correspond to `rawId`
   * (from `<agentId>~<nativeId>`, a live session in memory, or `sessionMeta` in UiStore).
   */
  forSession(rawId) {
    const idStr = String(rawId || "");
    const parsed = parseSessionId(idStr);
    if (parsed.prefixed) {
      const knownGuiId = this.findGuiSessionId(parsed.agentId, parsed.nativeId);
      const agent = this.get(parsed.agentId);
      return {
        id: knownGuiId || idStr,
        nativeId: parsed.nativeId,
        agentId: parsed.agentId,
        agent,
        driver: agent?.instance || null,
      };
    }

    const live = this.manager?.get?.(idStr);
    const stored = this.store?.sessionMeta?.(idStr) || {};
    const agentId = live?.agentId || live?.meta?.agentId || stored.agentId || "claude";
    const nativeId = live?.nativeId || live?.meta?.nativeId || stored.nativeId || idStr;
    const agent = this.get(agentId);
    return {
      id: idStr,
      nativeId,
      agentId,
      agent,
      driver: agent?.instance || null,
    };
  }

  async shutdown() {
    await Promise.allSettled([...this.map.values()].map((entry) => entry.instance?.shutdown?.()));
  }
}

export function createAgentRegistry(config, deps = {}) {
  return new AgentRegistry(config, deps);
}
