# Changelog

## [0.1.0] - 2026-12-17

### Added

- Initial release of `opencode-repl-mode`, replacing OpenCode's built-in stateless Code Mode (`execute`) with a persistent, process-isolated Bun REPL (`codemode`).
- Three tool exposure modes (`on`, `only`, and default `pure`) matching `pi-repl-mode`.
- Support for `image()`, MCP and plugin tool bridging, `freeform` tool protocol, per-cell timeouts, RSS memory limits, and optional `$REPL_ENV` package installs.
