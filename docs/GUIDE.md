# Feature guide

What Any Agent GUI can do beyond a chat window, and how to turn each thing on. Every screenshot comes from a throwaway
demo workspace (a made-up project in an empty folder), so nothing in them is a real project or account.

Contents: [Updates](#updating-claude-code) · [All settings](#every-claude-code-setting) · [Memory](#memory-claudemd-rules-auto-memory) ·
[Shortcuts, themes, environment](#keyboard-shortcuts-themes-environment-diagnostics) · [Scheduled tasks](#scheduled-tasks) ·
[Conversation](#the-conversation) · [Message box](#the-message-box) · [Terminal and preview](#real-terminal-and-preview) ·
[Split view](#split-view) · [Git](#git-and-worktrees) · [Resume after restart](#resume-after-a-restart) ·
[Limit resets](#limit-resets) · [Not available](#what-is-not-available)

## Updating Claude Code

Claude Code only knows the models and features that existed when it was built, so keeping it current matters. When a
newer version is published, a chip next to the title says so, whether or not automatic updates are on.

![The update dialog](screenshots/07-update-dialog.jpg)

1. Click the chip *Claude Code X available · Update*.
2. *Update and relaunch* downloads the new version with a progress bar. Sessions running the old version are restarted
   and continue on your next message.

![Download progress](screenshots/08-update-progress.jpg)

**Automatic updates** are a switch in *Settings → Updates* (on by default for new installs; turn it off if you prefer to
click).

**How it stays safe.** The new version is installed next to the old one, checked (the binary exists, is large enough and
`--version` matches), and only then swapped in by renaming folders. If anything fails, the old version is restored by
renaming back, which needs no network. An interrupted swap is recovered at the next start. A Claude Code window open in
a terminal locks the files on Windows; the dialog then asks you to close it and try again.

## Every Claude Code setting

*Settings* has pages for the keys of the official settings reference, 168 in all: models and responses, terminal and
interface, context/git/privacy, auto mode and sandbox, workflows/skills/MCP, sessions and accounts, plus an
*All Claude Code settings* page with search.

![All settings with search](screenshots/01-settings-all-keys.jpg)

- Switch between **User** (every project), **Project** (committed) and **Local** (just you) at the top.
- Each row shows what the key does, a link to the docs, its documented default, a *Reset* button and a badge when
  another scope or a managed policy also sets it.
- Input is validated against the documented type before it is saved. Only the key you change is written, so unknown
  keys and the rest of the file are left alone. Keys that Claude Code reads only from user settings are locked in
  project/local scope.
- Permissions, hooks, environment, output styles and plugins have their own pages; the settings pages link to them.

## Memory: CLAUDE.md, rules, auto memory

*Settings → Memory* has three tabs because Claude Code has three kinds of memory.

![Auto memory](screenshots/02-memory-auto.jpg)
![Rules](screenshots/03-memory-rules.jpg)

- **CLAUDE.md** (user, project, local): the instructions you write. *Create with /init* asks Claude for a first draft.
- **Rules**: one file per topic in `.claude/rules/`. Add `paths` (for example `src/api/**/*.ts`) and the rule loads only
  when Claude works with matching files.
- **Auto memory**: notes Claude writes for itself. The page finds the project's memory folder the way Claude Code does
  (git root, `autoMemoryDirectory`, `CLAUDE_CODE_PROJECT_DIR_NAME`), shows whether auto memory is on (with a switch), the
  `MEMORY.md` index, and every topic file. Only the first 200 lines / 25 KB of the index load each session, and the
  page warns when you get close. View, edit, create and delete memories; deleting asks first and offers to remove the
  index line too.

## Keyboard shortcuts, themes, environment, diagnostics

![Keyboard shortcuts](screenshots/04-keyboard-shortcuts.jpg)
![Themes](screenshots/05-themes.jpg)

- **Keyboard shortcuts** edits `keybindings.json`: 27 contexts, 145 actions, chord syntax checked, override or unbind
  (`null`). The terminal CLI reads the same file.
- **Themes** edits `themes/*.json`: create, duplicate, edit with swatches and a preview. Select one with `/theme` or
  the `theme` setting.
- **Environment** edits the `env` block of `settings.json` and suggests 349 documented variables with descriptions;
  secrets are masked.
- **Diagnostics** shows the Claude Code version, `claude auth status`, `mcp list`, `doctor`, the executable, profile,
  config folder and the update status in one place.

## Scheduled tasks

Recurring prompts that Any Agent GUI starts as sessions, like Claude Desktop's scheduled tasks. They run only while
Any Agent GUI is open.

![Scheduled tasks](screenshots/06-scheduled-tasks.jpg)

1. *Settings → Scheduled tasks*. The global switch is **off by default**; nothing runs, not even *Run now*, until you
   turn it on.
2. *New task*: name, prompt, folder, frequency (manual, hourly, daily, weekdays, weekly), time, model, permission mode.
3. Try *Run now* on a small read-only task first. Every run is a new session and appears in the session list.

### Run inside an existing session

For work that belongs in one conversation (a weekly report that builds on the same session's history and style), choose
*Where to run → Inside an existing session* in the task editor:

- Pick one of your recent sessions (title and folder are shown) or paste a session id. The task runs in the session's own
  folder, which Any Agent GUI reads from the session. The session must exist and must not be archived: otherwise the task is
  refused when you save it, and a run that finds the session deleted or archived later is logged as *Failed* with the reason
  (the task shows *Session missing* or *Session archived*). Nothing is ever started in a new session by mistake.
- At the scheduled time the prompt is added to that session's **send queue**, exactly like a message you typed while
  Claude was working. If the session is idle it is sent at once. If Claude is in the middle of a turn, or a usage limit
  holds the session, the prompt waits in the queue (the *Waiting* badge; the queue is visible in the session) and goes out
  when the session is free. A closed session is opened again (resumed) to receive it. Nothing is interrupted.
- A prompt like `/weekly-report team` is sent as typed, so slash commands and skills work.
- Times are read in the computer's time zone (shown on the page; for example Asia/Tehran). A run that was missed because
  Any Agent GUI was closed is made up once after the restart, like any task (the latest missed time, within 7 days).
- Two tasks for one session simply wait in the same queue, one after the other. A run is skipped if the same task's previous
  run is still waiting.
- The run log records the status and the session id as for any run (*Open session* jumps to it). *Waiting* turns into
  *Running* when the prompt is sent and into *Succeeded* or *Failed* when Claude's turn ends. A turn that has not ended after
  60 minutes is logged as *Timed out* (the session is left alone); a prompt that waited 12 hours is withdrawn. *Stop*
  removes a waiting prompt, or interrupts the turn if it is already working.
- The queue is kept by the server, so a waiting prompt survives a restart of Any Agent GUI and its run carries on. The
  session keeps its own model and permission mode (the task's model, permission mode, turn limit and worktree settings
  do not apply), and nobody refuses permission requests for you: if Claude asks, the request waits in the session.
- Queues drain under the connection profile that was active when the prompt was added, so keep the profile that owns the
  session active (for example `work`) when the task fires.

Safety: only `plan` (default), `acceptEdits`, `dontAsk` and `auto` are accepted; bypass and ask-every-time are refused for
unattended runs. One run at a time, at most 40 turns per run (configurable up to 200), a run is stopped after 60
minutes, and a permission request nobody answers within 10 minutes is refused. After a restart a missed run is made up
once (at most 7 days back). The last 50 runs of each task are kept. Each run uses your account's usage.

## The conversation

![A tool result image and the goal chip](screenshots/09-tool-image-and-goal.jpg)

- Images that tools return (Read on a picture, browser screenshots) are shown, with a viewer.
- `/goal` shows a chip with the condition, turn count, last reason and a *Clear* button.
- A refused reply that fell back to another model removes the retracted messages and offers *Edit and retry*.
- API failures are one message that updates in place: the HTTP status in words, the attempt, when the next try
  happens, and whose side the fault is on.
- Background subagents show their real state (running, current step, tools used, time) and a strip under the
  conversation lists everything still running.
- Cards for Workflow, ReportFindings (with *Fix this*), Artifact, PushNotification, SendUserFile and worktree tools.
- PDFs (up to 10 MB) and text/code files (up to 500 KB) can be attached next to images.
- The model picker has *Speed and extras* (fast mode, ultracode, advisor) where the model supports them, and it keeps
  models you used that the CLI does not list (the *Fable* row follows the newest Fable that answered).
- Sessions can carry one tag; filter by tag and sort by activity, creation or name in the sidebar.

## The message box

![Prompt history](screenshots/10-prompt-history.jpg)
![Local shell mode](screenshots/11-local-shell.jpg)

- **`Ctrl+R`** searches the prompts you sent in earlier sessions (read from Claude Code's `history.jsonl`), for this
  folder or all folders. `Enter` puts one in the box.
- **`!` shell mode**: a message starting with `!` runs on this machine in the session's folder and is **not** sent to
  Claude. *Send output to Claude* shares the result when you want to.
- **Message queue**: a message sent while Claude works (or while a usage limit holds the session, or while earlier
  messages still wait) is queued above the box. The **server** keeps the queue (`<dataDir>/outbox`), so it survives a
  restart or a closed window, and sends the next message as soon as the session is free, whether or not the
  conversation is on screen. Each waiting message can be edited (back into the box), sent now (interrupting the turn)
  or removed. A send that fails is retried (after 15 s, 1 min and 5 min), then paused with *Try again*.
- **Drafts**: what you type (attachments included) is saved on the server as well as in the browser, so it is back
  after a restart, in another window or on another address.
- **Usage limits**: when a claude.ai limit stops a turn, the queue is held and a banner says *Usage limit reached —
  continue automatically at HH:MM*. At the reset the server first sends one message asking Claude to continue the cut-off
  turn (**on by default**, at most 3 in a row; switch it off in the banner), and the queued messages follow once that
  turn has finished. *Send now* in the banner skips the wait. All of this runs on the server: no window has to be open.
- **Status dot**: a session stays orange (working) after its turn ends while subagents it started in the background
  are still running (subagents, or shells such as a test run), and only then turns green; the *finished* notification
  waits for them too. Watchers that Claude Code marks as not activity do not count.

## Real terminal and preview

![The terminal](screenshots/12-terminal.jpg)

- **Terminal** is a real pseudo-terminal (ConPTY on Windows, via the optional `node-pty` package, with xterm.js):
  colors, history, interactive programs, tabs and a shell chooser (PowerShell, PowerShell 7, Bash, Command Prompt).
  Without `node-pty` the previous basic runner is used and labelled *Basic terminal*. At most 6 terminals; one with
  no viewer and no input for 2 hours is closed.

![Preview](screenshots/13-preview.jpg)

- **Preview** shows a local web app next to the conversation: type a port, or define dev servers in
  `.claude/launch.json` (`name`, `runtimeExecutable`, `runtimeArgs`, `port`) and press *Start* (the first run of a
  command shows it for confirmation). Project HTML and PDF files can be opened too. Device widths: desktop, tablet,
  phone. Only `localhost`/`127.0.0.1` can be framed (a CSP `frame-src` allows nothing else), never Any Agent GUI's own
  port, and HTML files run without scripts unless you tick *Allow scripts*.

## File links and the file editor

Every file path Claude mentions is a link (in answers, markdown links, tool cards), as in Claude Desktop. Any Agent GUI
first asks the server which paths really exist, so prose like `and/or` or a missing file never becomes a link.

- **Click** opens the file beside the chat: HTML and PDF of the project in **Preview**, artifacts in **Artifacts**,
  everything else in **Files** (at the mentioned line, e.g. `src/app.js:42`). `Ctrl`+click opens it in your editor.
- **Right click** shows Claude Desktop's menu: *Attach as context* (adds `@path` to the message), *Open in editor*
  (VS Code, Cursor or Windsurf; set `editor` in the config for another one), *Show in File Explorer / Finder*,
  *Open in default app* (documents and media only), and *Copy* the absolute path, relative path or file name.
- In **Files**, *Edit* turns on a highlighted editor (`Tab`/`Shift+Tab` indent, `Ctrl+S` saves). Files outside the
  project folder are read-only. If the file changed on disk after you opened it (Claude edited it, for example), saving
  asks: *Keep editing*, *Discard my edits* (load the disk version) or *Overwrite*.

![File link menu](screenshots/17-file-links-menu.png)
![Editor](screenshots/18-files-editor.png)
![Changed on disk](screenshots/19-save-conflict.png)

## Artifacts

Ask Claude for a page, dashboard, chart, diagram or document and it appears in the **Artifacts** tab, like artifacts in
Claude Desktop. How it works: with *Settings → Model & behavior → Artifacts* on (default), Claude is told to write each
deliverable as one self-contained file in `.wheelhouse/artifacts/` of the project (`.html`, `.svg`, `.md` or `.mmd`
for Mermaid) and to edit the same file to revise it. Every new content is kept as a version (up to 50), so you can
switch between versions, compare, and *Make this the newest* to go back. `.wheelhouse/` is kept out of `git status`.

- HTML runs in a sandbox: no network, no access to Any Agent GUI, its storage or its API. For charts Claude can use the
  bundled Chart.js (`<script src="/vendor/chart.umd.js">`).
- *Open as artifact* on an `html`, `svg` or `mermaid` code block in a reply turns that block into an artifact.
- The panel opens by itself when Claude writes an artifact while working (turn off with *Open new artifacts
  automatically*). *Ask Claude to change it* puts the file into the message box.
- Claude Code's own `Artifact` tool publishes to claude.ai (needs a claude.ai account); the Artifacts panel is local and
  works with any connection profile.

![Artifact versions](screenshots/20-artifact-versions.png)
![Markdown with Mermaid](screenshots/21-artifact-markdown-mermaid.png)

## Split view

![Two conversations side by side](screenshots/16-split-view.jpg)

Open a second conversation beside the main one: sidebar session menu → *Open in split view*, or `Alt`+click a session
(window at least 1100 px wide). Drag the divider (double-click resets it). The second pane has its own message box and
Stop button and shows approval/question/plan cards, so a background session can be answered there. *Swap with main*
exchanges the two. A message sent there while Claude works is queued like in the main box (the queue list, attachments
and slash commands are in the main message box). Notifications stay quiet
for a conversation you can see in either pane.

## Git and worktrees

In the *Changes* panel: push, pull (fast-forward only) and stash with plain error messages; a pull request card when
the GitHub CLI (`gh`) is installed (status, checks, create, open in the browser); and a list of the repository's git
worktrees, including Claude Code's `.claude/worktrees/`, with size, branch and state and a *Remove* button (a dirty
worktree needs a second confirmation). Arguments are passed to git individually and checked; nothing from your text
goes through a shell.

## Resume after a restart

If Any Agent GUI is restarted (an update, a crash, a reboot) while a session is working, that turn is cut off. Any Agent GUI
keeps a small list of sessions that are working, so at the next start it can offer to continue them.

![The offer after a restart](screenshots/14-resume-dialog.jpg)
![The settings page](screenshots/15-resume-settings.jpg)

- At start, a dialog lists the interrupted sessions: *Continue them*, *Not now* or *Dismiss*. They stay in
  *Settings → Resume after restart* for a few hours.
- The switch *Continue interrupted sessions by themselves* is **off by default**. When on, sessions interrupted in the
  last 30 minutes are continued a few seconds after start: at most 3, each once. Each gets one message that asks it to
  check what already finished, then go on.
- Scheduled runs are never continued this way, and a session you stopped yourself is not on the list.
- A turn cut off in the middle of a deploy, push or migration may have stopped half-way; look at those sessions.

## Learning

*Settings → Learning* shows what Claude learned from your sessions, when the profile's config folder has a
`learning/` folder written by hooks (any hook setup that follows this layout works):

- `learning/inbox.jsonl`: one JSON object per line (`id`, `ts`, `type` such as `correction`, `explicit` or
  `skill-candidate`, `status` `pending`/`applied`/`skipped`, `cwd`, `text`). Pending lessons can be skipped or put
  back; *Review with /reflect* puts `/reflect` in the message box for a skill of that name to process them.
- `learning/skill-usage.jsonl`: one line per Skill call (`ts`, `skill`, `failed`), counted over 60 days next to
  every skill whose frontmatter has `metadata.origin: learned`.
- `learning/garden/*.md`: upkeep reports.
- When the config folder is a git repository, its recent commits are listed and each change can be opened.

## Limit resets

The *Reset for free* resets of a claude.ai account can only be used through Claude Code itself. `/limit-reset` (or
*Usage → Limit resets…*) opens Claude Code 2.1.322 or newer in a new terminal window, signed in as the chosen profile,
with `/limit-reset` or `/limit-reset fable|full|5-hour|weekly`. Each button asks first because a reset may be used
right away. Any Agent GUI cannot list an account's resets. Resets belong to one account, and Anthropic has not enabled the
command for every plan (it answers *Unknown command* where it is off).

## What is not available

- **MCP resources** (listing and `@server:uri` completion): the Agent SDK offers no way to list them. A hand-typed
  `@server:uri` still reaches Claude Code, which resolves it itself.
- Automatic continue after a usage limit, the held queue and scheduled tasks were tested against a fake session manager
  and injected events, not with a real limit; try them once on a cheap task.
- `node-pty` has no prebuilt binaries for Linux, where it is compiled on install; if that fails the basic terminal is
  used.
- Preview of an HTML file does not load its relative images and styles.

See [FEATURES.md](FEATURES.md) for the full coverage table and [CONFIGURATION.md](CONFIGURATION.md) for settings.
