# AGENTS.md (`opencode-repl-mode`)

Package-specific guidance for `opencode/`. See root `AGENTS.md` for the shared cross-package contract and repository-level commands.

## Overview

`opencode-repl-mode` is an OpenCode v2 plugin (`2.4+`) written in plain ESM `.mjs`, running a persistent, process-isolated REPL on OpenCode's embedded Bun (`BUN_BE_BUN=1`). Zero npm dependencies.

## Layout

- `index.mjs` / `src/index.mjs` — Plugin entry (`createReplModePlugin`): option normalization, tool folding per mode (`PURE_EXCLUDED_BUILTIN_TOOLS` = `read`, `edit`, `patch`, `write`, `shell`, `grep`, `glob`), `codemode` registration through `ctx.tool.transform`, removal of built-in `execute` and the `# Code Mode` system block in the `context` hook, reset and compaction notices.
- `src/prompt.mjs` — Prompt copy mirroring `pi/src/prompt.ts`.
- `src/bridge.mjs` — Tool catalog (Effect Schema → JSON Schema), inline catalog budgeting (`DEFAULT_INLINE_BUDGET = 3000`), `tools.*` bridge and discovery helpers.
- `src/bun-repl.mjs` — Parent-side `BunReplRuntime`: spawn, IPC, busy guard, cancel-then-kill interrupts, memory resets, output spilling.
- `src/bun-repl-child.mjs` — Child running `node:repl` under Bun, with the `_handleError` hook (Bun routes cell errors there without calling the eval callback) and IPC `cancel`.
- `src/images.mjs` — Image capture validation and multimodal result formatting.
- `src/repl-memory.mjs` — Child RSS limit config and external sampler.
- `tests/bun-repl.test.mjs` — Runtime unit tests.
- `tests/plugin.test.mjs` — End-to-end tests that run a real OpenCode binary against a mock Responses server.

## Commands

| Action | Command |
|---|---|
| Run OpenCode tests | `OPENCODE_BIN=/path/to/opencode npm --prefix opencode test` (end-to-end tests skip without an OpenCode v2 binary) |
| Inspect npm tarball | `npm --prefix opencode pack --dry-run` |

## Invariants & gotchas

1. Options come only from the plugin entry's `options`; invalid `mode`, `toolProtocol`, or `maxMemoryMiB` throw instead of falling back silently.
2. `toolProtocol: "freeform"` only registers `freeform: { type: "text", field: "code" }`; OpenCode uses it only when the model's `capabilities.freeform` allows it. Do not rewrite model capabilities.
3. Tools flagged `options.codemode` are OpenCode's execute-only tools and never stay at top level. `keepTopLevelTools` applies to `only` and `pure`.
4. Bun ignores `breakEvalOnSigint` / `vm` `breakOnSigint` (SIGINT kills the process), so interrupts send IPC `cancel` and fall back to `SIGKILL` after a grace period; a blocked synchronous cell therefore resets the REPL.
5. Bun's idle RSS depends on the working directory's ancestors (a REPL started under a large temp directory can idle above 200 MiB on macOS). The memory sampler starts only after the child reports `ready`, and tests size their limits from a measured idle baseline.
6. `$REPL_ENV` stays off unless `allowPackageInstall` is set.

## Coding & Testing Conventions

- Use two-space indentation, plain ESM (`.mjs`), and zero npm dependencies.
- Tests use `node:test` and must run serially (`--test-concurrency=1`) because the end-to-end tests are timing-sensitive.
- Always run `npm test` from the repository root after changes (especially `tests/prompt-parity.test.mjs` when touching `src/prompt.mjs`).
