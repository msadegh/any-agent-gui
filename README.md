<h1 align="center">any-agent-gui</h1>

<p align="center">
  <strong>One desktop-class interface for AI coding agents: Claude Code, Codex, Antigravity, ZCode and more.</strong><br>
  Runs on your machine, in your browser or as a standalone window, with first-class right-to-left support.
</p>

<p align="center">
  <a href="https://github.com/msadegh/any-agent-gui/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/msadegh/any-agent-gui/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
  <img alt="Node 20+" src="https://img.shields.io/badge/node-%E2%89%A520-339933.svg">
  <a href="CONTRIBUTING.md"><img alt="PRs welcome" src="https://img.shields.io/badge/PRs-welcome-brightgreen.svg"></a>
  <a href="README.fa.md"><img alt="فارسی" src="https://img.shields.io/badge/%D9%81%D8%A7%D8%B1%D8%B3%DB%8C-README-orange.svg"></a>
</p>

<p align="center">
  <img src="docs/images/chat-dark.png" alt="Wheelhouse showing a Claude Code conversation with tool calls and an approval prompt" width="900">
</p>

> **Work in progress.** any-agent-gui is built on [claude-code-gui](https://github.com/msmahdinejad/claude-code-gui), the
> app called Wheelhouse, by [msmahdinejad](https://github.com/msmahdinejad). For now it is that app as of version 0.10.0:
> it works with Claude Code only, and the rest of this page describes it. Support for more agents is on the way; see
> [Where this is going](#where-this-is-going).

Wheelhouse puts a polished interface on top of the **real Claude Code executable**. Nothing is re-implemented: it drives
the official [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview), so sessions, settings, skills, MCP
servers, plugins, hooks and permissions behave exactly as they do in the terminal, and your existing configuration just
works. It never talks to the model API itself and never alters a request.

> Wheelhouse is an independent, community project. It is not affiliated with, endorsed by or sponsored by Anthropic.
> "Claude" and "Claude Code" are trademarks of Anthropic, PBC.

## Where this is going

The same interface for whichever coding agent you pick for a session. Each agent CLI below has a machine-readable
protocol, so the GUI drives the real executable, as it does with Claude Code today:

| Agent | Connection | Status |
|---|---|---|
| Claude Code | [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview) | Works (from Wheelhouse) |
| Codex | `codex app-server` (JSON-RPC over stdio) | Planned |
| Antigravity | `agy acp` ([Agent Client Protocol](https://agentclientprotocol.com)) | Planned |
| ZCode | `zcode app-server` (ZCode Protocol over stdio) | Planned |
| Other ACP agents | Agent Client Protocol | Planned |

Each agent gets a driver that turns its events into one shared conversation format and declares what the agent
supports. Features an agent lacks are turned off in its sessions, so the Claude-specific pages (`settings.json`,
`CLAUDE.md` memory, hooks, plugins, usage limits, updates) stay Claude-only until the other agents have an equivalent.

Roadmap:

1. Its own name, port and data folder, so it runs next to Wheelhouse.
2. A driver layer, with the Claude Agent SDK as the first driver and no change in behavior.
3. Drivers for Codex, then ACP (Antigravity and other ACP agents), then ZCode.
4. Choosing the agent when starting a session, with the interface adapting to what that agent supports.

## Why

- **A real workspace, not a terminal.** Conversations, diffs, approvals, tasks, git and files side by side.
- **Bring your own connection.** Point it at any Claude Code installation, wrapper script, gateway, API key, Bedrock or
  Vertex through a small config file with switchable [profiles](docs/CONFIGURATION.md).
- **Right-to-left done properly.** Persian and Arabic text, mixed with English and code, renders correctly everywhere:
  per-block direction, logical layout, native digits. Left-to-right users get the mirror image. The UI ships in English
  and Persian and is easy to extend.
- **Local and private.** The server binds to `127.0.0.1`, checks the origin of every request and needs no account.

## Features

**Conversation**
- Streaming replies with Markdown, tables, syntax-highlighted code, collapsible thinking and rich tool cards (Bash,
  Edit/Write diffs, Read, search, web, tasks, sub-agents, MCP).
- Approval prompts with *allow once / always allow… / deny with a reason*, question forms, plan review, MCP elicitations.
- Images (paste, drag, attach), `@file` mentions, `/` commands and skills, message queue, interrupt, fork and rewind.

**Control**
- Model, effort and extended-thinking picker fed by your account's real model list, switchable mid-session.
- Permission modes: ask, accept edits, plan, auto, don't ask, and (opt-in) bypass.
- Sessions grouped by project, searchable, pinnable, renameable, resumable. **New folder** sessions get their own folder
  automatically, like the desktop app.

**Like a desktop app**
- Standalone window (`--app`), plus on Windows a **tray icon** (`--tray`) with open / open in browser / start with Windows /
  quit, a status dot when Claude waits for you, and global shortcuts (`Ctrl+Alt+W` app window, `Ctrl+Alt+Shift+W`
  browser). Details in [docs/CONFIGURATION.md](docs/CONFIGURATION.md#tray-icon-and-shortcuts).
- Native notifications when Claude finishes, needs approval or asks a question, even with the window closed; a click opens
  the conversation.
- Links in the conversation open as a tab in the browser you already use, not in a new window. Optionally give Claude the
  Chrome you already have open (*Claude in Chrome*) instead of letting it start another one.

**Workspace panels**
- **Changes**: stage, commit, branches, history, unified/split diffs, push / pull / stash, a pull-request card (with the
  GitHub CLI) and a list of git worktrees you can clean up. **Files**: tree, preview, edit, `@`-reference.
- **Terminal**: a real pseudo-terminal (colors, interactive programs, tabs, shell chooser; optional `node-pty`).
  **Preview**: a local web app (or HTML/PDF file) next to the conversation, started from `.claude/launch.json`.
- **Context**, **Usage**, **Tasks**, **Activity**, **Checkpoints**.
- **Split view**: a second conversation beside the main one, with its own message box and approval cards.

**Keeping Claude Code current**
- A chip tells you when a newer Claude Code exists; *Update and relaunch* installs it next to the old one, verifies it
  and swaps it in (rolling back on failure). Optional automatic updates.

**Configuration, no hand-editing required**
- All 168 keys of the official settings reference with search, validation and per-scope editing (user / project /
  local); permissions, environment variables (349 suggestions), hooks, output styles, MCP servers, plugins, skills,
  slash commands, agents and the raw `settings.json`.
- **Memory**: `CLAUDE.md`, path-scoped rules and Claude's own auto memory. **Keyboard shortcuts** (`keybindings.json`) and
  **themes** editors. **Diagnostics** (`doctor`, `auth status`, `mcp list`).
- **Scheduled tasks** (off by default, safe modes only), **prompt history** (`Ctrl+R`), a `!` local shell mode, automatic
  continue after a usage limit, `/limit-reset`, and optional resume of sessions interrupted by a restart.

Every feature, with screenshots and how to turn it on, is in the **[feature guide](docs/GUIDE.md)**. See
[docs/FEATURES.md](docs/FEATURES.md) for the full coverage table, including what is not built.

<p align="center">
  <img src="docs/images/chat-rtl-light.png" alt="Right-to-left Persian interface, light theme" width="440">
  <img src="docs/images/settings.png" alt="Settings dialog" width="440">
</p>
<p align="center">
  <img src="docs/screenshots/01-settings-all-keys.jpg" alt="All Claude Code settings with search" width="290">
  <img src="docs/screenshots/12-terminal.jpg" alt="The real terminal" width="290">
  <img src="docs/screenshots/16-split-view.jpg" alt="Split view" width="290">
</p>
<p align="center"><sub>The screenshots show a throwaway demo project, not a real one.</sub></p>

## Quick start

Requirements: **Node.js 20+** and Claude Code available on your machine (installed and signed in, or configured through
a profile). If no `claude` executable is found, the binary bundled with the Agent SDK is used.

```bash
git clone https://github.com/msadegh/any-agent-gui.git
cd any-agent-gui
npm install
npm start -- --open        # or: npm start -- --app   (standalone window via Chrome/Edge)
```

Then open <http://127.0.0.1:4173>. Useful flags: `--port`, `--config`, `--cwd`, `--data-dir`, `--tray` (see `wheelhouse --help`).
To quit completely, use the tray icon's *Quit*, the command palette's *Quit Wheelhouse*, or `Ctrl+C` in the terminal.

To run it from anywhere, `npm link` inside the checkout puts a `wheelhouse` command on your `PATH`.

Until it has its own name, it shares Wheelhouse's port (4173), data folder (`~/.wheelhouse`) and `wheelhouse` command.
To run both at once, start this one with `npm start -- --port 4174 --data-dir ~/.any-agent-gui`.

### Connect it to *your* Claude Code

With no configuration Wheelhouse runs `claude` from your `PATH` and uses your existing login. For anything else, create
`wheelhouse.config.json` (or `~/.wheelhouse/config.json`):

```jsonc
{
  "defaultProfile": "gateway",
  "defaults": { "model": "sonnet", "permissionMode": "auto", "effort": "high" },
  "profiles": {
    "gateway": {
      "label": "Company gateway",
      "command": "claude",                         // any executable that speaks Claude Code's protocol
      "configDir": "~/.claude-gateway",            // keeps sessions/settings separate
      "env": {
        "ANTHROPIC_BASE_URL": "https://llm-gateway.example.com",
        "ANTHROPIC_CUSTOM_HEADERS": "X-Api-Key: ${GATEWAY_KEY}"   // secrets stay in your environment
      }
    }
  }
}
```

Switch profiles any time in **Settings → Connection**, which also tests them. Ready-made examples for gateways, API
keys, Bedrock, Vertex and wrapper scripts are in [`examples/`](examples); the full reference is
[docs/CONFIGURATION.md](docs/CONFIGURATION.md).

## Keyboard

| | |
|---|---|
| `Enter` / `Shift+Enter` | Send / new line (switchable to `Ctrl+Enter`) |
| `Esc` | Stop the current response |
| `/` · `@` | Commands and skills · file mentions |
| `Ctrl+K` | Command palette |
| `Ctrl+B` · `Ctrl+.` | Toggle sidebar · inspector |
| `Ctrl+Shift+O` · `Ctrl+,` | New session · settings |
| `Ctrl+F` | Find in conversation |

## How it works

```
 Browser UI  ⇄  Wheelhouse server (127.0.0.1)  ⇄  Claude Agent SDK  ⇄  claude (your executable)  ⇄  your model provider
```

The server keeps one long-lived `claude` process per active session and forwards its messages to the browser untouched;
the UI folds them into a conversation model. Details and extension points: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
Security model and hardening notes: [SECURITY.md](SECURITY.md).

## Development

```bash
npm install
npm run check      # eslint + tests + translation coverage
npm run dev        # restart the server on changes (the web app needs only a reload)
```

The front end is plain ES modules with no build step. The only generated file is `web/vendor/md.js`
(`npm run build:vendor`). Features are self-contained modules dropped into `web/js/features/`; see
[CONTRIBUTING.md](CONTRIBUTING.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Translations live in
`web/js/i18n/<lang>/`; adding a language is one file per feature area.

## Status

Early (`0.x`). With Claude Code it is usable day to day, as Wheelhouse is; support for other agents is in progress (see
[Where this is going](#where-this-is-going)). The file layout and config format may still change between minor versions.
Known limitations are listed in [docs/FEATURES.md](docs/FEATURES.md).

## License and credits

[MIT](LICENSE). any-agent-gui is built on [claude-code-gui](https://github.com/msmahdinejad/claude-code-gui) by
[msmahdinejad](https://github.com/msmahdinejad), also MIT; its full history is kept in this repository. Third-party
components and their licenses: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
