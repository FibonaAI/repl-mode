import {
	highlightCode,
	truncateToVisualLines,
	type Theme,
	type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text, type Component } from "@earendil-works/pi-tui";
import type { ReplNestedCallRecord } from "./bridge.ts";
import type { NodeReplToolDetails } from "./node-repl.ts";
import { CODEMODE_TOOL_NAME } from "./prompt.ts";

const CODE_PREVIEW_LINES = 10;
const CALL_PREVIEW_COUNT = 8;
const OUTPUT_PREVIEW_LINES = 5;
const COLLAPSED_ARGS_CHARS = 80;

function replaceTabs(text: string): string {
	return text.replace(/\t/g, "   ");
}

function formatDuration(ms: number | undefined): string {
	if (ms === undefined) return "";
	return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function statusIcon(call: ReplNestedCallRecord, theme: Theme): string {
	switch (call.status) {
		case "running":
			return theme.fg("warning", "…");
		case "ok":
			return theme.fg("success", "✓");
		case "error":
			return theme.fg("error", "✗");
		case "cancelled":
			return theme.fg("muted", "⊘");
	}
}

function formatExpandHint(
	theme: Theme,
	hidden: number,
	noun: string,
	keyHintFn?: (keybinding: "app.tools.expand", description: string) => string,
): string {
	const hint = keyHintFn ? keyHintFn("app.tools.expand", "to expand") : "";
	return hint
		? `${theme.fg("muted", `... (${hidden} more ${noun},`)} ${hint}${theme.fg("muted", ")")}`
		: theme.fg("muted", `... (${hidden} more ${noun})`);
}

function formatCall(call: ReplNestedCallRecord, theme: Theme, expanded: boolean): string {
	const args =
		!expanded && call.args.length > COLLAPSED_ARGS_CHARS
			? `${call.args.slice(0, COLLAPSED_ARGS_CHARS - 3)}...`
			: call.args;
	const duration = formatDuration(call.durationMs);
	let line = `${statusIcon(call, theme)} ${theme.fg("toolTitle", call.name)}`;
	if (args) line += ` ${theme.fg("muted", args)}`;
	if (duration) line += ` ${theme.fg("dim", duration)}`;
	if (expanded && call.error) {
		line += `\n    ${theme.fg("error", call.error.split("\n").join("\n    "))}`;
	}
	return line;
}

class VisualPreview implements Component {
	private readonly text: string;
	private readonly maxVisualLines: number;
	private readonly formatHint: (hidden: number) => string;
	private cachedWidth?: number;
	private cachedLines?: string[];

	constructor(text: string, maxVisualLines: number, formatHint: (hidden: number) => string) {
		this.text = text;
		this.maxVisualLines = maxVisualLines;
		this.formatHint = formatHint;
	}

	render(width: number): string[] {
		const targetWidth = Math.max(1, width);
		if (this.cachedLines !== undefined && this.cachedWidth === targetWidth) {
			return this.cachedLines;
		}
		const { visualLines, skippedCount } = truncateToVisualLines(
			this.text,
			this.maxVisualLines,
			targetWidth,
			0,
			"start",
		);
		const lines = skippedCount > 0 ? [...visualLines, this.formatHint(skippedCount)] : [...visualLines];
		this.cachedWidth = targetWidth;
		this.cachedLines = lines;
		return lines;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}
}

function highlightJavaScript(code: string): string {
	const normalized = replaceTabs(code.replace(/\r/g, "").trimEnd());
	try {
		return highlightCode(normalized, "javascript").join("\n");
	} catch {
		return normalized;
	}
}

function extractTextOutput(
	content: ReadonlyArray<{ type: string; text?: string; mimeType?: string }>,
	showImages?: boolean,
): string {
	const parts: string[] = [];
	for (const block of content) {
		if (block.type === "text" && typeof block.text === "string") {
			parts.push(block.text);
		} else if (block.type === "image" && !showImages) {
			parts.push(`[image: ${block.mimeType ?? "image"}]`);
		}
	}
	return parts.join("\n").trim();
}

export const replRenderers: ToolRenderers = {
	renderCall(args, theme, context) {
		const rawArgs = (args ?? {}) as { code?: unknown; timeout?: unknown };
		const code = typeof rawArgs.code === "string" ? rawArgs.code : null;
		const timeout =
			typeof rawArgs.timeout === "number" && Number.isFinite(rawArgs.timeout) && rawArgs.timeout > 0
				? rawArgs.timeout
				: undefined;

		let title = theme.fg("toolTitle", theme.bold(CODEMODE_TOOL_NAME));
		if (timeout !== undefined) {
			title += ` ${theme.fg("muted", `(timeout: ${timeout}s)`)}`;
		}

		const component = (context.lastComponent as Container | undefined) ?? new Container();
		component.clear();

		if (code === null) {
			component.addChild(new Text(`${title} ${theme.fg("error", "[invalid arg]")}`, 0, 0));
			return component;
		}

		component.addChild(new Text(title, 0, 0));
		if (code) {
			const highlighted = highlightJavaScript(code);
			component.addChild(
				context.expanded
					? new Text(highlighted, 0, 0)
					: new VisualPreview(highlighted, CODE_PREVIEW_LINES, (hidden) =>
							formatExpandHint(theme, hidden, "lines", context.keyHint),
						),
			);
		}
		return component;
	},

	renderResult(result, options, theme, context) {
		const component = (context.lastComponent as Container | undefined) ?? new Container();
		component.clear();

		const details = result.details as NodeReplToolDetails | undefined;
		const calls = details?.calls ?? [];
		if (calls.length > 0) {
			const shown = options.expanded ? calls : calls.slice(-CALL_PREVIEW_COUNT);
			const lines = shown.map((call) => formatCall(call, theme, options.expanded));
			if (shown.length < calls.length) {
				const hint = context.keyHint ? context.keyHint("app.tools.expand", "to expand") : "";
				const prefix = hint
					? `${theme.fg("muted", `... (${calls.length - shown.length} earlier calls,`)} ${hint}${theme.fg("muted", ")")}`
					: theme.fg("muted", `... (${calls.length - shown.length} earlier calls)`);
				lines.unshift(prefix);
			}
			component.addChild(new Spacer(1));
			component.addChild(new Text(lines.join("\n"), 0, 0));
		}

		const output = options.isPartial ? "" : extractTextOutput(result.content ?? [], context.showImages);
		if (output) {
			const color = context.isError ? "error" : "toolOutput";
			const styled = replaceTabs(output)
				.split("\n")
				.map((line) => theme.fg(color, line))
				.join("\n");
			component.addChild(new Spacer(1));
			if (options.expanded) {
				component.addChild(new Text(styled, 0, 0));
			} else {
				component.addChild(
					new VisualPreview(styled, OUTPUT_PREVIEW_LINES, (hidden) =>
						formatExpandHint(theme, hidden, "lines", context.keyHint),
					),
				);
				if (details?.fullOutputPath) {
					component.addChild(new Text(theme.fg("muted", `Full output: ${details.fullOutputPath}`), 0, 0));
				}
			}
		}

		return component;
	},
};
