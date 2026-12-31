import { DEFAULT_CELL_TIMEOUT_SECONDS } from "./node-repl.ts";
import { formatCellDescription } from "./shared/output-format.ts";
import { CELL_DESCRIPTION_OPTIONS } from "./shared/prompt-core.ts";

/** OpenAI Responses custom tools carry one raw string. JavaScript syntax is checked by the REPL. */
export const REPL_FREEFORM_SAMPLING = {
	type: "grammar",
	variants: { openai_lark: String.raw`start: "// @options:" OPTIONS "\n" SOURCE
OPTIONS: /[^\n]+/
SOURCE: /[\s\S]+/` },
} as const;

export function buildFreeformInputDescription(defaultTimeout = DEFAULT_CELL_TIMEOUT_SECONDS): string {
	return [
		'Raw JavaScript input starts with a line like `// @options: {"description":"List test files","timeout":30}`, followed by the code on the next line.',
		`\`description\` is required. ${CELL_DESCRIPTION_OPTIONS.description} \`timeout\` is optional (default ${defaultTimeout}s).`,
	].join(" ");
}

/** Parse the freeform call header without changing the source or its line numbers. */
export function readFreeformOptions(code: string) {
	const header = /^[\t ]*\/\/ @options:([^\r\n\u2028\u2029]*)(?:\r?\n|$)/.exec(code);
	if (!header) throw new Error('Freeform input must start with // @options: {"description":"..."} followed by JavaScript.');
	let options: unknown;
	try {
		options = JSON.parse(header[1]!);
	} catch {
		throw new Error("@options must contain a valid JSON object.");
	}
	if (
		!options || typeof options !== "object" || Array.isArray(options) ||
		Object.keys(options).some((key) => key !== "description" && key !== "timeout")
	) {
		throw new Error('@options accepts only "description" and optional "timeout".');
	}
	const description = "description" in options ? formatCellDescription(options.description) : "";
	if (!description) throw new Error('@options requires a non-empty "description" string.');
	const timeout = "timeout" in options ? options.timeout : undefined;
	if (timeout !== undefined && (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0)) {
		throw new Error('@options "timeout" must be a finite positive number of seconds.');
	}
	return { description, timeout, source: code.slice(header[0].length) };
}
