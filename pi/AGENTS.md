# AGENTS.md (`pi-repl-mode`)

Package-specific guidance for `pi/`. See root `AGENTS.md` for the shared cross-package contract and repository-level commands.

## Overview

`pi-repl-mode` is a Pi extension (`Pi 1.6.0+`, Node.js `>=22.19.0`) that replaces Pi's built-in QuickJS `codemode` with a persistent, process-isolated standard Node.js REPL. TypeScript under `pi/src/` uses `.ts` import extensions and runs directly via Pi's loader / Node type-stripping (no build step). Peer dependencies (`@earendil-works/pi-agent-core`, `pi-ai`, `pi-coding-agent`, `pi-tui`, `typebox`) come from the host Pi; runtime npm dependencies are zero.

## Layout

- `src/index.ts` — Extension entry point (`createReplModeExtension`, default export). Wires `codemode` registration, runtime lifecycle, and hooks (`session_start`, `before_agent_start`, `turn_end`, `session_compact`, `session_tree`, `session_shutdown`).
- `src/config.ts` — CLI flag registration (`--repl-mode`, `--repl-tool-protocol`, `--repl-package-install`), independent `replMode` settings resolution, opt-in `$REPL_ENV` setup, and `getPendingNamespaces` access.
- `src/session-state.ts` — `/reload` hot handoff (with runtime source fingerprinting), `/tree` branch-diff analysis, and reset-notice eligibility.
- `src/prompt.ts` — Mode-independent prompt copy (`buildReplToolIntro`, `REPL_PROMPT_SNIPPET`, `buildReplPromptGuidelines`, Pi-only `buildModelReference`, plus capability-only lines for `TOOL_BRIDGE_LINES` when `hasCallableTools` and `$REPL_ENV` when `allowPackageInstall`).
- `src/freeform.ts` — Optional `freeform` wire-protocol grammar and `// @options:` timeout parser.
- `src/vendor/pi-codemode/` — Read-only modules synced from the installed Pi release (`names`, `declarations`, `ranking`, `discovery` from `@earendil-works/pi-codemode`; `model-globals.ts` and `image-process.ts` from `@earendil-works/pi-coding-agent` published source maps). Synced via `node pi/scripts/sync-pi-codemode.mjs` and verified byte-for-byte by `tests/loadout-parity.test.mjs`.
- `src/loadout.ts` — Single-source-of-truth mode filtering (`isExposedReplTool`), `<codemode>` section builder (`prepareReplCodemodeSection` / `createReplCodemodeSection`), `prepareReplLoadout`, Pi 1.11+ `directCallError` (`getReplDirectCallError`), `DEFAULT_CODEMODE_INLINE_BUDGET = 0`, reach fallback (`getScriptReach`), and `PURE_EXCLUDED_BUILTIN_TOOLS`.
- `src/bridge.ts` — Runtime `tools.*` bridge, catalog cache, nested call recorder, pending namespace tracker, and `api()` / `searchTools()` / `describeTool()` / `describeNamespace()`.
- `src/node-repl.ts` — Parent-side REPL process manager (`NodeReplRuntime`): child spawning, IPC framing, busy rejection, non-destructive timeout/abort escalation, output truncation/spilling, and crash recovery.
- `src/node-repl-child.mjs` — Isolated child process running `node:repl`: top-level `await`, `$REPL_ENV`-first module resolution, `image()` / output capture, `Recoverable` error unwrapping, writable `crypto` rebinding, and `SIGINT`-based synchronous interruption.
- `src/tools-proxy.mjs` — Child-side guarded `models` / `tools` / namespace / pending-namespace proxy and discovery globals (`ALL_TOOLS`, `api`, `searchTools`, `describeTool`, `describeNamespace`).
- `src/repl-memory.ts` — Child RSS limit config and external sampler.
- `src/output-format.mjs` — Shared ANSI stripping, carriage-return progress-bar collapsing, per-line length capping (with caret-window alignment), and 1/3-head + 2/3-tail line-boundary middle truncation used by both parent and child.
- `src/images.ts` — Save and deduplicate original bytes first, then prepare inline previews via Pi’s synced `processImage` (omitting undecodable/oversized previews when `autoResize` is enabled, or unconvertible BMPs, without losing the saved original path).
- `src/renderer.ts` — Pi TUI call/result renderers (`replRenderers`).
- `scripts/sync-pi-codemode.mjs` — Syncs / checks (`--check`) `src/vendor/pi-codemode/` against an installed Pi release (not published to npm).
- `scripts/smoke-live.mjs` — Opt-in automated live-API smoke runner driving the real `pi` CLI (`--mode json`) and stdio MCP fixture against a real LLM API (`npm --prefix pi run test:smoke`).
- `tests/extension.test.mjs` — End-to-end Pi `AgentSession` integration tests covering modes, settings/flags, loadout, deferred/pending namespaces, `api()`, MCP/plugins, `/reload`, `/tree`, compaction, timeouts, and reset notices.
- `tests/node-repl.test.mjs` — Unit tests for `NodeReplRuntime` and `node-repl-child.mjs`.
- `tests/loadout-parity.test.mjs` — Verifies `src/vendor/pi-codemode/` files and `createReplCodemodeSection(..., "only")` match installed Pi byte for byte.
- `tests/cli-e2e.test.mjs` + `tests/fixtures/mock-mcp-server.mjs` — Deterministic real `pi` CLI (`--mode json`) + real `builtin:mcp` stdio server E2E tests against a local mock OpenAI Responses server.

## Commands

| Action | Command |
|---|---|
| Run Pi tests (deterministic) | `npm --prefix pi test` (set `PI_NODE_MODULES` if Pi is not found) |
| Run live API smoke | `npm --prefix pi run test:smoke -- --model <pattern> --parallel` |
| Check vendor parity | `node pi/scripts/sync-pi-codemode.mjs --check` |
| Re-sync vendor after Pi upgrade | `node pi/scripts/sync-pi-codemode.mjs` |
| Smoke-test Pi loading | `pi --no-extensions -e ./pi --help` and `pi --no-extensions -e . --help` |
| Inspect npm tarball | `npm --prefix pi pack --dry-run` |

## Invariants & gotchas

1. **Independent configuration**: Read settings only from `settings.replMode.*` and CLI flags (`--repl-mode`, `--repl-tool-protocol`, `--repl-package-install`). Do **not** couple back to Pi's built-in `codemode.mode` or `codemode.inlineBudget`. Precedence is `options` > CLI flags > `settings.replMode.*` > defaults (`mode: "pure"`, `toolProtocol: "json"`, `inlineBudget: 0`, `defaultTimeout: 300`, `maxViewChars: 50000`, `maxLineChars: 4000`, `maxMemoryMiB: 512`, `memoryWarningRatio: 0.8`, `allowPackageInstall: false`).
2. **Active by default**: Do not set `defaultActive: false` on `codemode`. Installing or passing `-e` should activate the extension out of the box without requiring `defaultTools: ["+codemode"]`.
3. **Mode parity (`on` / `only` / `pure`)**:
   - `on` keeps direct tools and `tool_search` declared and adds `codemode` alongside them; `only` hides active direct tool declarations and `tool_search` (redirecting direct `tool_search` calls to `await api(...)`), force-inlining direct tools in `<codemode>`; `pure` (default) also removes Pi's built-in file/shell tools from the REPL.
   - `models.*` is independent of `tools.*` and available even in `pure` without any callable tools.
   - `image()`, MCP tools, and non-builtin extension tools are preserved across all modes inside `codemode` (directly callable only in `on`, `codemode`-only in `only` and `pure`).
   - Route all mode/pure tool filtering through `isExposedReplTool()` in `src/loadout.ts` so declaration time, `<codemode>` rendering, and execution time stay consistent.
4. **Prompt & vendor discipline**:
   - Keep a single mode-independent prompt across `on`/`only`/`pure`; do not branch guidelines or wording by mode (only `TOOL_BRIDGE_LINES` reflects whether callable tools exist, and `$REPL_ENV` reflects `allowPackageInstall`).
   - Preserve the `const`/`let` top-level redeclaration warning, subprocess `timeout` warning, and full nested tool schemas (compressing nested schemas degrades tool accuracy).
   - Declaration rendering, `<codemode>` section layout, BM25 ranking, and `api()` discovery come directly from the read-only vendored `src/vendor/pi-codemode/` files (Pi's extension loader does not alias `@earendil-works/pi-codemode`). Never hand-edit vendor files; when `tests/loadout-parity.test.mjs` fails after a Pi upgrade, run `node pi/scripts/sync-pi-codemode.mjs`.
   - Do **not** recommend wrapping top-level REPL cells in `{ ... }` blocks (breaks top-level `await` parsing in `node:repl`).
5. **No hidden argument rewriting in `bridge.ts`**: Pass nested tool arguments (including `tools.bash`) through unmodified.
6. **Non-destructive timeouts & lifecycle**:
   - Cell timeouts first send IPC `cancel`, then `SIGINT` (`breakEvalOnSigint`), and only `SIGKILL`/restart on uninterruptible native blocking. Preserve in-memory state whenever possible.
   - `/reload` hot handoff (`src/session-state.ts`) uses a `Symbol.for` global map validated by session ID, `cwd`, `envDir`, `outputDir`, `defaultTimeout`, `maxMemoryMiB`, and `RUNTIME_SOURCE_PATHS` fingerprint (`maxViewChars`, `maxLineChars`, and `memoryWarningRatio` are passed per cell and do not reset a live REPL). Update `RUNTIME_SOURCE_PATHS` if adding runtime files loaded by the parent or child REPL.
   - `/tree` switches preserve the live REPL when neither side of the LCA touches `codemode` / compaction / prior branch summaries, and reset otherwise.
   - `$REPL_ENV` must stay completely off (neither created on disk nor exported) unless `allowPackageInstall` is explicitly enabled.

## Coding & Testing Conventions

- Use tabs for indentation and strict TypeScript types (`verbatimModuleSyntax: true`, explicit `.ts` / `.mjs` / `.js` extensions on relative imports).
- Keep zero runtime npm dependencies beyond Node.js built-ins and Pi peer dependencies.
- Tests use Node's built-in `node:test` and `node:assert/strict`.
- Always run `npm test` from the repository root after changes, and verify `pi --no-extensions -e . --help` when changing flags or entry exports.
