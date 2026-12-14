# AGENTS.md

any-agent-gui is a local web GUI for AI coding agents, built on
[claude-code-gui](https://github.com/msmahdinejad/claude-code-gui) (Wheelhouse). Today it drives Claude Code through the
Claude Agent SDK; drivers for Codex (`codex app-server`), ACP agents (`agy acp` and others) and ZCode
(`zcode app-server`) are planned. The roadmap is in [README.md](README.md#where-this-is-going).

Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) (layout, data flow, extension points) and
[CONTRIBUTING.md](CONTRIBUTING.md) (ground rules) before changing code. Work on agents other than Claude follows
[docs/DRIVERS.md](docs/DRIVERS.md), the design of the driver layer.

## Rules

- Write code that reads like the surrounding code: match its comment density, naming and idiom.
- Keep the fork mergeable with claude-code-gui: make focused changes to its files, put new things in new files or
  modules, and do not rename internal identifiers (the `wh_*` messages, CSS classes, functions, localStorage keys) just
  to match the new name.
- Every user-visible string goes through `t("English source")` and has a Persian entry in `web/js/i18n/fa/`. Use logical
  CSS properties; code, paths and identifiers get `dir="ltr"`, user and model text `dir="auto"`.
- Keep the security model in [SECURITY.md](SECURITY.md): loopback only, same-origin checks, no secrets in the browser.
- `npm run check` (eslint, tests, translation coverage) must pass before you commit. Do not run the `scripts/qa/`
  scripts that send messages unless asked: they call a real model.
- Commits use Conventional Commits (`feat:`, `fix:`, `docs:`, `chore:` …). User-visible changes get a line in
  [CHANGELOG.md](CHANGELOG.md) under `[Unreleased]`.
