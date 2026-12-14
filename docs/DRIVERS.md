# Agent drivers

Any Agent GUI runs several coding-agent CLIs behind one interface. A **driver** connects one kind of CLI to the server:

| Driver | Talks to | Protocol |
|---|---|---|
| `claude` | Claude Code | Claude Agent SDK (the code Wheelhouse already has) |
| `acp` | any [Agent Client Protocol](https://agentclientprotocol.com) agent, first Antigravity (`agy acp`) | JSON-RPC 2.0, NDJSON over stdio |
| `codex` | Codex (`codex app-server`) | JSON-RPC without the `jsonrpc` field, NDJSON over stdio |
| `zcode` | ZCode (`zcode app-server --stdio`) | ZCode Protocol: JSON-RPC-shaped NDJSON without `jsonrpc`, V4 topics |

This document is the design, and all of it is built: the driver layer with Claude as the first driver (no change in
behaviour), the `acp`, `codex` and `zcode` drivers, and the interface (choosing the agent, per-agent pickers, features
turned off where an agent lacks them). Each driver was tested against its CLI's real protocol; the notes per driver
below record what was learned there.

## Principles

1. **The browser stays as it is.** It already folds a stream of Claude Agent SDK messages into a conversation
   (`web/js/chat/reducer.js`). Every driver translates its CLI's events into that same message shape on the server, so
   the reducer, tool cards, approval cards, outbox, notifications and split view keep working without a rewrite.
2. **Drivers drive the real CLI.** Never call a model API and never proxy model traffic. Each driver speaks the CLI's
   own protocol, so its sessions, settings, skills and MCP servers behave as in its terminal.
3. **Capabilities, not assumptions.** Each driver declares what it supports. The server refuses what a driver lacks with
   a clear error, and the interface hides it.
4. **Claude stays untouched.** `ClaudeSession`, `Catalog` and the SDK calls in `server/index.mjs` stay as they are, so
   merges from claude-code-gui stay easy. The `claude` driver is a thin adapter around them. New code goes into new
   files (`server/lib/agents.mjs`, `server/lib/drivers/`); shared files get small, focused edits.

## Concepts

- **Agent**: one configured connection to a CLI: an id, a driver, a label, a command with arguments and environment.
  The built-in agent `claude` is Claude Code through the active connection profile, exactly as today.
- **Driver**: the code for one protocol. Several agents can share a driver (two ACP agents, or two Codex profiles).
- **Session agent**: every session belongs to one agent, recorded as `agentId` in its session meta (missing means
  `claude`). Sessions of different agents can be open at the same time, side by side in split view.

### Configuration

```jsonc
{
  "defaultAgent": "claude",            // the agent new sessions use unless the user picks another
  "agents": {
    "antigravity": { "driver": "acp",   "label": "Antigravity", "command": "agy",   "args": ["acp", "--disable-telemetry"] },
    "codex":       { "driver": "codex", "label": "Codex",       "command": "codex", "args": ["app-server"],
                     "options": { "profile": "work" } },   // ~/.codex/work.config.toml, see "Codex" below
    "zcode":       { "driver": "zcode", "label": "ZCode",       "command": "zcode", "args": ["app-server", "--stdio"] }
    // any other ACP agent: "driver": "acp" with the command that starts its ACP server
  }
}
```

- `command`, `args`, `env` and `unset` work like a profile's: `${VAR}` and `${VAR:-fallback}` are expanded from the
  server's environment and a leading `~` from the home folder. A wrapper script is a valid `command`.
- An agent's environment is computed for its own processes. It never changes the server's `process.env` (only the
  Claude profile does that, as today).
- Without an `agents` key, the server offers an agent for each of `codex`, `agy` and `zcode` it finds on `PATH`, with the
  default arguments above. Defining `agents` turns that detection off.
- The id `claude` is reserved.

### Session ids

The interface keys everything by session id: URLs, the sidebar, the outbox, drafts, pins and session meta.

- **Claude**: the SDK session id, unchanged.
- **ZCode**: the client chooses the id (`sess_<uuid>`), so the GUI creates it in that form and uses it as is.
- **ACP and Codex**: the agent assigns the id when the session is created, which happens on the first message (a new
  session is a draft until then, as today). The GUI keeps the draft's id for the session's whole life and records the
  agent's id as `nativeId` in the session meta (`server/lib/ui-store.mjs`). A session the GUI has never seen (started
  in a terminal, say) is listed as `<agentId>~<nativeId>`. Both forms resolve to the same session. `~` is used because
  it is safe in URLs and in Windows file names.

## Server side

### Agent registry (`server/lib/agents.mjs`)

Loads the agents from the config (plus `claude`), creates one driver instance per agent, and answers:
`list()`, `get(agentId)`, `forSession(id)` (from the id form, the live session or the session meta) and `shutdown()`.
`GET /api/agents` returns `{ defaultAgent, agents }`, with `{ id, label, driver, available, problem?, version?, capabilities }` for each agent (`POST /api/agents/:id/test` runs its `test()` check).

### Driver interface (`server/lib/drivers/<driver>.mjs`)

```js
export function createDriver(agent, deps) {   // deps: { config, store, manager, ... }
  return {
    capabilities,                                   // see "Capabilities"
    createSession(manager, meta) → AgentSession,     // not started: no process work until start()
    listSessions({ cwd, limit }) → SessionInfo[],    // the sidebar; filter by cwd here if the agent does not
    history(id, { cwd }) → message[],                // the transcript, as SDK-shaped messages
    info(id, { cwd }) → SessionInfo | null,
    catalog({ cwd, force }) → Catalog,               // models, efforts, permission modes, commands, MCP, account
    rename?(id, title, { cwd }), remove?(id, { cwd }), fork?(id, { cwd, upToMessageId }),
    test() → { ok, version?, error? },               // Settings → Agents "Test"; never a model call
    shutdown(),                                      // stop every child process it started
  };
}
```

`SessionInfo` is what `normalizeSessionInfo` in `server/index.mjs` reads: `sessionId, cwd, customTitle | summary,
firstPrompt, lastModified, createdAt, gitBranch?, tag?`, plus `agentId`.

### Sessions (`server/lib/drivers/agent-session.mjs`)

`AgentSession` is the base class for non-Claude sessions. It has the surface the rest of the server uses on a
`ClaudeSession`: `id, cwd, meta, persisted, state, alive, pending, buffer, seq, lastActive, lastResult, backgroundTasks,
agentTasks, stderr, startError, summary(), emitMessage(), eventsAfter(), setState(), start(), ensureStarted(),
sendUser(), interrupt(), control(), respond(), close(), detach(), restart()`, and the `event` and `detached` events. The
buffer, sequence numbers, state machine and pending-request plumbing are copied from `ClaudeSession` rather than shared,
so `session-manager.mjs` stays mergeable. A driver's session subclass implements the protocol part: open or resume the
native session, send a user message, cancel, apply controls, answer requests.

- `summary()` adds `agentId`, `driver` and `capabilities`.
- `control(op, args)` supports `setModel`, `setPermissionMode` and `setEffort` (re-applied by the driver after every
  resume, because some agents forget them), plus `models` and `commands`, and `context` or `usage` where the agent
  reports them. Any other op throws `"<op> is not supported by <agent label>"`, which the route returns as 501.
- State: a message moves `idle` to `running` and a pending request moves `running` to `requires_action`. When the last
  pending request is answered or cancelled (an interrupt cancels them all) the session goes back to `running`, and a
  `result` ends `running` or `requires_action` with `idle`. Closing cancels pending requests without passing through
  `running`.
- Claude-only fields (`query`, `bin`, `initResult`, `transcriptCheck`) do not exist on `AgentSession`; the code that uses
  them (catalog, updater, the transcript check in `sendTo`) must only run for Claude sessions.

`SessionManager.open()` picks the class: `ClaudeSession` for `claude`, otherwise the driver's `createSession`. Switching
the Claude connection profile closes only Claude sessions.

### Child processes and transport

- `server/lib/drivers/rpc.mjs`: one NDJSON connection to a child process. Unbounded line splitting (single lines of
  several MB happen), an envelope option (with or without `"jsonrpc":"2.0"`), outgoing requests with timeouts,
  notifications, a handler for requests *from* the agent (answer each one, `-32601` for unknown methods), a stderr ring
  buffer, and `close()`: end stdin, wait, then SIGTERM and SIGKILL by PID. Never `pkill`.
- Process model: one process per agent for `acp` and `codex` (each carries many sessions; every message names its
  session), one process per agent and project folder for `zcode`. Processes start on first use. Every use (a live
  session, or a list, catalog or history request) restarts the process's idle timer; it stops after
  `agentIdleMinutes` (default 15) with no live session and no use, and with the server. If one dies, its sessions get a
  `wh_error` and `wh_closed`, and the next message starts it again.

### Routes

- `GET /api/agents` (above).
- `POST /api/sessions` takes `meta.agentId`. ZCode drafts get a `sess_<uuid>` id.
- `GET /api/sessions?cwd=` merges the Claude list (unchanged) with every other agent's `listSessions` (in parallel,
  each with a short timeout and a cache, so one slow or broken agent never breaks the sidebar). Each entry has `agentId`.
- `GET /api/sessions/:id` asks the session's driver for `history` and `info`.
- `GET /api/catalog?cwd=&agent=`: the Claude `Catalog` as today, otherwise the driver's catalog (cached per agent and
  folder).
- `rename`, `fork` and `DELETE` go to the driver when it supports them. Otherwise rename falls back to the title in the
  session meta, and fork and delete answer 501.
- Model-written titles (`titler.mjs`) stay Claude-only. Other agents use the title they generate themselves, or the
  first message.

## The event contract

A driver emits these messages through `emitMessage()`. They are the subset of the Claude Agent SDK's messages the
reducer uses; field names follow the SDK.

| What happened | Message |
|---|---|
| Session ready (start or resume) | `{type:"system", subtype:"init", model, permissionMode, tools?, mcp_servers?}` |
| Turn running / waiting for the user / idle | `{type:"system", subtype:"session_state_changed", state:"running"\|"requires_action"\|"idle"}` (the base class does this from `setState`) |
| Live reply text or reasoning | `stream_event`s: `message_start {message:{id, model}}`, `content_block_start {index, content_block:{type:"text"\|"thinking"}}`, `content_block_delta {index, delta:{type:"text_delta", text}\|{type:"thinking_delta", thinking}}`, `content_block_stop`, `message_stop` |
| A finished block | `{type:"assistant", uuid, parent_tool_use_id:null, message:{id, model, content:[block]}}`: same `message.id` as its stream, one message per block (as Claude Code does) |
| A tool call | an `assistant` message whose block is `{type:"tool_use", id, name, input}`, with the tool mapped to a Claude Code tool name and input (next section) |
| Its result | `{type:"user", message:{content:[{type:"tool_result", tool_use_id, content, is_error}]}}` |
| A sub-agent's work | the same messages with `parent_tool_use_id` = the `Task`/`Agent` tool call's id |
| End of turn | `{type:"result", subtype:"success"\|"error_during_execution", is_error, duration_ms, num_turns, usage:{input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens}, total_cost_usd:null, result?}` |
| An error the user should see | `{type:"wh_error", where, message, stderr}` |
| History | the same messages, emitted once each in their final form (no stream events) |

`server/lib/drivers/sdk-shape.mjs` builds these, so drivers do not hand-write them: a reply builder with `text(delta)`,
`thinking(delta)`, `toolUse(id, name, input)`, `toolResult(id, content, isError)` and `finish()`, plus `init()`,
`result()` and `error()`. Message ids must be stable per reply (the agent's message or step id), because the reducer
groups blocks by `message.id`.

### Tool names

The tool cards in `web/js/chat/tools.js` key on Claude Code tool names and read their inputs. Map each agent's tools to
the closest one; anything without a match becomes `mcp__<server>__<tool>` (MCP tools) or keeps its own name and gets the
generic card (input as JSON, output as text).

| Claude Code card | Input the card reads |
|---|---|
| `Bash` | `command`, `description`, `run_in_background` |
| `Read` | `file_path`, `offset`, `limit` |
| `Write` | `file_path`, `content` |
| `Edit` / `MultiEdit` | `file_path`, `old_string`, `new_string` / `edits[]` |
| `Grep` / `Glob` | `pattern`, `path`, `glob` |
| `WebSearch` / `WebFetch` | `query` / `url`, `prompt` |
| `TodoWrite` | `todos:[{content, status:"pending"\|"in_progress"\|"completed", activeForm}]` |
| `Task` / `Agent` | `subagent_type`, `description`, `prompt` |
| `AskUserQuestion`, `ExitPlanMode` | as in Claude Code |

Patch-style edits have no old and new strings for the `Edit` card. Drivers send them as one tool, `ApplyPatch`:

```js
{ files: [{ file_path, kind: "add" | "update" | "delete" | "move", diff?, content?, move_path? }],  // one entry per file
  patch_text? }                                    // the patch as the agent sent it, when it is not split into files
```

`diff` holds unified-diff hunks without file headers, and `content` the whole new file for `add`. A single added file
can go to the `Write` card instead. Until the unified-diff card of step 4 exists, `ApplyPatch` shows on the generic
card.

## Approvals and questions

A driver turns the agent's approval request into a pending request with `registerPending`, which emits
`{type:"wh_request", request}`:

```js
{ id, kind: "permission", toolName, input, toolUseID,   // toolUseID: the tool call it belongs to
  suggestions?: [ { type: "addRules", behavior: "allow", destination: "session", rules: [{ toolName }] } ],
  options?: [...] }                                     // the agent's own options, kept for the driver
```

The approval card already offers *Allow*, *Always allow…* (one entry per suggestion) and *Deny* with an optional reason.
The driver maps the answer back:

- `{behavior:"allow"}` → the agent's allow-once option.
- `{behavior:"allow", updatedPermissions:[s]}` → its allow-for-session (or allow-always) option. When the agent has
  none, the driver remembers the rule for the session and answers later matching requests with allow-once itself.
- `{behavior:"deny", message}` → its deny option. If the agent cannot take a reason with a denial, the driver sends the
  reason as the next input.
- Cancelling a turn answers every pending request with the agent's "cancelled" form.

Questions (`AskUserQuestion`, plan approval) use the same card kinds as Claude (`kind:"permission"` for the
`AskUserQuestion` tool, `kind:"elicitation"` for forms) and are answered in the agent's format.

Agents can be set to approve everything themselves (for example `toolPermission: "always-proceed"` in Antigravity's
settings). The driver reports that in `capabilities.approvals` when it can tell, so the interface can say why no approval
ever appears. When it cannot (the setting lives in the agent's own files, perhaps behind a wrapper), the agent's config
can say so: `options.approvals: "auto"`.

## Capabilities

```js
{
  images: bool, files: bool,                       // attachments the composer may send
  interrupt: bool, steer: bool,                    // steer: a message sent while busy joins the running turn
  resume: bool, fork: bool, rename: bool, delete: bool, rewind: bool,
  models: bool, effort: bool, permissionModes: [{ id, label, description }] | null,
  approvals: "ask" | "auto" | "none",              // "auto": the agent's own settings approve everything
  alwaysAllow: "native" | "emulated" | "none", denyWithReason: bool,
  askUser: bool, planMode: bool, subagents: bool, todos: bool,
  usage: bool, contextUsage: bool, rateLimits: bool, cost: bool,
  commands: bool, mcpStatus: bool, skills: bool,
  claudeOnly: bool,                                // settings, memory, hooks, plugins, output styles, updates, limit reset, scheduled tasks, checkpoints
}
```

The catalog repeats them for the folder, and every session summary carries its agent's.

## Per-driver notes

### ACP (Antigravity first)

- Start: `agy acp --disable-telemetry` (or the agent's command), one process for all sessions. `initialize` with
  `protocolVersion: 1`, `clientCapabilities` `{ fs: { readTextFile: false, writeTextFile: false }, terminal: false,
  elicitation: { form: {} } }` (Antigravity then asks its questions as forms). Do not call
  `authenticate` or `logout` for agents that are already signed in (a wrapper may manage the token).
- `session/new {cwd, mcpServers: []}` returns the session id, `modes`, `models` and `configOptions`. A session the agent
  never prompted is hidden from its list.
- Listing: `session/list` (when `sessionCapabilities.list`). Antigravity ignores the `cwd` filter and does not sort:
  filter by `cwd` and sort by `updatedAt` in the driver.
- History: `session/load` replays the conversation as `session/update` notifications before it answers. The replay
  differs from a live turn: user messages are included (`user_message_chunk`) and each tool call arrives once in its
  final state. The session is then live in that process; keep it for the next prompt. `session/resume` reattaches without
  a replay.
- Model, effort and mode are `configOptions` (`category` `model`, `thought_level`, `mode`), set with
  `session/set_config_option`. Antigravity resets them to its defaults on load and resume: re-apply the session's.
- Updates: `agent_message_chunk` and `agent_thought_chunk` (`messageId` groups a reply), `tool_call` and
  `tool_call_update` (Antigravity repeats the full tool call in every update; status can go back to `pending` while it
  waits for approval), `usage_update {used, size}` (context), `session_info_update {title}`,
  `available_commands_update`, `config_option_update`, `current_mode_update`. The prompt's result has `stopReason` and
  `usage`. Updates and approval requests can also arrive between prompts.
- Approvals: `session/request_permission` with the agent's `options` (`allow_once`, `allow_always`, `reject_once`,
  `reject_always`); answer `{outcome:{outcome:"selected", optionId}}` or `{outcome:{outcome:"cancelled"}}`. Antigravity
  offers only allow-once and reject-once, so always-allow is emulated. Request ids may be strings.
- Cancel: `session/cancel` (a notification), then answer pending approvals with `cancelled` and wait for
  `stopReason: "cancelled"`.
- Tools: map by the agent's tool name first, then by ACP `kind`. Antigravity: `run_command` → `Bash` (`CommandLine`;
  the output text starts with "Command exited with code N" and uses CRLF), `read_file` → `Read`, `write_file` → `Write`,
  `edit_file` → `Edit`/`MultiEdit` (its diff content carries the whole file before and after), `search_web` →
  `WebSearch`, `update_steps` → `TodoWrite` (`steps` is a JSON string of `{title, status}`), `manage_task` → generic.
  Generic kinds: `read` → `Read`, `edit` → `Edit` or `Write` (no `oldText`), `execute` → `Bash`, `search` → `Grep`,
  `fetch` → `WebFetch`, others → generic.
- Slash commands come from `available_commands_update` and are sent as prompt text (`/name args`).
- Catalog: from an open session of the process (one in the same folder first). Without one, the driver opens a
  `session/new` probe and closes it, at most once per agent process: Antigravity keeps an empty "(untitled)" conversation
  for every session it creates, even one its list hides. The probe's catalog is kept for the life of the process and
  refreshed by every session's `config_option_update` and `available_commands_update`; a forced reload probes again.

### Codex

- Start: `codex app-server` with the agent's profile flattened into `-c key=value` flags: `app-server` rejects
  `--profile` and `-c profile=…`, so the driver reads `~/.codex/<profile>.config.toml` (skipping `tui.*`) and passes each
  key. One process per agent; a thread belongs to the provider it was created with, and a process with another provider
  cannot resume it (`modelProviderMismatch`), so a second provider means a second agent.
- `initialize {clientInfo, capabilities:{experimentalApi:true}}`, then the `initialized` notification. Ignore unknown
  fields: the server sends more than the schema lists. `codex app-server generate-ts --experimental` gives the exact types
  for the installed version.
- Threads: `thread/start {cwd, approvalPolicy, sandbox}` (on the first message), `thread/resume`, `thread/fork`,
  `thread/name/set`, `thread/archive`, `thread/delete`. Listing: `thread/list {cwd, modelProviders: [], sourceKinds:
  ["cli","vscode","exec"], sortKey:"updated_at"}` (exact `cwd` match; a thread is listed only after its first turn).
  History: `thread/turns/list` and `thread/items/list` (a thread without turns answers -32601: treat it as empty).
- Turns: `turn/start {threadId, input, model?, effort?, approvalPolicy?, sandboxPolicy?}`; the overrides stick for later
  turns. Input items: `text`, `localImage {path}` (write pasted images to a temp file), `image {url}`; `@file` mentions are
  plain text. `turn/steer` (or `turn/start` while busy) adds input to the running turn. `turn/interrupt`.
- Items arrive as `item/started`, deltas, `item/completed`; the completed item is the truth (a command's streamed output
  can miss its first chunk: replace it with `aggregatedOutput`). `agentMessage` → text, `reasoning` → thinking
  (`summaryTextDelta`), `commandExecution` → `Bash` (show `commandActions[].command`, not the `zsh -lc` wrapper),
  `fileChange` → `Write` for `kind:add` (`diff` is the content) and a unified-diff card for `update` (`diff` is hunks),
  `mcpToolCall` → `mcp__server__tool`, `webSearch` → `WebSearch`/`WebFetch`, `plan` → `ExitPlanMode`,
  `turn/plan/updated` → `TodoWrite`, sub-agents → `Task` with the child thread's events nested.
- Approvals are requests from the server: `item/commandExecution/requestApproval` and
  `item/fileChange/requestApproval`, answered `{decision}`: `accept`, `acceptForSession`, `decline` (the turn goes on),
  `cancel` (the turn stops). There is no reason field: send the reason with `turn/steer` after `decline`.
  `serverRequest/resolved` means another client answered. MCP tool approvals come as `mcpServer/elicitation/request`,
  plan-mode questions as `item/tool/requestUserInput` (→ `AskUserQuestion`).
- Usage: `thread/tokenUsage/updated` (`total`, `last`, `modelContextWindow`). Errors with `willRetry: true` are a
  "reconnecting" state, not a failure.
- Modes: Codex combines an `approvalPolicy` (`untrusted`, `on-request`, `never`) with a `sandbox` (`read-only`,
  `workspace-write`, `danger-full-access`). The interface has one mode picker, so the driver offers presets:

  | Preset | Label | `approvalPolicy` | `sandbox` | Without a working sandbox |
  |---|---|---|---|---|
  | `read-only` | Read only | `untrusted` | `read-only` | not offered |
  | `ask` | Ask | `untrusted` | `workspace-write` | `danger-full-access` |
  | `auto` | Auto | `on-request` | `workspace-write` | `danger-full-access` |
  | `full` | Full access | `never` | `danger-full-access` | `danger-full-access` |

  Codex's sandbox cannot start on Linux without unprivileged user namespaces (for example Ubuntu with AppArmor's
  restriction on): every sandboxed command fails there, and Codex says so in a `configWarning` at start. The driver
  then uses the last column.

### ZCode

- Start: `zcode app-server --stdio` with the project folder as cwd, one process per folder. There is no initialize;
  `runtime/capabilities {}` is the probe (the first answer takes about 1.5 s). The envelope has **no** `jsonrpc` field
  and unknown fields are rejected.
- The CLI sends requests to the client that must be answered: `session/requestRuntimePreferences` (on every session
  create or resume; unanswered, creation fails after 15 s; answer with `askUserQuestionAutoResolutionEnabled: false` and
  `agentAlwaysBackgroundEnabled: false`), `session/readReplyLanguage` (`{language:null}`), approvals and questions;
  anything else gets `-32601`.
- Use the V4 layer: writes through `v4/command` (`createSession` with our `sess_<uuid>` and `firstInput`, `sendText`,
  `stop`, `resolveInteraction`, `switchModelConfig`, `switchCollaborationMode`, `renameSession`, `deleteSession`,
  `forkAssistant`); reads by subscribing to `conversation/<id>` and `sessions-index/<folder>`. A subscription sends a
  snapshot, then ordered deltas over rows (`turnHeader`, `userInput`, `assistantText`, `reasoning`, `toolCall`,
  `subagent`, …); frames over 1 MiB come in fragments. The driver keeps the rows and turns row changes into the event
  contract: a new `toolCall` row is a tool call, `pendingApproval` an approval, `success`/`error` a result,
  `assistantText`/`reasoning` deltas are text and thinking.
- History: the snapshot holds the last 60 rows; older ones come from `v4/conversation/rowsRange`.
- Tools already use Claude Code's names and inputs (`Bash`, `Read`, `Write`, `Edit`, `Glob`, `Grep`, `WebFetch`,
  `WebSearch`, `TodoWrite` (with `priority` instead of `activeForm`), `Agent`/`Task`, `AskUserQuestion`,
  `ExitPlanMode`, `mcp__*`). `ApplyPatch` needs the unified-diff card.
- Approvals come both as the request `interaction/requestPermission` and as `pendingInteractions` in the snapshot; the
  first answer wins. Answer through one channel (`resolveInteraction {interactionId, answer:{optionId, freeText?}}`) and
  ignore the other; unanswered requests are re-sent with new ids, so de-duplicate by `requestId`. Options include allow
  once, allow for the session, always allow in the project and deny (with free text).
- Modes: `build` (asks before changes), `edit` (edits allowed), `plan`, `guarded`, `yolo`. Models come from the session
  snapshot's settings (`settings.model.available`).

## Testing

- No test calls a real model or needs a CLI installed.
- A fake driver (in-process) exercises the plumbing: the merged session list, create, send, an approval round trip,
  the result, history, catalog, rename and delete dispatch, unsupported controls answering 501, and a Claude profile
  switch that leaves other agents' sessions open.
- The reducer is a plain ES module: feed a driver's output through `applyMessage` and assert on the conversation (a
  `Bash` card that is done with its output, a denied tool, a finished reply). This is the contract test every driver
  shares.
- Each protocol driver gets recorded exchanges (NDJSON fixtures, with secrets and private paths removed) replayed
  through a fake child process, so its translation is tested end to end.
