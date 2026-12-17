# Changelog

## [0.1.0] - 2026-12-17

### Added

- Initial release of `pi-repl-mode`, replacing Pi's built-in stateless `codemode` with a persistent, process-isolated Node.js REPL.
- Three tool exposure modes (`on`, `only`, and default `pure`) configured via `replMode.mode` or `--repl-mode`.
- Support for `image()`, MCP tools, extension tools, `freeform` tool protocol, per-cell timeouts, RSS memory limits, optional `$REPL_ENV` package installs, and hot handoff across `/reload`.
