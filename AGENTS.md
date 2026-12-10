# AGENTS.md

## Overview

`repl-mode` holds two independent packages that replace a coding agent's stateless code tool with a persistent, process-isolated JavaScript REPL exposed as `codemode`:

- `pi/` — `pi-repl-mode`, a Pi extension (`Pi 1.6.0+`, Node.js `>=22.19.0`) running a Node.js REPL. TypeScript under `pi/src/` uses `.ts` import extensions and runs directly via Pi's loader / Node type-stripping (no build step). Peer dependencies (`@earendil-works/pi-agent-core`, `pi-ai`, `pi-coding-agent`, `pi-tui`, `typebox`) come from the host Pi.
- `opencode/` — `opencode-repl-mode`, an OpenCode v2 plugin (`2.4.x`) in plain ESM `.mjs`, running a REPL on OpenCode's embedded Bun (`BUN_BE_BUN=1`). Zero npm dependencies.

The root `package.json` is private: it points `pi.extensions` at `./pi/src/index.ts` (for `pi install git:github.com/FibonaAI/repl-mode`) and `main`/`exports` at `./opencode/index.mjs` (for `opencode plugin add git+https://github.com/FibonaAI/repl-mode.git`, which rejects a package without an entrypoint), and runs all tests. Keep both entries. The packages never import each other at runtime and are published separately to npm as `pi-repl-mode` and `opencode-repl-mode`; check contents with `npm pack --dry-run` in each directory before publishing (tests and the root files are not included).

## Shared contract

Both packages describe the same environment. Keep these aligned when changing either side:

- Prompt: `opencode/src/prompt.mjs` mirrors `pi/src/prompt.ts` with a single mode-independent prompt; only the runtime name (`Bun` vs `Node.js`), the package-install command, and the notice prefix may differ, and `codemode` tool descriptions differ only in `TOOL_BRIDGE_LINES` (included iff callable tools exist); `tests/prompt-parity.test.mjs` enforces this.
- Modes `on` / `only` / `pure` (default); `toolProtocol` `json` (default) / `freeform`; `inlineBudget` 3000 estimated tokens; `defaultTimeout` 300 s; `maxMemoryMiB` 512; `allowPackageInstall` false.
- Memory limit: only the REPL child's RSS counts. Sample it from outside the child (`repl-memory.*`) and on each cell completion; on violation kill the child, report `REPL memory limit exceeded (N MiB RSS, limit L MiB)` with the reset note, and start a fresh REPL lazily. A reset between calls is returned instead of running the next cell.
- Timeouts and aborts interrupt the current cell and keep REPL state when possible; reset only when the child cannot be interrupted.
- Do not add runtime micro-hacks or step-by-step model instructions; state what the environment is.

## Repository Layout

- `README.md`, `package.json`, `LICENSE`, `tests/prompt-parity.test.mjs` — repository entry and cross-package check.

### `pi/`

- `pi/src/index.ts` — Extension entry point (`createReplModeExtension`, default export). Registers `codemode` (active by default), CLI flags (`--repl-mode`, `--repl-tool-protocol`, `--repl-package-install`), `replMode` settings resolution, and lifecycle hooks (`session_start`, `before_agent_start`, `session_compact`, `context_with_system`, `session_tree`, `session_shutdown`).
- `pi/src/prompt.ts` — Mode-independent prompt copy (`REPL_TOOL_INTRO_BASE`, `REPL_PROMPT_SNIPPET`, `REPL_GUIDELINES_BASE`, plus capability-only lines for `TOOL_BRIDGE_LINES` when `hasCallableTools` and `$REPL_ENV` when `allowPackageInstall`).
- `pi/src/loadout.ts` — Tool loadout preparation (`prepareReplLoadout`), nested tool catalog rendering & token budgeting (`DEFAULT_CODEMODE_INLINE_BUDGET = 3000`), identifier collision handling (`assignToolAccessKeys`), reach analysis (`getScriptReach`), and `PURE_EXCLUDED_BUILTIN_TOOLS`.
- `pi/src/bridge.ts` — Runtime `tools.*` proxy bridge, catalog cache, BM25 `searchTools()` / `describeTool()` / `describeNamespace()`, and nested call tracking/cancellation.
- `pi/src/node-repl.ts` — Parent-side REPL process manager (`NodeReplRuntime`): child spawning, IPC framing, busy rejection, non-destructive timeout/abort escalation, output truncation/spilling, and crash recovery.
- `pi/src/node-repl-child.mjs` — Isolated child process running `node:repl`: top-level `await`, `$REPL_ENV`-first module resolution, `tools.*` / `image()` globals, `Recoverable` error unwrapping, writable `crypto` rebinding, and `SIGINT`-based synchronous interruption.
- `pi/src/images.ts` — Image capture validation, Pi native resize/PNG conversion integration, disk spilling, and multimodal result block formatting.
- `pi/src/renderer.ts` — Pi TUI call/result renderers (`replRenderers`).
- `pi/tests/extension.test.mjs` — End-to-end Pi `AgentSession` integration tests covering modes, settings/flags, loadout, MCP/plugins, `/reload`, `/tree`, compaction, timeouts, and reset notices.
- `pi/tests/node-repl.test.mjs` — Unit tests for `NodeReplRuntime` and `node-repl-child.mjs`.
- `pi/tests/loadout-parity.test.mjs` — Checks that nested catalog sections match Pi's `pi-codemode` `renderToolSample` byte for byte.

### `opencode/`

- `opencode/index.mjs` / `opencode/src/index.mjs` — Plugin entry (`createReplModePlugin`): option normalization, tool folding per mode (`PURE_EXCLUDED_BUILTIN_TOOLS` = `read`, `edit`, `patch`, `write`, `shell`, `grep`, `glob`), `codemode` registration through `ctx.tool.transform`, removal of built-in `execute` and the `# Code Mode` system block in the `context` hook, reset and compaction notices.
- `opencode/src/prompt.mjs` — Prompt copy mirroring Pi.
- `opencode/src/bridge.mjs` — Tool catalog (Effect Schema → JSON Schema), inline catalog budgeting, `tools.*` bridge and discovery helpers.
- `opencode/src/bun-repl.mjs` — Parent-side `BunReplRuntime`: spawn, IPC, busy guard, cancel-then-kill interrupts, memory resets, output spilling.
- `opencode/src/bun-repl-child.mjs` — Child running `node:repl` under Bun, with the `_handleError` hook (Bun routes cell errors there without calling the eval callback) and IPC `cancel`.
- `opencode/src/repl-memory.mjs` — RSS limit and external sampler.
- `opencode/tests/bun-repl.test.mjs` — Runtime unit tests; `opencode/tests/plugin.test.mjs` — end-to-end tests that run a real OpenCode binary against a mock Responses server.

## Commands

| Action | Command |
|---|---|
| Run everything | `npm test` (root) |
| Pi tests | `npm --prefix pi test` (set `PI_NODE_MODULES` if Pi is not found) |
| OpenCode tests | `OPENCODE_BIN=/path/to/opencode npm --prefix opencode test` (end-to-end tests skip without an OpenCode v2 binary) |
| Smoke-test Pi loading | `pi -e ./pi --help` and `pi -e . --help` |

## Pi invariants & gotchas

1. **Independent configuration**: Read settings only from `settings.replMode.*` and CLI flags (`--repl-mode`, `--repl-tool-protocol`, `--repl-package-install`). Do **not** couple back to Pi's built-in `codemode.mode` or `codemode.inlineBudget`. Precedence is `options` > CLI flags > `settings.replMode.*` > defaults (`mode: "pure"`, `toolProtocol: "json"`, `inlineBudget: 3000`, `defaultTimeout: 300`, `allowPackageInstall: false`).
2. **Active by default**: Do not set `defaultActive: false` on `codemode`. Installing or passing `-e` should activate the extension out of the box without requiring `defaultTools: ["+codemode"]`.
3. **Mode parity (`on` / `only` / `pure`)**:
   - `on` keeps direct tools declared and adds `codemode` alongside them; `only` hides direct tool declarations like Pi's `codemode: only`; `pure` (default) also removes Pi's built-in file/shell tools from the REPL.
   - `image()`, MCP tools, and non-builtin extension tools are preserved across all modes inside `codemode` (directly callable only in `on`, `codemode`-only in `only` and `pure`).
   - Any change to `PURE_EXCLUDED_BUILTIN_TOOLS` or mode filtering must stay consistent between declaration time (`pi/src/loadout.ts`) and execution time (`pi/src/index.ts` / `pi/src/bridge.ts`).
4. **Prompt discipline (`pi/src/prompt.ts`)**:
   - Keep a single mode-independent prompt across `on`/`only`/`pure`; do not branch guidelines or wording by mode (only `TOOL_BRIDGE_LINES` reflects whether callable tools exist, and `$REPL_ENV` reflects `allowPackageInstall`).
   - Preserve the `const`/`let` top-level redeclaration warning, subprocess `timeout` warning, and full nested tool schemas (compressing nested schemas degrades tool accuracy).
   - The nested catalog schema rendering in `pi/src/loadout.ts` (`schemaToType`, constraint tags, `renderToolSection` body) is a copy of `@earendil-works/pi-codemode/declarations` (`renderToolSample`, identical in Pi 1.7.0 / 1.8.0). Pi's extension loader does not alias `pi-codemode`, so do not import it at runtime. `pi/tests/loadout-parity.test.mjs` compares the output with the installed Pi; when it fails after a Pi upgrade, re-sync the copy.
   - Do **not** recommend wrapping top-level REPL cells in `{ ... }` blocks (breaks top-level `await` parsing in `node:repl`).
5. **No hidden argument rewriting in `bridge.ts`**: Pass nested tool arguments (including `tools.bash`) through unmodified.
6. **Non-destructive timeouts & lifecycle**:
   - Cell timeouts first send IPC `cancel`, then `SIGINT` (`breakEvalOnSigint`), and only `SIGKILL`/restart on uninterruptible native blocking. Preserve in-memory state whenever possible.
   - `/reload` hot handoff uses a `Symbol.for` global map validated by session ID, `cwd`, `envDir`, `outputDir`, `defaultTimeout`, and runtime file fingerprint. Update the fingerprint list if adding runtime files.
   - `/tree` switches preserve the live REPL when neither side of the LCA touches `codemode` / compaction / prior branch summaries, and reset otherwise.
   - `$REPL_ENV` must stay completely off (neither created on disk nor exported) unless `allowPackageInstall` is explicitly enabled.

## OpenCode invariants & gotchas

1. Options come only from the plugin entry's `options`; invalid `mode`, `toolProtocol`, or `maxMemoryMiB` throw instead of falling back silently.
2. `toolProtocol: "freeform"` only registers `freeform: { type: "text", field: "code" }`; OpenCode uses it only when the model's `capabilities.freeform` allows it. Do not rewrite model capabilities.
3. Tools flagged `options.codemode` are OpenCode's execute-only tools and never stay at top level. `keepTopLevelTools` applies to `only` and `pure`.
4. Bun ignores `breakEvalOnSigint` / `vm` `breakOnSigint` (SIGINT kills the process), so interrupts send IPC `cancel` and fall back to `SIGKILL` after a grace period; a blocked synchronous cell therefore resets the REPL.
5. Bun's idle RSS depends on the working directory's ancestors (a REPL started under a large temp directory can idle above 200 MiB on macOS). The memory sampler starts only after the child reports `ready`, and tests size their limits from a measured idle baseline.
6. `$REPL_ENV` stays off unless `allowPackageInstall` is set.

## Coding & Testing Conventions

- `pi/`: Use tabs for indentation and strict TypeScript types (`verbatimModuleSyntax: true`, explicit `.ts` extensions on relative imports). Keep zero runtime npm dependencies beyond Node.js built-ins and Pi peer dependencies. Tests use Node's built-in `node:test` and `node:assert/strict`. Always run `npm test` after any change and verify `pi -e . --help` when changing flags or entry exports.
- `opencode/`: two-space indentation, plain ESM, no dependencies. Tests use `node:test`; run them serially (`--test-concurrency=1`) because the end-to-end tests are timing-sensitive.
- Change the prompt on both sides in the same commit and keep `tests/prompt-parity.test.mjs` passing.
