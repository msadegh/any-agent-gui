// Claude Code driver: thin adapter around `ClaudeSession`, `Catalog` and the Claude Agent SDK
// transcript helpers so routes can treat Claude and every other agent uniformly without changing
// Claude's existing behaviour. See docs/DRIVERS.md.
import * as defaultSdk from "@anthropic-ai/claude-agent-sdk";
import { ClaudeSession } from "../session-manager.mjs";
import * as defaultCfiles from "../claude-files.mjs";
import { testProfile } from "../config.mjs";
import { CLAUDE_CAPABILITIES, CLAUDE_PERMISSION_MODES } from "./claude-capabilities.mjs";
import { completeFromTranscripts, findTranscript, transcriptHead } from "./claude-transcript.mjs";

export { CLAUDE_CAPABILITIES, CLAUDE_PERMISSION_MODES };

async function headOf(id, cfiles) {
  const path = await findTranscript(cfiles.configDir(), id);
  return path ? transcriptHead(path).catch(() => null) : null;
}

/** cwd recorded in a transcript, read past the head chunk the SDK looks at. */
export async function transcriptCwd(id, cfiles = defaultCfiles) {
  return (await headOf(id, cfiles))?.cwd;
}

/** First prompt of a transcript (its text blocks, without pictures), read past the head chunk the SDK looks at. */
export async function transcriptFirstPrompt(id, cfiles = defaultCfiles) {
  return (await headOf(id, cfiles))?.firstPrompt;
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
      const list = (infos || []).map((info) => ({ ...info, agentId: "claude" }));
      // A first message with pasted images hides cwd and first prompt from the SDK: read them from the transcript.
      return completeFromTranscripts(list, cfiles.configDir());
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

    async remove(id, { cwd, exited } = {}) {
      const removeTranscript = async () => {
        await sdk.deleteSession(id, { dir: cwd || undefined }).catch(() => {});
        // A wrong/missing cwd makes the call above a silent no-op; delete by id alone if the transcript is still there.
        if (await sdk.getSessionInfo?.(id).catch(() => null)) {
          await sdk.deleteSession(id).catch(() => {});
        }
      };
      await removeTranscript();
      // Claude Code writes the session's metadata (last prompt, title, cost) to the transcript while it shuts down. A
      // process that outlives the delete brings the file back with no messages in it: delete it again once it exited.
      if (exited) Promise.resolve(exited).then(removeTranscript).catch(() => {});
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
