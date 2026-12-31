import { DEFAULT_MAX_VIEW_CHARS } from "./output-format.ts";
import { DEFAULT_MAX_MEMORY_MIB } from "./repl-memory.ts";

export const CODEMODE_TOOL_NAME = "codemode";

/** Schema options for the user-visible description of one codemode call. */
export const CELL_DESCRIPTION_OPTIONS = {
	description: "Briefly describe what this code does in the user's language.",
};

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

export interface ReplPromptConfig {
	/** Short runtime name, e.g. `"Node.js"` or `"Bun"`. */
	runtimeName: string;
	/** Standard API phrase, e.g. `"standard Node.js APIs"` or `"standard Bun and Node.js APIs"`. */
	runtimeApis: string;
	/** Package-install command shown when `allowPackageInstall` is enabled. */
	installCommand: string;
	/** Prefix in bracketed system notices, e.g. `"[pi-repl-mode]"` or `"[opencode-repl-mode]"`. */
	noticePrefix: string;
	/** Host-specific `tools.*` and discovery lines included when callable tools exist. */
	toolBridgeLines: readonly string[];
}

export function createReplPrompt(config: ReplPromptConfig) {
	const packageInstallGuideline = `You can install packages for the REPL with ${config.installCommand} without modifying workspace dependencies; bare imports resolve from "$REPL_ENV" first.`;

	function buildReplToolIntro(options: ReplToolIntroOptions = {}): string[] {
		const maxViewChars = options.maxViewChars ?? DEFAULT_MAX_VIEW_CHARS;
		return [
			`Execute standard JavaScript in a persistent ${config.runtimeName} REPL (isolated child process).`,
			`- Runtime: ${config.runtimeApis}, top-level \`await\`, \`await import(...)\`, and \`require(...)\` work; top-level \`return\` does not; the REPL's own ${config.runtimeName} runtime (\`process.execPath\`) is isolated from the workspace, while subprocesses use the workspace environment.`,
			"- State: all cells share one top-level scope. Variables, functions, and imports persist until reset. You are notified on reset; a timeout interrupts the current cell and preserves state when possible.",
			"- Bindings: declare all top-level variables (including imports) with `var` and helpers with `function` — never top-level `const`/`let` (redeclaring throws `SyntaxError`, and a later `var` cannot replace it).",
			`- Output: only explicit output (\`console.log\`, stdout/stderr, \`image(input)\`) enters context. Output over ${maxViewChars} characters is truncated.`,
			'- Images: `image(input)` attaches an image (file path, `Buffer`/`Uint8Array`, `data:` URL, or `{ type: "image", data, mimeType }`) to the output.',
		];
	}

	function buildReplPromptGuidelines(options: ReplPromptGuidelinesOptions = {}): string[] {
		const maxMemoryMiB = options.maxMemoryMiB ?? DEFAULT_MAX_MEMORY_MIB;
		const base = [
			"In `codemode`, work directly in code to solve tasks, build utilities, or compose available tools.",
			"Work efficiently: handle computation, data processing, multi-step orchestration, and independent async work (`Promise.all` / `Promise.allSettled`) in one cell to avoid unnecessary round trips.",
			"Use persistent state effectively: bind top-level imports, data, and helpers with `var` / `function` so they stay reusable across turns, offload large results to variables or files, and bring only the information you need into context.",
			`The REPL has a memory limit (${maxMemoryMiB} MiB) and is killed and reset if exceeded; manage variables and memory carefully to avoid unbounded growth.`,
			"Subprocesses have no default timeout: set `timeout` or manage termination yourself, and prefer awaiting async subprocesses over blocking `*Sync` calls for long or concurrent commands (a blocking subprocess resets the REPL on cell timeout; unawaited async ones keep running).",
			`Context compaction only summarizes conversation history; the persistent ${config.runtimeName} REPL stays alive. Store key working state, notes, or parsed data in top-level variables so you can inspect them after compaction to restore context and continue.`,
		];
		return options.allowPackageInstall ? [...base, packageInstallGuideline] : base;
	}

	function buildCodemodeDescription(
		nestedCatalogSection = "",
		options: CodemodeDescriptionOptions = {},
	): string {
		const includeToolBridge = options.hasCallableTools ?? true;
		const base = buildReplToolIntro({ maxViewChars: options.maxViewChars });
		const intro = (includeToolBridge ? [...base, ...config.toolBridgeLines] : base).join("\n");
		return nestedCatalogSection ? `${intro}\n\n${nestedCatalogSection}` : intro;
	}

	function buildReplResetNote(reason: string): string {
		return `[REPL state reset: ${reason}. Previous in-memory variables, functions, and imports were cleared; a fresh ${config.runtimeName} REPL process will start on the next call.]`;
	}

	function buildReplResetNotice(reason: string): string {
		return `${config.noticePrefix} The persistent ${config.runtimeName} REPL is fresh (${reason}).`;
	}

	function buildReplMemoryWarningNotice(rssMiB: number, limitMiB: number): string {
		return `${config.noticePrefix} The persistent ${config.runtimeName} REPL is using ${rssMiB} / ${limitMiB} MiB RSS.`;
	}

	const REPL_COMPACTION_NOTICE = `${config.noticePrefix} The persistent ${config.runtimeName} REPL stayed alive across compaction; existing in-memory variables, functions, and imports remain available.`;

	return {
		buildReplToolIntro,
		buildReplPromptGuidelines,
		buildCodemodeDescription,
		buildReplResetNote,
		buildReplResetNotice,
		buildReplMemoryWarningNotice,
		REPL_COMPACTION_NOTICE,
	};
}
