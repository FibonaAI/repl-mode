# Changelog

## [0.5.0] - 2026-12-31

### Breaking changes

- New `codemode` calls require a non-blank `description` alongside `code`. For Freeform calls, put it on the first line as `// @options: {"description":"List test files"}` and start JavaScript on the next line. `timeout` remains optional. Existing sessions need no migration (#29).

### Added

- Pi shows the description in the collapsed call header. Expand the call to see the code. Older calls without a description still show a code preview (#29).
- Memory notices warn once at 80% of the REPL limit and again at 95% by default, then reset below 75%. Set `memoryWarningRatio` to adjust the first threshold or use `0` or `null` to disable warnings (#26, #28).
- `maxLineChars` limits long lines in the model’s view to 4,000 characters by default while keeping the area around error carets. Set it to `0` to disable the per-line limit (#25).

### Changed

- In `only` and `pure` modes, discover tools with `await api(...)` instead of calling Pi’s `tool_search` directly (#24).
- Automatic cleanup removes inactive session outputs older than seven days or beyond a 100 MiB budget, oldest first. It skips active sessions, symlinks, and custom `outputDir` locations (#27).

### Fixed

- Saved output files retain raw subprocess error streams even when the inline view truncates them (#25).
- Repeated timeouts and cancellations can interrupt synchronous JavaScript without losing REPL state, and forced resets preserve the reason for interruption (#22).
- Compaction notices no longer modify Pi’s stored conversation summary (#23).
- If an upgrade or removal leaves a running session without its REPL script, the next launch fails immediately with instructions to reload or restart Pi (#21).

## [0.4.1] - 2026-12-25

### Changed

- Clarified top-level REPL binding guidance to declare all top-level variables (including imports) with `var` and helpers with `function`—never top-level `const`/`let`—and reinforced the same convention in the persistent-state guideline (#19).
- Guided models to prefer awaiting async subprocesses over blocking `*Sync` calls for long or concurrent commands while retaining the timeout and unawaited-process caveats (#19).

## [0.4.0] - 2026-12-22

### Added

- Pi’s `models.*` API across all REPL modes (`on`, `only`, `pure`): `models.getModelsOfType()`, `models.getAvailableOfType()`, `models.getModelOfType()`, `models.classify()`, and `models.generateImages()` through the host session registry, with host-only credentials, a shared four-call concurrency limit, per-cell cancellation, immutable usage aggregation, cost rendering, and unshown-image reminders (#17).

### Changed

- Synced Pi’s `model-globals` (`createModelGlobals`, `combineUsage`, `formatCall`, `formatCost`) and `image-process` (`processImage`) via `pi/scripts/sync-pi-codemode.mjs`, verified by `pi/tests/loadout-parity.test.mjs` alongside `MODEL_METHODS` parity (#17).
- Delegated `images.blockImages` filtering to Pi’s global `convertToLlmWithBlockImages` pipeline and removed unused `imageUnsupportedByModel` tool details (#17).

### Fixed

- `image()` now saves and deduplicates original image bytes before preparing inline previews with Pi’s image utilities; failed previews omit the image block without discarding the saved original path (#17).
- Preserved `ok` status for nested tool calls that finish successfully after cell abort (#17).

## [0.3.0] - 2026-12-22

### Added

- Configurable `replMode.maxViewChars` setting (default `50000`), passed per cell so changing it across `/reload` preserves the live REPL (#14).
- Pi 1.11+ `ToolDefinition.directCallError` support (`getReplDirectCallError`) so direct calls to script-only (`codemode`, unloaded `deferred`, or MCP) tools guide the model to `await tools.<id>(args)` in `codemode` instead of returning a generic not-found error, while respecting `pure`-mode exclusions (#15).

### Changed

- Improved inline output formatting: collapse bare `\r` progress frames while preserving CRLF line endings and raw uncollapsed spill files; switch oversized cell output and subprocess error streams to 1/3-head + 2/3-tail line-boundary middle truncation with omitted character/line ranges; share one `maxViewChars` budget across output and errors with a single spill file (#14).
- Surfaced effective output (`maxViewChars`), memory (`maxMemoryMiB`), and timeout limits once to the model, unified timeout messages to seconds, and clarified top-level `var` / `function` vs `const` / `let` binding rules across REPL cells (#8, #14).
- Synced vendored `@earendil-works/pi-codemode` (`discovery.js`, `discovery.d.ts`) to Pi `1.11.0` and expanded exposure, error-handling, CLI E2E, and live smoke test coverage (#10, #15).

### Fixed

- Deduplicated subprocess error `output` arrays (`[null, stdout, stderr]`), rendered text streams as bounded multiline blocks with ANSI escape stripping, summarized binary buffers by byte count, and preserved inherited/custom error inspectors (#13).
- Guarded Pi tool registration, `promptGuidelines`, `prepareLoadout`, and `session_start` against invalid limit settings so bad configuration surfaces cleanly at execution time instead of breaking extension load (#14).
- Renamed `pi/README.zh-CN.md` to `pi/README-zh-CN.md` so npm packages and displays English `README.md` directly without a staging step (#12).

## [0.2.0] - 2026-12-18

### Added

- Pi 1.10 `<codemode>` system prompt section support (`event.systemPromptOptions.sections.codemode`), surfacing deferred and pending tool namespaces without leaking deferred tool schemas and allowing `builtin:mcp` to deduplicate `<mcp_servers>` (#3, #6).
- `api()` discovery helper, loose case/punctuation and `__` dot-namespace `tools.*` routing (e.g. `tools.mcp.<server>.<tool>`), and on-demand waiting for slow-connecting `pendingNamespaces` (#6).
- Real `pi` CLI + stdio MCP E2E tests and an opt-in live API smoke runner (`npm run test:smoke`) (#6).

### Changed

- Aligned `replMode.inlineBudget` default to `0` (matching Pi 1.10); active `direct` tools hidden in `only`/`pure` modes remain force-inlined in `<codemode>` (#6).
- Documented disabling Pi's built-in `codemode` (`-builtin:codemode`) to silence the startup conflict warning (#5).

### Fixed

- Reported Node 25.9+/26 REPL runtime errors immediately via `repl` `options.handleError` instead of hanging until cell timeout (#2).
- Formatted uncaught REPL errors with `util.inspect` so subprocess `stdout`/`stderr`, exit status, error causes, and thrown objects are preserved (#4).

## [0.1.0] - 2026-12-17

### Added

- Initial release of `pi-repl-mode`, replacing Pi's built-in stateless `codemode` with a persistent, process-isolated Node.js REPL.
- Three tool exposure modes (`on`, `only`, and default `pure`) configured via `replMode.mode` or `--repl-mode`.
- Support for `image()`, MCP tools, extension tools, `freeform` tool protocol, per-cell timeouts, RSS memory limits, optional `$REPL_ENV` package installs, and hot handoff across `/reload`.
