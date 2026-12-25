import {
	CODEMODE_TOOL_NAME,
	createReplPrompt,
	type CodemodeDescriptionOptions,
	type ReplMode,
	type ReplPromptGuidelinesOptions,
	type ReplToolIntroOptions,
} from "./shared/prompt-core.ts";

export {
	CODEMODE_TOOL_NAME,
	type CodemodeDescriptionOptions,
	type ReplMode,
	type ReplPromptGuidelinesOptions,
	type ReplToolIntroOptions,
};

export const REPL_RESET_MESSAGE_TYPE = "pi-repl-mode-reset";
export const REPL_COMPACTION_MESSAGE_TYPE = "pi-repl-mode-compaction";
export const REPL_MEMORY_WARNING_MESSAGE_TYPE = "pi-repl-mode-memory-warning";

export const REPL_PROMPT_SNIPPET =
	"Execute JavaScript in a persistent Node.js REPL with persistent state, reusable helpers, and direct Node.js APIs";

const piPrompt = createReplPrompt({
	runtimeName: "Node.js",
	runtimeApis: "standard Node.js APIs",
	installCommand: '`npm --prefix "$REPL_ENV" install ...`',
	noticePrefix: "[pi-repl-mode]",
	toolBridgeLines: [
		"- Tools: `await tools.<name>({ ...args })` resolves to a string (or an object when declared with `outputSchema`, including error objects—check its fields) and rejects on failure; calls still running when the cell ends are cancelled.",
		'- Discovery: `await api(...)` inspects unlisted tools and namespaces in one call — pass namespace names, tool names, or `{ query, namespace?, limit? }` (`ALL_TOOLS`, `searchTools`, `describeTool`, `describeNamespace` also work).',
	],
});

export const {
	buildReplToolIntro,
	buildReplPromptGuidelines,
	buildCodemodeDescription,
	buildReplResetNote,
	buildReplResetNotice,
	buildReplMemoryWarningNotice,
	REPL_COMPACTION_NOTICE,
} = piPrompt;

/** Pi-only `models.*` reference appended to the `codemode` description. */
export function buildModelReference(docsPath: string): string {
	return [
		'Models: `await models.getAvailableOfType(type)` lists "chat", "classifier" or "image" models.',
		"`models.classify()` and `models.generateImages()` use session credentials.",
		`See Models in ${docsPath} for request/response shapes (print results with \`console.log()\` and attach images with \`image()\`).`,
	].join(" ");
}
