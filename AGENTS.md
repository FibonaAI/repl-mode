# AGENTS.md

## Overview

`repl-mode` holds two independent packages that replace a coding agent's stateless code tool with a persistent, process-isolated JavaScript REPL exposed as `codemode`:

- `pi/` — `pi-repl-mode`, a Pi extension (`Pi 1.6.0+`, Node.js `>=22.19.0`) running a Node.js REPL. See `pi/AGENTS.md`.
- `opencode/` — `opencode-repl-mode`, an OpenCode v2 plugin (`2.4+`) running a Bun REPL (`BUN_BE_BUN=1`). See `opencode/AGENTS.md`.

The root `package.json` is private: it points `pi.extensions` at `./pi/src/index.ts` (for `pi install git:github.com/FibonaAI/repl-mode`) and `main`/`exports` at `./opencode/index.ts` (for `opencode plugin add git+https://github.com/FibonaAI/repl-mode.git`, which rejects a package without an entrypoint), holds root `devDependencies` (`typescript`, `@types/node`, `@earendil-works/pi-coding-agent`, `@opencode/plugin`) for type-checking without adding runtime dependencies to either package, and runs all tests. Keep both entries.

The packages never import each other at runtime and are published separately to npm as `pi-repl-mode` and `opencode-repl-mode`. Check tarball contents with `npm pack --dry-run` in each package directory before publishing (tests, scripts, and `AGENTS.md` files are not included).

## Shared contract

Both packages describe the same REPL environment. Keep these aligned when changing either side:

- **Prompt**: `pi/src/prompt.ts` and `opencode/src/prompt.ts` both build from `shared/prompt-core.ts` (`createReplPrompt`) with a single mode-independent prompt; only the runtime name (`Bun` vs `Node.js`), the package-install command, the notice prefix, Pi’s `buildModelReference` (models API), and host-specific wording inside `toolBridgeLines` (included iff callable tools exist) may differ. `tests/prompt-parity.test.mjs` enforces this—keep it passing whenever changing either prompt.
- **Modes & defaults**: `on` / `only` / `pure` (default); `toolProtocol` `json` (default) / `freeform`; `inlineBudget` `0` (hidden direct & pinned tools are always force-inlined); `defaultTimeout` 300 s; `maxViewChars` 50000; `maxLineChars` 4000 (`0` disables); `maxMemoryMiB` 512; `memoryWarningRatio` `0.8` (`(0, 1]`, or `0`/`null` to disable); `allowPackageInstall` `false`.
- **Output formatting**: strip ANSI/VT escapes, collapse bare `\r` progress frames (preserving CRLF), and cap extraordinarily long single lines (4,000 chars, preserving caret-adjacent windows when followed by a caret line) in the model-facing view while saving raw output untouched on spill; truncate past `maxViewChars` with 1/3 head + 2/3 tail on line boundaries; allocate one shared `maxViewChars` budget across output and errors with a single spill file; apply the same ANSI strip + `\r` collapse + long-line cap + middle truncation to subprocess error streams (10,000 chars) and omit duplicate `cmd` from subprocess error metadata when already present in the error trace.
- **Output cleanup**: asynchronously prune stale sibling session directories under the default managed `outputs/` root (7-day TTL + 100 MiB total LRU cap, throttled per root, protecting active sessions across concurrent processes via PID leases under `<outputsRoot>/.active/`, never touching custom `outputDir` parents, and never following symlinks).
- **Memory limit**: only the REPL child's RSS counts. Sample it from outside the child (`repl-memory.*`) and on each cell completion; on violation kill the child, report `REPL memory limit exceeded (N MiB RSS, limit L MiB)` with the reset note, and start a fresh REPL lazily. A reset between calls is returned instead of running the next cell. For each child, when a cell first finishes without reset at or above `memoryWarningRatio * maxMemoryMiB` (default `0.8`; `0` or `null` disables), emit a standalone factual system notice (`[pi-repl-mode] The persistent Node.js REPL is using N / L MiB RSS.` / `[opencode-repl-mode] The persistent Bun REPL is using N / L MiB RSS.`) after the tool result without modifying tool output, setting `isError`, or resetting. Warn again only if RSS escalates to 95% (a first sample reaching both levels emits just one notice). Re-arm after a cell below both 75% and the configured threshold, or when the ratio changes.
- **Shared modules & extensions**: All source modules in `shared/`, `pi/src/` (except read-only `vendor/`), and `opencode/` use TypeScript (`.ts`) with zero runtime dependencies and no build step. `shared/*.ts` is the single source of truth for cross-package modules (`output-format`, `output-cleanup`, `prompt-core`, `repl-child-helpers`, `repl-memory`, `repl-process`). Edit `shared/*.ts` and run `npm run sync:shared` (`node scripts/sync-shared.mjs`) to sync verbatim into `pi/src/shared/*.ts` and `opencode/src/shared/*.ts`. `tests/shared-parity.test.mjs` enforces byte-for-byte sync, and `npm run typecheck` checks `shared/`, `pi/`, and `opencode/`.
- **Timeouts & aborts**: interrupt the current cell and keep REPL state when possible; reset only when the child cannot be interrupted.
- **No micro-hacks**: do not add runtime micro-hacks or step-by-step model instructions; state factually what the environment is.

## Repository Layout

- `README.md`, `README.zh-CN.md`, `package.json`, `LICENSE`, `shared/`, `scripts/sync-shared.mjs`, `tests/` — repository entry, single-source shared modules, sync generator, and cross-package parity checks.
- `docs/` — bilingual blog post and benchmark figures.
- `pi/` — Pi extension package (detailed layout, invariants, and conventions in `pi/AGENTS.md`).
- `opencode/` — OpenCode v2 plugin package (detailed layout, invariants, and conventions in `opencode/AGENTS.md`).

## Commands

| Action | Command |
|---|---|
| Run everything | `npm test` (root) |
| Sync shared modules | `npm run sync:shared` (`-- --check` to verify) |
| Type-check all packages | `npm run typecheck` |
| Prompt parity check | `node --test tests/prompt-parity.test.mjs` |
| Pi tests | `npm --prefix pi test` (set `PI_NODE_MODULES` if Pi is not found) |
| OpenCode tests | `OPENCODE_BIN=/path/to/opencode npm --prefix opencode test` |
| Pi live API smoke | `npm run test:smoke:pi` (real LLM API; pass `-- --model <id> --parallel`) |
| OpenCode live API smoke | `npm run test:smoke:opencode` (real LLM API; pass `-- --model <provider/id> --parallel`) |
| Smoke-test Pi loading | `pi -e ./pi --help` and `pi -e . --help` |
