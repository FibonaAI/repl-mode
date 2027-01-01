# Changelog

## [0.4.0] - 2026-12-31

### Breaking changes

- New `codemode` calls require a non-blank `description` alongside `code`. For Freeform calls, put it on the first line as `// @options: {"description":"List test files"}` and start JavaScript on the next line. `timeout` remains optional. Existing sessions need no migration (#29).

### Added

- OpenCode receives the description as the progress and result title, with a status suffix for errors, timeouts, cancellations, and resets (#29).
- Memory notices warn once at 80% of the REPL limit and again at 95% by default, then reset below 75%. Set `memoryWarningRatio` to adjust the first threshold or use `0` or `null` to disable warnings (#26, #28).
- `maxLineChars` limits long lines in the model’s view to 4,000 characters by default while keeping the area around error carets. Set it to `0` to disable the per-line limit (#25).

### Changed

- The plugin entry point moved from `index.mjs` to `index.ts`. Package installs use the new entry automatically (#27).
- Automatic cleanup removes inactive session outputs older than seven days or beyond a 100 MiB budget, oldest first. It skips active sessions, symlinks, and custom `outputDir` locations (#27).

### Fixed

- Saved output files retain raw subprocess error streams even when the inline view truncates them (#25).
- If an upgrade or removal leaves a running session without its REPL script, the next launch fails immediately with instructions to restart OpenCode (#21).

## [0.3.1] - 2026-12-25

### Changed

- Clarified top-level REPL binding guidance to declare all top-level variables (including imports) with `var` and helpers with `function`—never top-level `const`/`let`—and reinforced the same convention in the persistent-state guideline (#19).
- Guided models to prefer awaiting async subprocesses over blocking `*Sync` calls for long or concurrent commands while retaining the timeout and unawaited-process caveats (#19).

## [0.3.0] - 2026-12-22

### Added

- Configurable `options.maxViewChars` option (default `50000`), validated on plugin load and passed per cell (#14).

### Changed

- Improved inline output formatting: collapse bare `\r` progress frames while preserving CRLF line endings and raw uncollapsed spill files; switch oversized cell output and subprocess error streams to 1/3-head + 2/3-tail line-boundary middle truncation with omitted character/line ranges; share one `maxViewChars` budget across output and errors with a single spill file (#14).
- Surfaced effective output (`maxViewChars`) and memory (`maxMemoryMiB`) limits once to the model (#14).

### Fixed

- Deduplicated subprocess error `output` arrays (`[null, stdout, stderr]`), rendered text streams as bounded multiline blocks with ANSI escape stripping, summarized binary buffers by byte count, and preserved inherited/custom error inspectors (#13).
- Only reported `fullOutputPath` when writing the spill file succeeds, avoiding broken file references on spill failure (#14).

## [0.2.0] - 2026-12-18

### Added

- OpenCode 2.6-aligned `# Code Mode` system prompt catalog rendering (`src/declarations.mjs`) with TypeScript signatures, parameter JSDoc/constraint tags, `Promise<Output>` return types, and `## Tools` / `Other tools` / `## Namespaces` grouping (#9).
- OpenCode 2.6-aligned synchronous BM25F `search(query | { query?, namespace?, limit?, offset? })` global (and `tools.search(...)` alias) with field weighting, `Intl.Segmenter` Unicode/CJK tokenization, plural stemming, 4+ letter prefix matching, brevity boost, and exact path lookup (#9).
- Guarded dot-namespace (`tools.<namespace>.<name>`), unambiguous loose case/punctuation, and callable hybrid tool/namespace routing (`src/tools-proxy.mjs`) (#9).
- Structured `result.output` returns (passing `codemode: true` context), nested `{ type: "file" }` media attachment forwarding, `options.codemode` object metadata (`pinned`, `description`, `input`, `output`), and `ctx.permission.assert` enforcement on third-party plugin tools (#9).
- Real stdio MCP server fixture, expanded unit and real-CLI E2E tests (OpenCode 2.4.3 & 2.6.3), and an opt-in live API smoke runner (`npm run test:smoke`) (#9).

### Changed

- Replaced legacy discovery globals (`ALL_TOOLS`, `searchTools`, `describeTool`, `describeNamespace`) with OpenCode-native `search(...)` (#9).
- Aligned `inlineBudget` default to `0` (hidden direct tools and `pinned` tools are always force-inlined in `# Code Mode`) and kept `codemode.description` fixed without appending `Nested tools:` (#9).
- Clarified top-level `var` / `function` vs `const` / `let` binding rules across REPL cells in the prompt (#8).

### Fixed

- Replaced only `core/codemode` in-place inside `part.metadata.experimental.instructions` instead of splicing the entire system part, preserving sibling instruction blocks (`<available_skills>`, `AGENTS.md`, date, `<env>`, temp-dir) (#9).
- Isolated rendered `# Code Mode` catalogs per transformed `codemode` tool, rechecked cell cancellation after awaiting plugin permission assertions, and preserved ambiguity sentinels across loose alias registrations (#9).
- Formatted uncaught REPL errors with `util.inspect` so subprocess `stdout`/`stderr`, exit status, error causes, and thrown objects are preserved (#4).

## [0.1.0] - 2026-12-17

### Added

- Initial release of `opencode-repl-mode`, replacing OpenCode's built-in stateless Code Mode (`execute`) with a persistent, process-isolated Bun REPL (`codemode`).
- Three tool exposure modes (`on`, `only`, and default `pure`) matching `pi-repl-mode`.
- Support for `image()`, MCP and plugin tool bridging, `freeform` tool protocol, per-cell timeouts, RSS memory limits, and optional `$REPL_ENV` package installs.
