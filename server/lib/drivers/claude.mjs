// Claude Code driver: thin adapter around `ClaudeSession`, `Catalog` and the Claude Agent SDK
// transcript helpers so routes can treat Claude and every other agent uniformly without changing
// Claude's existing behaviour. See docs/DRIVERS.md.
import { open, readdir } from "node:fs/promises";
import { join } from "node:path";
import * as defaultSdk from "@anthropic-ai/claude-agent-sdk";
import { ClaudeSession } from "../session-manager.mjs";
import * as defaultCfiles from "../claude-files.mjs";
import { testProfile } from "../config.mjs";

export const CLAUDE_PERMISSION_MODES = Object.freeze([
  { id: "default", label: "Default", description: "Ask before edits and commands" },
  { id: "acceptEdits", label: "Accept edits", description: "Allow file edits, ask before commands" },
  { id: "plan", label: "Plan mode", description: "Read and plan only, no edits or commands" },
  { id: "auto", label: "Auto", description: "Let Claude classify safe actions" },
  { id: "dontAsk", label: "Don't ask", description: "Deny anything not already pre-approved" },
]);

export const CLAUDE_CAPABILITIES = Object.freeze({
  images: true,
  files: true,
  interrupt: true,
  steer: false,
  resume: true,
  fork: true,
  rename: true,
  delete: true,
  rewind: true,
  models: true,
  effort: true,
  permissionModes: CLAUDE_PERMISSION_MODES,
  approvals: "ask",
  alwaysAllow: "native",
  denyWithReason: true,
  askUser: true,
  planMode: true,
  subagents: true,
  todos: true,
  usage: true,
  contextUsage: true,
  rateLimits: true,
  cost: true,
  commands: true,
  mcpStatus: true,
  skills: true,
  claudeOnly: true,
});

/** cwd recorded in a transcript, read from its first few MB (the SDK only looks at the head chunk). */
export async function transcriptCwd(id, cfiles = defaultCfiles) {
  const root = join(cfiles.configDir(), "projects");
  let folders;
  try {
    folders = await readdir(root, { withFileTypes: true });
  } catch {
    return undefined;
  }
  const size = 4 * 1024 * 1024;
  for (const folder of folders) {
    let handle;
    try {
      handle = await open(join(root, folder.name, `${id}.jsonl`), "r");
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(size), 0, size, 0);
      const match = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(buffer.toString("utf8", 0, bytesRead));
      if (match) return JSON.parse(`"${match[1]}"`);
    } catch { /* not in this project folder */ } finally {
      await handle?.close();
    }
  }
  return undefined;
}

export function createDriver(_agent, deps = {}) {
  const {
    config,
    catalog,
    sdk = defaultSdk,
    cfiles = defaultCfiles,
    testProfileFn = testProfile,
  } = deps;

  return {
    capabilities: CLAUDE_CAPABILITIES,

    createSession(manager, meta) {
      return new ClaudeSession(manager, { ...meta, agentId: "claude" });
    },

    async listSessions({ cwd, limit = 300 } = {}) {
      const infos = await sdk.listSessions({ dir: cwd || undefined, limit, includeWorktrees: true });
      return (infos || []).map((info) => ({ ...info, agentId: "claude" }));
    },

    async history(id, { cwd } = {}) {
      let messages = [];
      try {
        messages = await sdk.getSessionMessages(id, { dir: cwd, includeSystemMessages: true });
      } catch { /* draft or wrong cwd */ }
      if (cwd && !messages.length) {
        try {
          messages = await sdk.getSessionMessages(id, { includeSystemMessages: true });
        } catch { /* draft or no transcript */ }
      }
      return messages;
    },

    async info(id, { cwd } = {}) {
      let info = null;
      try {
        info = await sdk.getSessionInfo(id, { dir: cwd });
      } catch { /* ignore */ }
      if (cwd && !info) {
        try {
          info = await sdk.getSessionInfo(id);
        } catch { /* ignore */ }
      }
      if (info && !info.cwd) {
        const recovered = await transcriptCwd(id, cfiles);
        if (recovered) info = { ...info, cwd: recovered };
      }
      return info ? { ...info, agentId: "claude" } : null;
    },

    async recoverCwd(id) {
      return transcriptCwd(id, cfiles);
    },

    async catalog({ cwd, force = false } = {}) {
      if (!catalog) {
        return { models: [], commands: [], agents: [], mcp: [], account: null, agentId: "claude", capabilities: CLAUDE_CAPABILITIES, loadedAt: Date.now() };
      }
      const data = await catalog.get(cwd || config?.defaultCwd, { force });
      return { ...data, agentId: "claude", capabilities: CLAUDE_CAPABILITIES };
    },

    async rename(id, title, { cwd } = {}) {
      await sdk.renameSession(id, title, { dir: cwd });
    },

    async remove(id, { cwd } = {}) {
      await sdk.deleteSession(id, { dir: cwd || undefined }).catch(() => {});
      // A wrong/missing cwd makes the call above a silent no-op; delete by id alone if the transcript is still there.
      if (await sdk.getSessionInfo?.(id).catch(() => null)) {
        await sdk.deleteSession(id).catch(() => {});
      }
    },

    async fork(id, { cwd, upToMessageId, title } = {}) {
      return sdk.forkSession(id, { dir: cwd, upToMessageId, title });
    },

    async tag(id, tag, { cwd } = {}) {
      await sdk.tagSession(id, tag || null, { dir: cwd });
    },

    async listSubagents(id, { cwd } = {}) {
      if (!sdk.listSubagents) return [];
      return sdk.listSubagents(id, { dir: cwd || undefined });
    },

    async subagentMessages(id, subagentId, { cwd } = {}) {
      if (!sdk.getSubagentMessages) return [];
      return sdk.getSubagentMessages(id, subagentId, { dir: cwd || undefined });
    },

    async test() {
      return testProfileFn(config, config.activeProfile);
    },

    async shutdown() {},
  };
}

createDriver.inProcess = true;
