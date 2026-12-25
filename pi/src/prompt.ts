import { DEFAULT_MAX_VIEW_CHARS } from "./output-format.mjs";
import { DEFAULT_MAX_MEMORY_MIB } from "./repl-memory.ts";

export const CODEMODE_TOOL_NAME = "codemode";
export const REPL_RESET_MESSAGE_TYPE = "pi-repl-mode-reset";
export const REPL_COMPACTION_MESSAGE_TYPE = "pi-repl-mode-compaction";
export const REPL_MEMORY_WARNING_MESSAGE_TYPE = "pi-repl-mode-memory-warning";

export type ReplMode = "on" | "only" | "pure";

export interface ReplPromptGuidelinesOptions {
	/** Include `$REPL_ENV` package-install guidance when enabled. */
	allowPackageInstall?: boolean;
	/** Effective REPL RSS limit in MiB (default 512). */
	maxMemoryMiB?: number;
}

export interface ReplToolIntroOptions {
	/** Effective max output view length in characters before truncation (default 50000). */
	maxViewChars?: number;
}

export interface CodemodeDescriptionOptions extends ReplToolIntroOptions {
	/** Whether any callable tools (built-in, MCP, or extension) are exposed via `tools.*`. */
	hasCallableTools?: boolean;
}

export function buildReplToolIntro(options: ReplToolIntroOptions = {}): string[] {
	const maxViewChars = options.maxViewChars ?? DEFAULT_MAX_VIEW_CHARS;
	return [
		"Execute standard JavaScript in a persistent Node.js REPL (isolated child process).",
		"- Runtime: standard Node.js APIs, top-level `await`, `await import(...)`, and `require(...)` work; top-level `return` does not; the REPL's own Node.js runtime (`process.execPath`) is isolated from the workspace, while subprocesses use the workspace environment.",
		"- State: all cells share one top-level scope. Variables, functions, and imports persist until reset. You are notified on reset; a timeout interrupts the current cell and preserves state when possible.",
		"- Bindings: declare all top-level variables (including imports) with `var` and helpers with `function` — never top-level `const`/`let` (redeclaring throws `SyntaxError`, and a later `var` cannot replace it).",
		`- Output: only explicit output (\`console.log\`, stdout/stderr, \`image(input)\`) enters context. Output over ${maxViewChars} characters is truncated.`,
		'- Images: `image(input)` attaches an image (file path, `Buffer`/`Uint8Array`, `data:` URL, or `{ type: "image", data, mimeType }`) to the output.',
	];
}

const TOOL_BRIDGE_LINES: readonly string[] = [
	"- Tools: `await tools.<name>({ ...args })` resolves to a string (or an object when declared with `outputSchema`, including error objects—check its fields) and rejects on failure; calls still running when the cell ends are cancelled.",
	'- Discovery: `await api(...)` inspects unlisted tools and namespaces in one call — pass namespace names, tool names, or `{ query, namespace?, limit? }` (`ALL_TOOLS`, `searchTools`, `describeTool`, `describeNamespace` also work).',
];

export const REPL_PROMPT_SNIPPET =
	"Execute JavaScript in a persistent Node.js REPL with persistent state, reusable helpers, and direct Node.js APIs";

const PACKAGE_INSTALL_GUIDELINE =
	'You can install packages for the REPL with `npm --prefix "$REPL_ENV" install ...` without modifying workspace dependencies; bare imports resolve from `"$REPL_ENV"` first.';

export function buildReplPromptGuidelines(options: ReplPromptGuidelinesOptions = {}): string[] {
	const maxMemoryMiB = options.maxMemoryMiB ?? DEFAULT_MAX_MEMORY_MIB;
	const base = [
		"In `codemode`, work directly in code to solve tasks, build utilities, or compose available tools.",
		"Work efficiently: handle computation, data processing, multi-step orchestration, and independent async work (`Promise.all` / `Promise.allSettled`) in one cell to avoid unnecessary round trips.",
		"Use persistent state effectively: bind top-level imports, data, and helpers with `var` / `function` so they stay reusable across turns, offload large results to variables or files, and bring only the information you need into context.",
		`The REPL has a memory limit (${maxMemoryMiB} MiB) and is killed and reset if exceeded; manage variables and memory carefully to avoid unbounded growth.`,
		"Subprocesses have no default timeout: set `timeout` or manage termination yourself, and prefer awaiting async subprocesses over blocking `*Sync` calls for long or concurrent commands (a blocking subprocess resets the REPL on cell timeout; unawaited async ones keep running).",
		"Context compaction only summarizes conversation history; the persistent Node.js REPL stays alive. Store key working state, notes, or parsed data in top-level variables so you can inspect them after compaction to restore context and continue.",
	];
	return options.allowPackageInstall ? [...base, PACKAGE_INSTALL_GUIDELINE] : base;
}

/** Pi-only `models.*` reference appended to the `codemode` description. */
export function buildModelReference(docsPath: string): string {
	return [
		'Models: `await models.getAvailableOfType(type)` lists "chat", "classifier" or "image" models.',
		"`models.classify()` and `models.generateImages()` use session credentials.",
		`See Models in ${docsPath} for request/response shapes (print results with \`console.log()\` and attach images with \`image()\`).`,
	].join(" ");
}

export function buildCodemodeDescription(
	nestedCatalogSection = "",
	options: CodemodeDescriptionOptions = {},
): string {
	const includeToolBridge = options.hasCallableTools ?? true;
	const base = buildReplToolIntro({ maxViewChars: options.maxViewChars });
	const intro = includeToolBridge ? [...base, ...TOOL_BRIDGE_LINES].join("\n") : base.join("\n");
	return nestedCatalogSection ? `${intro}\n\n${nestedCatalogSection}` : intro;
}

/**
 * One-shot notice injected ahead of the next user turn whenever conversation history
 * contains earlier REPL activity (or compaction/branch summary) but the live REPL
 * process is fresh/empty.
 */
export function buildReplResetNotice(reason: string): string {
	return `[pi-repl-mode] The persistent Node.js REPL is fresh (${reason}).`;
}

export function buildReplMemoryWarningNotice(rssMiB: number, limitMiB: number): string {
	return `[pi-repl-mode] The persistent Node.js REPL is using ${rssMiB} / ${limitMiB} MiB RSS.`;
}

export const REPL_COMPACTION_NOTICE =
	"[pi-repl-mode] The persistent Node.js REPL stayed alive across compaction; existing in-memory variables, functions, and imports remain available.";
