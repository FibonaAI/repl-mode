// Mirrors pi/src/prompt.ts; only the runtime name, package-install command, and notice prefix differ.
import { DEFAULT_MAX_VIEW_CHARS } from "./output-format.mjs";
import { DEFAULT_MAX_MEMORY_MIB } from "./repl-memory.mjs";

export const CODEMODE_TOOL_NAME = "codemode";

export function buildReplToolIntro({ maxViewChars = DEFAULT_MAX_VIEW_CHARS } = {}) {
  return [
    "Execute standard JavaScript in a persistent Bun REPL (isolated child process).",
    "- Runtime: standard Bun and Node.js APIs, top-level `await`, `await import(...)`, and `require(...)` work; top-level `return` does not; the REPL's own Bun runtime (`process.execPath`) is isolated from the workspace, while subprocesses use the workspace environment.",
    "- State: all cells share one top-level scope. Variables, functions, and imports persist until reset. You are notified on reset; a timeout interrupts the current cell and preserves state when possible.",
    "- Bindings: declare all top-level variables (including imports) with `var` and helpers with `function` — never top-level `const`/`let` (redeclaring throws `SyntaxError`, and a later `var` cannot replace it).",
    `- Output: only explicit output (\`console.log\`, stdout/stderr, \`image(input)\`) enters context. Output over ${maxViewChars} characters is truncated.`,
    '- Images: `image(input)` attaches an image (file path, `Buffer`/`Uint8Array`, `data:` URL, or `{ type: "image", data, mimeType }`) to the output.',
  ];
}

const TOOL_BRIDGE_LINES = [
  "- Tools: `await tools.<name>({ ...args })` (or `await tools.<namespace>.<name>({ ...args })` for namespaced tools) resolves to the tool's structured output and rejects on failure; calls still running when the cell ends are cancelled.",
  "- Discovery: `search(query | { query?, namespace?, limit?, offset? })` finds unlisted tools and returns their exact `path`, `description`, and `signature`.",
];

const PACKAGE_INSTALL_GUIDELINE =
  'You can install packages for the REPL with `"$REPL_ENV/bin/bun" add --cwd "$REPL_ENV" ...` without modifying workspace dependencies; bare imports resolve from `"$REPL_ENV"` first.';

export function buildReplPromptGuidelines({
  allowPackageInstall = false,
  maxMemoryMiB = DEFAULT_MAX_MEMORY_MIB,
} = {}) {
  const base = [
    "In `codemode`, work directly in code to solve tasks, build utilities, or compose available tools.",
    "Work efficiently: handle computation, data processing, multi-step orchestration, and independent async work (`Promise.all` / `Promise.allSettled`) in one cell to avoid unnecessary round trips.",
    "Use persistent state effectively: bind top-level imports, data, and helpers with `var` / `function` so they stay reusable across turns, offload large results to variables or files, and bring only the information you need into context.",
    `The REPL has a memory limit (${maxMemoryMiB} MiB) and is killed and reset if exceeded; manage variables and memory carefully to avoid unbounded growth.`,
    "Subprocesses have no default timeout: set `timeout` or manage termination yourself, and prefer awaiting async subprocesses over blocking `*Sync` calls for long or concurrent commands (a blocking subprocess resets the REPL on cell timeout; unawaited async ones keep running).",
    "Context compaction only summarizes conversation history; the persistent Bun REPL stays alive. Store key working state, notes, or parsed data in top-level variables so you can inspect them after compaction to restore context and continue.",
  ];
  return allowPackageInstall ? [...base, PACKAGE_INSTALL_GUIDELINE] : base;
}

export function buildReplSystemPrompt(options = {}) {
  return ["# Persistent Bun REPL (`codemode`)", ...buildReplPromptGuidelines(options).map((line) => `- ${line}`)].join("\n");
}

export function buildCodemodeDescription(
  nestedCatalogSection = "",
  { hasCallableTools = true, maxViewChars } = {},
) {
  const base = buildReplToolIntro({ maxViewChars });
  const intro = (hasCallableTools ? [...base, ...TOOL_BRIDGE_LINES] : base).join("\n");
  return nestedCatalogSection ? `${intro}\n\n${nestedCatalogSection}` : intro;
}

export function buildReplResetNote(reason) {
  return `[REPL state reset: ${reason}. Previous in-memory variables, functions, and imports were cleared; a fresh Bun REPL process will start on the next call.]`;
}

/** One-shot notice placed before the next user turn when history used the REPL but the live process is fresh. */
export function buildReplResetNotice(reason) {
  return `[opencode-repl-mode] The persistent Bun REPL is fresh (${reason}).`;
}

export function buildReplMemoryWarningNotice(rssMiB, limitMiB) {
  return `[opencode-repl-mode] The persistent Bun REPL is using ${rssMiB} / ${limitMiB} MiB RSS.`;
}

export const REPL_COMPACTION_NOTICE =
  "[opencode-repl-mode] The persistent Bun REPL stayed alive across compaction; existing in-memory variables, functions, and imports remain available.";
