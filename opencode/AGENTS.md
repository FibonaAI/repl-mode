# AGENTS.md (`opencode-repl-mode`)

Package-specific guidance for `opencode/`. See root `AGENTS.md` for the shared cross-package contract and repository-level commands.

## Overview

`opencode-repl-mode` is an OpenCode v2 plugin (`2.4+`) written in TypeScript (`.ts`), running directly on OpenCode's embedded Bun (`BUN_BE_BUN=1`, no build step, zero runtime npm dependencies; `@opencode/plugin` types live in root `devDependencies` as type-only imports).

## Layout

- `index.ts` / `src/index.ts` — Plugin entry (`createReplModePlugin`): option normalization, tool folding per mode (`PURE_EXCLUDED_BUILTIN_TOOLS` = `read`, `edit`, `patch`, `write`, `shell`, `grep`, `glob`), fixed-description `codemode` registration through `ctx.tool.transform`, in-place `core/codemode` replacement in `input.system` (`replaceBuiltInCodeModeInSystem`, preserving sibling `core/skill-guidance` / `core/instructions` / `core/date` / `core/environment` blocks), nested media attachment forwarding, reset and compaction notices.
- `src/prompt.ts` — OpenCode prompt config built from `src/shared/prompt-core.ts`.
- `src/declarations.ts` — OpenCode 2.6-aligned TypeScript signature renderer (JSDoc comments, constraint tags, `Promise<Output>`) and `# Code Mode` system section builder (`## Tools`, `Other tools`, `## Namespaces`).
- `src/bridge.ts` — Tool catalog (Effect Schema / JSON Schema, `options.codemode` object metadata, `DEFAULT_INLINE_BUDGET = 0`), `tools.*` bridge returning structured `result.output` and enforcing third-party plugin permissions.
- `src/bun-repl.ts` — Parent-side `BunReplRuntime`: spawn, IPC, busy guard, cancel-then-kill interrupts, memory resets, output spilling.
- `src/bun-repl-child.ts` — Child running `node:repl` under Bun, with the `_handleError` hook (Bun routes cell errors there without calling the eval callback) and IPC `cancel` (reusing `src/shared/repl-child-helpers.ts`).
- `src/tools-proxy.ts` — Child-side guarded `tools` / dot-namespace proxy (flat, `tools.<ns>.<name>`, unambiguous loose case/punctuation routing, `tools.search` alias) and OpenCode 2.6-aligned synchronous BM25F `search(...)` global.
- `src/images.ts` — Image capture validation and multimodal result formatting.
- `src/shared/` — Generated verbatim from `shared/*.ts` (`npm run sync:shared`): `output-cleanup.ts`, `output-format.ts`, `prompt-core.ts`, `repl-child-helpers.ts`, `repl-memory.ts`, `repl-process.ts`. Do not edit directly.
- `tests/bun-repl.test.mjs` — Runtime unit tests.
- `tests/plugin.test.mjs` + `tests/fixtures/mock-mcp-server.mjs` — End-to-end tests that run a real OpenCode binary (2.4+ / 2.6+) with stdio MCP servers, permission rules, and experimental flags against a mock Responses server.
- `scripts/smoke-live.mjs` — Opt-in automated live-API smoke runner (`npm --prefix opencode run test:smoke`).

## Commands

| Action | Command |
|---|---|
| Run OpenCode tests | `OPENCODE_BIN=/path/to/opencode npm --prefix opencode test` (end-to-end tests skip without an OpenCode v2 binary) |
| Run live API smoke | `npm --prefix opencode run test:smoke -- --model <provider/id> --parallel` |
| Inspect npm tarball | `npm --prefix opencode pack --dry-run` |

## Invariants & gotchas

1. Options come only from the plugin entry's `options`; invalid `mode`, `toolProtocol`, `maxMemoryMiB`, `memoryWarningRatio`, `maxViewChars`, or `maxLineChars` throw instead of falling back silently.
2. `toolProtocol: "freeform"` only registers `freeform: { type: "text", field: "code" }`; OpenCode uses it only when the model's `capabilities.freeform` allows it. Do not rewrite model capabilities.
3. Tools flagged `options.codemode` are OpenCode's execute-only tools and never stay at top level. `keepTopLevelTools` applies to `only` and `pure`.
4. Bun ignores `breakEvalOnSigint` / `vm` `breakOnSigint` (SIGINT kills the process), so interrupts send IPC `cancel` and fall back to `SIGKILL` after a grace period; a blocked synchronous cell therefore resets the REPL.
5. Bun's idle RSS depends on the working directory's ancestors (a REPL started under a large temp directory can idle above 200 MiB on macOS). The memory sampler starts only after the child reports `ready`, and tests size their limits from a measured idle baseline.
6. `$REPL_ENV` stays off unless `allowPackageInstall` is set.
7. Never splice an entire `input.system` part when replacing built-in Code Mode: OpenCode bundles `core/codemode` together with `core/skill-guidance`, `core/instructions` (`AGENTS.md`), `core/date`, and `core/environment` in `part.metadata.experimental.instructions`. Use `replaceBuiltInCodeModeInSystem()`.
8. Enforce `ctx.permission.assert` before executing bridged third-party plugin tools, while leaving built-in tools and MCP tools to their own fine-grained self-assertions so path-scoped rules (e.g. `edit` on `src/**`) still work.

## Coding & Testing Conventions

- Use two-space indentation, TypeScript (`.ts`, type-only imports for `@opencode/plugin`), and zero runtime npm dependencies.
- Tests use `node:test` and must run serially (`--test-concurrency=1`) because the end-to-end tests are timing-sensitive.
- Always run `npm test` and `npm run typecheck` from the repository root after changes (especially `tests/prompt-parity.test.mjs` and `tests/shared-parity.test.mjs`).
