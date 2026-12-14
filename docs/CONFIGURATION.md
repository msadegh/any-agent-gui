# Configuration

Any Agent GUI works without any configuration: it runs the `claude` executable it finds on your `PATH` (or, if there is
none, the Claude Code binary bundled with the Agent SDK) using whatever you are already signed in with.

A config file is for pointing Any Agent GUI at something else: a gateway, an API key, a cloud provider, a wrapper script, a
second Claude Code installation. Everything goes through **profiles**.

## Where the config lives

Any Agent GUI reads the first file it finds:

1. `--config <file>`
2. `$ANY_AGENT_GUI_CONFIG`
3. `./any-agent-gui.config.json` (in the directory you start Any Agent GUI from)
4. `~/.any-agent-gui/config.json`

The file is JSON; `//` comments, `/* */` comments and trailing commas are allowed. Start from
[`examples/any-agent-gui.config.example.json`](../examples/any-agent-gui.config.example.json). Editors that understand JSON
Schema get completion from [`docs/config.schema.json`](config.schema.json) (`"$schema": "…/config.schema.json"`).

Precedence, highest first: command-line flags → environment variables → config file → built-in defaults.

## Top-level options

| Key | Default | Meaning |
|---|---|---|
| `port` | `4273` | Port (also `--port`, `ANY_AGENT_GUI_PORT`). The server only ever listens on `127.0.0.1`. |
| `defaultCwd` | home directory | Working directory when none is chosen (`--cwd`, `ANY_AGENT_GUI_CWD`). |
| `dataDir` | `~/.any-agent-gui` | Any Agent GUI's own state: pins, recent projects, per-session UI settings, the message queue (`outbox/`) and message-box drafts (`drafts/`) (`--data-dir`, `ANY_AGENT_GUI_DATA_DIR`). Sessions themselves are stored by Claude Code in the profile's config directory. |
| `workspaceRoot` | `<Documents>/Claude` | Parent of the per-session folders created by **New folder** (also in Settings → General; `ANY_AGENT_GUI_WORKSPACE_ROOT`). |
| `systemPromptAppend` | a short "reply in the user's language, keep code LTR" note | Appended to Claude Code's system prompt. `""` disables (`ANY_AGENT_GUI_SYSTEM_PROMPT`). |
| `defaults.model` / `defaults.effort` / `defaults.permissionMode` | `default` / `""` / `default` | Starting values for new sessions. Anything the user picks in Settings → Model & behavior wins. |
| `chrome` | `false` | Give sessions the *Claude in Chrome* tools (`claude --chrome`), which drive the Chrome you already have open through its extension instead of starting a new browser, and tell Claude not to launch another one. Also *Settings → Model & behavior → Use my open Chrome* (the toggle wins; `ANY_AGENT_GUI_CHROME=1`). Applies to new and restarted sessions. Needs the extension signed in to the same account as the CLI, see [Troubleshooting](TROUBLESHOOTING.md#claude-in-chrome-lists-no-browsers). |
| `linkBrowser` | `"default"` | Where links clicked in the standalone window (`--app`) open: your system default browser (`"default"`) or Chrome (`"chrome"`). Either way it is a new tab in the browser window you already use, not a new window of the app's private profile. |
| `artifacts` | `true` | Tell Claude it can write visual deliverables (pages, charts, diagrams, documents, SVG) as one file each in `.wheelhouse/artifacts/` of the project, which the **Artifacts** panel shows with versions (see [Features](FEATURES.md)). Adds about 900 characters to the system prompt. Also *Settings → Model & behavior → Artifacts* (the toggle wins; `ANY_AGENT_GUI_ARTIFACTS=0`). Applies to new and restarted sessions. |
| `editor` | `""` | The program behind *Open in editor* on a file link. Must accept VS Code style `--goto <path>:<line>` (VS Code, Cursor, Windsurf, VSCodium). Empty = VS Code, Cursor or Windsurf where they are usually installed, else `code` on the PATH. On Windows give the `.exe`, not a `.cmd` shim (`ANY_AGENT_GUI_EDITOR`). |
| `autoTitle` | `true` | After the first reply, a short model-written title (one small Haiku request through your profile) becomes the session's name; until then a shortened first prompt is shown. `false` keeps only the shortened prompt (`ANY_AGENT_GUI_AUTO_TITLE=0`). Renaming a session always wins. |
| `tray.enabled` / `tray.hotkey` / `tray.browserHotkey` | `false` / `Ctrl+Alt+W` / `Ctrl+Alt+Shift+W` | Tray icon and global shortcuts, see [Tray icon and shortcuts](#tray-icon-and-shortcuts). Also `--tray`. |
| `terminalShell` | platform default | Shell the Terminal panel starts first (`powershell`, `pwsh`, `bash` or `cmd`). Can also be picked in the panel. |
| `terminalShell` | system default | Shell for the real terminal (`powershell`, `pwsh`, `bash`, `cmd`, or a full path). The terminal's own chooser overrides it per tab. |
| `defaultProfile` | first profile | Claude Code profile used at startup. The one chosen in Settings → Connection is remembered. |
| `profiles` | one profile running `claude` | Named Claude Code connections; see [Profiles](#profiles). |
| `defaultAgent` | `"claude"` | Agent id used for new sessions when none is specified (`"claude"` or a key in `agents`). Falls back to `"claude"` if unknown. |
| `agentIdleMinutes` | `15` | Minutes without a live session before an idle driver child process is stopped. |
| `agents` | auto-detected from `PATH` | Additional coding-agent CLIs (ACP, Codex, ZCode); see [Agents](#agents). |

## Profiles

```jsonc
"profiles": {
  "gateway": {
    "label": "Company gateway",          // shown in Settings → Connection
    "description": "LiteLLM in front of Claude Code",
    "command": "claude",                 // absolute path, or a name on PATH; "" = auto
    "cli": "claude",                     // name used by "Copy resume command"
    "configDir": "~/.claude-gateway",    // CLAUDE_CONFIG_DIR for this profile
    "env": {                             // added to the process environment
      "ANTHROPIC_BASE_URL": "https://llm-gateway.example.com",
      "ANTHROPIC_CUSTOM_HEADERS": "X-Api-Key: ${GATEWAY_KEY}"
    },
    "unset": ["ANTHROPIC_API_KEY"],      // removed from the environment
    "proxyBypass": ["llm-gateway.example.com"]   // appended to NO_PROXY / no_proxy
  }
}
```

- **Secrets stay out of the file.** `"${VAR}"` and `"${VAR:-fallback}"` are expanded from the environment Any Agent GUI was
  started with. A leading `~` expands to your home directory.
- **One profile is active at a time.** The active profile's environment is applied to the Any Agent GUI process, so sessions,
  the model list, settings editors and the `claude mcp` / `claude plugin` commands all see the same thing. Switching
  (Settings → Connection → *Use this*) stops running sessions and reloads the list from that profile's config directory.
- **`command` resolution.** An absolute path is used as is. A bare name is looked up on `PATH`; on Windows a `claude.cmd`
  npm shim is mapped to the real `claude.exe` next to it. An empty `command` uses `claude` from `PATH`, and if that is
  missing, the binary bundled with the Agent SDK. A `.js` file is run with `node`.
- **Anything Claude Code reads from the environment works here**: `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`,
  `ANTHROPIC_MODEL`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, … See the Claude Code documentation.
- **Use any compatible CLI.** The executable must speak Claude Code's stream-JSON protocol (that is what the Agent SDK
  drives). A wrapper script that sets variables and then `exec`s `claude` works; so does a fork of Claude Code.

Test a profile without starting a session: Settings → Connection → *Test* runs `<command> --version` and `auth status`.

## Agents

Alongside the built-in `claude` agent (configured through `profiles` above), `agents` defines connections to other
coding-agent CLIs. See [docs/DRIVERS.md](DRIVERS.md) for the driver architecture and protocol details.

```jsonc
{
  "defaultAgent": "claude",
  "agentIdleMinutes": 15,
  "agents": {
    "antigravity": {
      "driver": "acp",
      "label": "Antigravity",
      "command": "agy",
      "args": ["acp", "--disable-telemetry"],
      "env": { "XDG_CONFIG_HOME": "~/.config" },
      "unset": ["HTTP_PROXY"]
    },
    "codex": {
      "driver": "codex",
      "label": "Codex",
      "command": "codex",
      "args": ["app-server"],
      "options": { "profile": "work" }
    },
    "zcode": {
      "driver": "zcode",
      "label": "ZCode",
      "command": "zcode",
      "args": ["app-server", "--stdio"]
    }
  }
}
```

- **Variable and path expansion.** `command`, `args` and `env` expand `${VAR}` and `${VAR:-fallback}` from the server's
  initial environment, and expand a leading `~` to your home directory. `unset` removes variables for that agent.
- **Isolated environment.** Each agent's environment is computed only for its own child processes from the server's
  baseline environment; it never mutates `process.env` and is not affected when you switch Claude Code profiles.
- **Automatic `PATH` detection.** When `agents` is omitted from the config file, the server looks on `PATH` for `codex`,
  `agy` and `zcode` and registers each one it finds with the default arguments above (`codex`, `antigravity`, `zcode`).
  Defining `"agents"` in the config file (even `{}`) turns automatic detection off.
- **Reserved id and availability.** The id `claude` is reserved (configure Claude Code under `profiles`). Agent ids use
  letters, digits, `_` and `-` (`~` is reserved for `<agentId>~<nativeId>` session ids). An agent whose `driver` is not
  installed yet or whose `command` is missing is listed as `available: false` with a `problem` message rather than
  stopping the server.
- **Idle processes.** An agent's process starts with its first session (or list, catalog or history request) and stops
  after `agentIdleMinutes` without use; the next message starts it again and resumes the session.

### Driver options

`options` holds what only one driver understands:

| Driver | Option | Meaning |
|---|---|---|
| `codex` | `profile` | A Codex profile, `$CODEX_HOME/<profile>.config.toml` (`CODEX_HOME` from the agent's `env`, default `~/.codex`). `codex app-server` takes no `--profile`, so its keys are passed as `-c key=value` (the `tui` table is left out). A thread belongs to the provider it was created with: use one agent per provider. |
| `codex` | `config` | More `-c` settings, as an object (`{ "model_reasoning_effort": "high" }`). |
| `acp` | `approvals` | `"auto"` when the agent's own settings approve every action (for example Antigravity's `toolPermission: "always-proceed"`). The driver cannot see those settings, and the interface then says why no approval card appears. |

The other agents need no options: their models, efforts and modes come from the agent itself and are chosen per session
in the composer.

## Examples

| File | For |
|---|---|
| [`any-agent-gui.config.example.json`](../examples/any-agent-gui.config.example.json) | Minimal starting point |
| [`gateway.config.example.json`](../examples/gateway.config.example.json) | LLM gateway / corporate proxy |
| [`api-key.config.example.json`](../examples/api-key.config.example.json) | Anthropic API key |
| [`cloud.config.example.json`](../examples/cloud.config.example.json) | Amazon Bedrock, Google Vertex AI |
| [`multi-profile.config.example.json`](../examples/multi-profile.config.example.json) | Several installations, wrapper scripts |

## Environment variables

| Variable | Purpose |
|---|---|
| `ANY_AGENT_GUI_CONFIG` | Path of the config file |
| `ANY_AGENT_GUI_PORT`, `ANY_AGENT_GUI_CWD`, `ANY_AGENT_GUI_DATA_DIR`, `ANY_AGENT_GUI_WORKSPACE_ROOT` | Same as the options above |
| `ANY_AGENT_GUI_SYSTEM_PROMPT` | Overrides `systemPromptAppend` |
| `ANY_AGENT_GUI_CHROME`, `ANY_AGENT_GUI_ARTIFACTS`, `ANY_AGENT_GUI_EDITOR`, `ANY_AGENT_GUI_AUTO_TITLE` | Same as the options above |
| `CLAUDE_BIN` | Executable for the implicit default profile (when no config file defines profiles) |

## Command line

```
any-agent-gui [--port <n>] [--config <file>] [--cwd <dir>] [--data-dir <dir>] [--open] [--app] [--tray]
```

`--open` opens your default browser; `--app` opens a standalone window using Chrome or Edge (no tabs or address bar);
`--tray` keeps a tray icon (see below). Running `any-agent-gui --app` (or `--open`) while an instance is already up on that
port does not start a second server: it brings the existing window forward (on Windows) or opens the UI again.

## Tray icon and shortcuts

On Windows, `--tray` (or `"tray": { "enabled": true }`) adds a notification-area icon, like the desktop app has:

- **Click** the icon to open the app window. If it is already open, it is brought to the front instead of opening another.
- **Right-click** for the menu: *Open*, *Open in browser*, a live status line (idle / working / waiting for you), *Start with
  Windows*, and *Quit*.
- **Quit** closes the window, stops the server and every running Claude Code process, and removes the icon. If the server
  stops by itself (Ctrl+C, *Quit Any Agent GUI* in the command palette), the tray cleans up the window and removes itself.
- The icon gets a yellow dot while a session waits for your approval.
- **Notifications**: a native Windows notification appears when a session finishes (with the last thing Claude said), needs
  your approval, has a question, or has a plan ready to review. They come from the tray, so they arrive with the window
  closed too. Clicking one opens that conversation. Nothing is shown for the conversation you are reading in a focused
  window. Turn them off, or send a test one, in *Settings → General → Notifications*. Windows' Focus assist / Do not disturb
  can hide them. The first start adds an *Any Agent GUI* entry to your Start menu: Windows labels notifications with the name
  and icon of that shortcut (otherwise they would be labelled "Windows PowerShell"). Without a tray (a browser tab, macOS,
  Linux) the page shows them itself through the browser's Notification API while it is open.
- **Global shortcuts**: `Ctrl+Alt+W` opens or focuses the app window, `Ctrl+Alt+Shift+W` opens the UI in your default
  browser. Change them with `tray.hotkey` / `tray.browserHotkey` (modifiers `Ctrl`, `Alt`, `Shift`, `Win` plus a key such as
  `W`, `Space`, `F9`). If another program already owns a shortcut, the menu shows it as *unavailable*.
- **Start with Windows** adds a hidden shortcut to your Startup folder that runs the same command (same flags and working
  directory, without `--open`/`--app`). Untick it to remove it.

Windows hides new tray icons in the overflow flyout; drag the icon onto the taskbar to keep it visible. The tray host is a
small PowerShell script (`server/tray/tray.ps1`), so there is nothing extra to install. Its log is `tray.log` in the data
directory. macOS and Linux have no tray yet; `--app` and the command palette's *Quit Any Agent GUI* work everywhere.

## Settings stored by Any Agent GUI itself

Some switches are per user and live in `ui-state.json` in the data directory (`~/.any-agent-gui` by default). Change them in
Settings, or with `PUT /api/prefs`:

| Setting (where) | Default | Meaning |
|---|---|---|
| `autoUpdateClaude` (Settings → Updates) | on for new installs | Install a newer Claude Code by itself when no session is working. The update chip is shown either way. |
| `updateChannel` (Settings → Updates) | `latest` | npm channel followed (`latest` or `stable`). |
| `scheduledTasksEnabled` (Settings → Scheduled tasks) | `false` | Global switch; nothing runs, not even *Run now*, while it is off. |
| `resumeInterrupted` (Settings → Resume after restart) | `false` | Continue sessions that were working when Any Agent GUI stopped, a few seconds after the next start. |
| Continue after a usage limit (the banner's switch) | on | Per conversation; sends one *continue* message at the reset time, at most 3 times in a row. |

Besides `ui-state.json`, the data directory holds `resume/` (the list of working sessions), `scheduled-tasks/` (tasks and run
history) and `tray.log`. Claude Code's own files (sessions, memory, `settings.json`) stay in the profile's config
directory. The settings pages write only the key you change and leave the rest of those files alone.
