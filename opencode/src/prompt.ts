import { CODEMODE_TOOL_NAME, createReplPrompt, type ReplPromptGuidelinesOptions } from "./shared/prompt-core.ts";

export { CODEMODE_TOOL_NAME };

const opencodePrompt = createReplPrompt({
	runtimeName: "Bun",
	runtimeApis: "standard Bun and Node.js APIs",
	installCommand: '`"$REPL_ENV/bin/bun" add --cwd "$REPL_ENV" ...`',
	noticePrefix: "[opencode-repl-mode]",
	toolBridgeLines: [
		"- Tools: `await tools.<name>({ ...args })` (or `await tools.<namespace>.<name>({ ...args })` for namespaced tools) resolves to the tool's structured output and rejects on failure; calls still running when the cell ends are cancelled.",
		"- Discovery: `search(query | { query?, namespace?, limit?, offset? })` finds unlisted tools and returns their exact `path`, `description`, and `signature`.",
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
} = opencodePrompt;

export function buildReplSystemPrompt(options: ReplPromptGuidelinesOptions = {}): string {
	return ["# Persistent Bun REPL (`codemode`)", ...buildReplPromptGuidelines(options).map((line) => `- ${line}`)].join("\n");
}
