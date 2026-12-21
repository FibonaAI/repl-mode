import { DEFAULT_CELL_TIMEOUT_SECONDS } from "./node-repl.ts";

/** OpenAI Responses custom tools carry one raw string. JavaScript syntax is checked by the REPL. */
export const REPL_FREEFORM_SAMPLING = {
	type: "grammar",
	variants: { openai_lark: String.raw`start: SOURCE
SOURCE: /[\s\S]+/` },
} as const;

export function buildFreeformInputDescription(defaultTimeout = DEFAULT_CELL_TIMEOUT_SECONDS): string {
	return `Raw JavaScript input may start with \`// @options: {"timeout": <seconds>}\` to override the ${defaultTimeout}s default cell timeout.`;
}

/** The header is a JS comment; leave it in place to preserve source and line numbers. */
export function readFreeformTimeout(code: string): number | undefined {
	const header = /^[\t ]*\/\/ @options:([^\r\n]*)(?:\r?\n|$)/.exec(code);
	if (!header) return undefined;
	if (!code.slice(header[0].length).trim()) throw new Error("@options must be followed by JavaScript source.");
	let options: unknown;
	try {
		options = JSON.parse(header[1]!);
	} catch {
		throw new Error("@options must contain a valid JSON object.");
	}
	if (!options || typeof options !== "object" || Array.isArray(options) || Object.keys(options).some(key => key !== "timeout")) {
		throw new Error('@options must be an object with only the optional "timeout" field.');
	}
	if (!("timeout" in options)) return undefined;
	if (typeof options.timeout !== "number" || !Number.isFinite(options.timeout) || options.timeout <= 0) {
		throw new Error('@options "timeout" must be a finite positive number of seconds.');
	}
	return options.timeout;
}
