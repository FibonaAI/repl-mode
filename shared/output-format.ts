import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";

export const DEFAULT_MAX_VIEW_CHARS = 50_000;
export const DEFAULT_MAX_LINE_CHARS = 4_000;
const CARET_CONTEXT_BEFORE = 400;
const MAX_CARET_MARKER_LEN = 200;

export interface TruncateMiddleInfo {
	omittedChars: number;
	totalLines: number;
	firstOmittedLine: number;
	lastOmittedLine: number;
}

export interface TruncateMiddleResult {
	text: string;
	truncated: boolean;
}

export interface CapLongLinesResult {
	text: string;
	truncated: boolean;
	cappedLines: number;
}

export interface OutputErrorBudgets {
	outputBudget: number;
	errorBudget: number;
	needsTruncation: boolean;
}

export interface SpillResult {
	fullOutputPath: string | undefined;
	spillSuffix: string;
}

export interface FormatOutputAndErrorOptions {
	spillError?: string;
	preCappedErrorLines?: number;
	preTruncatedError?: boolean;
}

export interface FormattedCellTextView {
	outputText: string;
	errorText: string;
	truncated: boolean;
	fullOutputPath: string | undefined;
}

interface CaretInfo {
	markerStart: number;
	markerEnd: number;
	marker: string;
}

export function resolveMaxViewChars(value: unknown, label = "maxViewChars"): number {
	if (value === undefined || value === null) return DEFAULT_MAX_VIEW_CHARS;
	if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
		throw new TypeError(`${label} must be a positive integer`);
	}
	return value;
}

export function resolveMaxLineChars(value: unknown, label = "maxLineChars"): number {
	if (value === undefined || value === null) return DEFAULT_MAX_LINE_CHARS;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
		throw new TypeError(`${label} must be a non-negative integer (0 to disable)`);
	}
	return value;
}

export function formatTimeoutSeconds(seconds: number): string {
	return `${Number(seconds.toFixed(3))}s`;
}

/**
 * Strip ANSI/VT terminal escape sequences from text for model-facing views.
 */
export function stripAnsi(text: string): string {
	return stripVTControlCharacters(text);
}

/** Keep model-provided cell descriptions on one line without terminal control sequences. */
export function formatCellDescription(value: unknown): string {
	return typeof value === "string" ? stripAnsi(value).replace(/[\s\p{Cc}]+/gu, " ").trim() : "";
}

/**
 * Collapse lines containing bare carriage returns (`\r` not followed by `\n`) by
 * keeping only the last non-empty `\r`-delimited segment on each such line, while
 * preserving CRLF (`\r\n`) line endings intact.
 */
export function collapseCarriageReturns(text: string): string {
	if (!/\r(?!\n)/.test(text)) return text;
	const parts = text.split(/(\r?\n)/);
	for (let i = 0; i < parts.length; i += 2) {
		const line = parts[i];
		if (!line.includes("\r")) continue;
		const frames = line.split("\r");
		let last = "";
		for (let j = frames.length - 1; j >= 0; j -= 1) {
			if (frames[j] !== "") {
				last = frames[j];
				break;
			}
		}
		parts[i] = last;
	}
	return parts.join("");
}

function safeEndIndex(text: string, end: number): number {
	const clamped = Math.max(0, Math.min(text.length, end));
	if (clamped > 0 && clamped < text.length) {
		const prev = text.charCodeAt(clamped - 1);
		const next = text.charCodeAt(clamped);
		if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
			return clamped - 1;
		}
	}
	return clamped;
}

function safeStartIndex(text: string, start: number): number {
	const clamped = Math.max(0, Math.min(text.length, start));
	if (clamped > 0 && clamped < text.length) {
		const prev = text.charCodeAt(clamped - 1);
		const curr = text.charCodeAt(clamped);
		if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) {
			return clamped + 1;
		}
	}
	return clamped;
}

function countLines(text: string): number {
	if (text === "") return 0;
	let count = 1;
	for (let i = 0; i < text.length; i += 1) {
		if (text.charCodeAt(i) === 10) count += 1;
	}
	return text.endsWith("\n") ? count - 1 : count;
}

function parseCaretLine(line: string): CaretInfo | null {
	const match = /^(?:[ \t]*[|│])?[ \t]*([~^]+)[ \t]*$/.exec(line);
	if (!match) return null;
	const marker = match[1];
	if (!marker.includes("^") || marker.length > MAX_CARET_MARKER_LEN) return null;
	const markerStart = line.indexOf(marker);
	return { markerStart, markerEnd: markerStart + marker.length, marker };
}

function capSingleLineMiddle(line: string, limit: number): { text: string; headEnd: number } {
	let contentBudget = limit;
	for (let k = 0; k < 2; k += 1) {
		const estOmitted = Math.max(1, line.length - contentBudget);
		const noticeLen = ` [... ${estOmitted} characters omitted ...] `.length;
		contentBudget = Math.max(0, limit - noticeLen);
	}
	if (contentBudget === 0) {
		return { text: `[... ${line.length} characters omitted ...]`, headEnd: 0 };
	}
	const headBudget = Math.floor(contentBudget / 3);
	const tailBudget = contentBudget - headBudget;
	const headEnd = safeEndIndex(line, headBudget);
	const tailStart = safeStartIndex(line, Math.max(headEnd, line.length - tailBudget));
	const omittedChars = Math.max(0, tailStart - headEnd);
	if (omittedChars === 0) {
		return { text: line, headEnd: line.length };
	}
	const head = line.slice(0, headEnd);
	const tail = line.slice(tailStart);
	const notice = `[... ${omittedChars} characters omitted ...]`;
	const prefix = head === "" ? "" : " ";
	const suffix = tail === "" ? "" : " ";
	return {
		text: `${head}${prefix}${notice}${suffix}${tail}`,
		headEnd,
	};
}

function capSingleLineAroundCaret(
	line: string,
	caret: CaretInfo,
	limit: number,
): { line: string; caretLine: string } | null {
	let windowBudget = limit;
	let before = 0;
	let rawStart = 0;
	let rawEnd = line.length;
	for (let k = 0; k < 3; k += 1) {
		before = Math.min(
			CARET_CONTEXT_BEFORE,
			Math.floor(windowBudget / 3),
			Math.max(0, windowBudget - caret.marker.length),
		);
		rawStart = Math.max(0, caret.markerStart - before);
		rawEnd = Math.min(line.length, rawStart + windowBudget);
		const leftLen = rawStart > 0 ? `[... ${rawStart} characters omitted ...] `.length : 0;
		const rightLen = rawEnd < line.length ? ` [... ${line.length - rawEnd} characters omitted ...]`.length : 0;
		const nextBudget = Math.max(0, limit - leftLen - rightLen);
		if (nextBudget === windowBudget) break;
		windowBudget = nextBudget;
	}
	if (windowBudget < caret.marker.length) return null;

	const winStart = safeStartIndex(line, rawStart);
	const winEnd = safeEndIndex(line, Math.max(winStart, rawEnd));
	if (winStart === 0 && winEnd === line.length) return null;

	const leftNotice = winStart > 0 ? `[... ${winStart} characters omitted ...] ` : "";
	const rightNotice = winEnd < line.length ? ` [... ${line.length - winEnd} characters omitted ...]` : "";
	const cappedLine = `${leftNotice}${line.slice(winStart, winEnd)}${rightNotice}`;
	const leadingPad =
		caret.markerStart > winStart ? line.slice(winStart, caret.markerStart).replace(/[^\t]/g, " ") : "";
	const alignedCaretLine = `${" ".repeat(leftNotice.length)}${leadingPad}${caret.marker}`;
	return { line: cappedLine, caretLine: alignedCaretLine };
}

/**
 * Cap extraordinarily long individual lines (such as minified JS bundles or
 * single-line dumps) to `maxLineChars`, preserving line count and CRLF endings.
 * When an immediately following caret line (`^`) points past the head window,
 * keeps a window around the caret and realigns the caret underneath it.
 */
export function capLongLines(text: string, maxLineChars = DEFAULT_MAX_LINE_CHARS): CapLongLinesResult {
	const limit = Math.max(0, Math.floor(maxLineChars));
	if (limit === 0 || text.length <= limit) {
		return { text, truncated: false, cappedLines: 0 };
	}
	const parts = text.split(/(\r?\n)/);
	let cappedLines = 0;
	for (let i = 0; i < parts.length; i += 2) {
		const line = parts[i];
		if (line.length <= limit) continue;
		const middle = capSingleLineMiddle(line, limit);
		const nextLine = i + 2 < parts.length ? parts[i + 2] : undefined;
		const caret = nextLine !== undefined ? parseCaretLine(nextLine) : null;
		if (caret && caret.markerStart < line.length && caret.markerEnd > middle.headEnd) {
			const around = capSingleLineAroundCaret(line, caret, limit);
			if (around) {
				parts[i] = around.line;
				parts[i + 2] = around.caretLine;
				cappedLines += 1;
				i += 2;
				continue;
			}
		}
		if (middle.text !== line) {
			parts[i] = middle.text;
			cappedLines += 1;
		}
	}
	if (cappedLines === 0) {
		return { text, truncated: false, cappedLines: 0 };
	}
	return { text: parts.join(""), truncated: true, cappedLines };
}

export function formatOmittedRange(info: TruncateMiddleInfo): string {
	if (info.totalLines > 1) {
		const linePart =
			info.firstOmittedLine === info.lastOmittedLine
				? `line ${info.firstOmittedLine} of ${info.totalLines}`
				: `lines ${info.firstOmittedLine}-${info.lastOmittedLine} of ${info.totalLines}`;
		return `${info.omittedChars} characters omitted (${linePart})`;
	}
	return `${info.omittedChars} characters omitted`;
}

/**
 * Allocate one shared `maxViewChars` inline budget across captured output and an
 * error message, keeping short errors intact when output overflows and splitting
 * fairly when both are large.
 */
export function splitOutputErrorBudgets(
	outputLength: number,
	errorLength: number,
	maxViewChars: number,
): OutputErrorBudgets {
	const total = outputLength + errorLength;
	if (total <= maxViewChars) {
		return { outputBudget: outputLength, errorBudget: errorLength, needsTruncation: false };
	}
	if (errorLength === 0) {
		return { outputBudget: maxViewChars, errorBudget: 0, needsTruncation: true };
	}
	if (outputLength === 0) {
		return { outputBudget: 0, errorBudget: maxViewChars, needsTruncation: true };
	}
	const half = Math.floor(maxViewChars / 2);
	if (errorLength <= half) {
		return {
			outputBudget: Math.max(0, maxViewChars - errorLength),
			errorBudget: errorLength,
			needsTruncation: true,
		};
	}
	if (outputLength <= half) {
		return {
			outputBudget: outputLength,
			errorBudget: Math.max(0, maxViewChars - outputLength),
			needsTruncation: true,
		};
	}
	return {
		outputBudget: half,
		errorBudget: maxViewChars - half,
		needsTruncation: true,
	};
}

/**
 * Truncate text past `maxChars` by keeping 1/3 head and 2/3 tail, snapping to
 * line boundaries when possible and avoiding split UTF-16 surrogate pairs.
 */
export function truncateMiddle(
	text: string,
	maxChars: number,
	formatNotice?: (info: TruncateMiddleInfo) => string,
): TruncateMiddleResult {
	const limit = Math.max(0, Math.floor(maxChars));
	if (text.length <= limit) {
		return { text, truncated: false };
	}
	if (limit === 0) {
		const totalLines = countLines(text);
		const info: TruncateMiddleInfo = {
			omittedChars: text.length,
			totalLines,
			firstOmittedLine: 1,
			lastOmittedLine: Math.max(1, totalLines),
		};
		const notice = formatNotice ? formatNotice(info) : `[... ${formatOmittedRange(info)} ...]`;
		return { text: notice, truncated: true };
	}

	const headBudget = Math.floor(limit / 3);
	const tailBudget = limit - headBudget;

	let headEnd = headBudget > 0 ? text.lastIndexOf("\n", headBudget - 1) : -1;
	if (headEnd < Math.floor(headBudget / 2)) {
		headEnd = safeEndIndex(text, headBudget);
	} else {
		headEnd += 1;
	}

	const rawTailStart = Math.max(headEnd, text.length - tailBudget);
	let tailStart = tailBudget > 0 ? text.indexOf("\n", rawTailStart) : text.length;
	if (
		tailStart === -1 ||
		tailStart + 1 >= text.length ||
		tailStart - rawTailStart > Math.floor(tailBudget / 2)
	) {
		tailStart = safeStartIndex(text, rawTailStart);
	} else {
		tailStart += 1;
	}

	if (tailStart <= headEnd) {
		headEnd = safeEndIndex(text, headBudget);
		tailStart = safeStartIndex(text, Math.max(headEnd, text.length - tailBudget));
	}

	const head = text.slice(0, headEnd);
	const tail = text.slice(tailStart);
	const omittedChars = Math.max(0, tailStart - headEnd);
	const totalLines = countLines(text);
	const firstOmittedLine =
		totalLines <= 1
			? 1
			: head === ""
				? 1
				: head.endsWith("\n")
					? countLines(head) + 1
					: countLines(head);
	const lastOmittedLine =
		totalLines <= 1
			? 1
			: tail === ""
				? totalLines
				: text.charCodeAt(tailStart - 1) === 10
					? totalLines - countLines(tail)
					: totalLines - countLines(tail) + 1;
	const clampedFirst = Math.max(1, Math.min(totalLines || 1, firstOmittedLine));
	const clampedLast = Math.max(clampedFirst, Math.min(totalLines || 1, lastOmittedLine));

	const info: TruncateMiddleInfo = {
		omittedChars,
		totalLines,
		firstOmittedLine: clampedFirst,
		lastOmittedLine: clampedLast,
	};
	const notice = formatNotice ? formatNotice(info) : `[... ${formatOmittedRange(info)} ...]`;
	const prefix = head === "" || head.endsWith("\n") ? "" : "\n";
	const suffix = tail === "" || tail.startsWith("\n") ? "" : "\n";

	return {
		text: `${head}${prefix}${notice}${suffix}${tail}`,
		truncated: true,
	};
}

/**
 * Prepare the model-facing output and error views: strip ANSI/VT escapes,
 * collapse bare carriage returns, cap ultra-long single lines when below the
 * overall view limit, and enforce one shared `maxViewChars` budget while
 * spilling raw uncleaned text via `spill`.
 */
export function formatOutputAndErrorView(
	rawOutput: string,
	rawError: string,
	maxViewChars: number,
	spill: (rawToSpill: string) => SpillResult,
	maxLineChars = DEFAULT_MAX_LINE_CHARS,
	options: FormatOutputAndErrorOptions | undefined = undefined,
): FormattedCellTextView {
	const cleanedOutput = collapseCarriageReturns(stripAnsi(rawOutput));
	const cleanedError = collapseCarriageReturns(stripAnsi(rawError));

	const shouldCapLines = maxLineChars > 0 && maxLineChars < maxViewChars;
	const cappedOutput = shouldCapLines
		? capLongLines(cleanedOutput, maxLineChars)
		: { text: cleanedOutput, truncated: false, cappedLines: 0 };
	const cappedError = shouldCapLines
		? capLongLines(cleanedError, maxLineChars)
		: { text: cleanedError, truncated: false, cappedLines: 0 };

	const preCappedErrorLines = Math.max(0, Math.floor(options?.preCappedErrorLines ?? 0));
	const preTruncatedError = Boolean(options?.preTruncatedError);
	const rawErrorToSpill = options?.spillError ?? rawError;

	const viewOutput = cappedOutput.text;
	const viewError = cappedError.text;
	const {
		outputBudget,
		errorBudget,
		needsTruncation: needsBudgetTruncation,
	} = splitOutputErrorBudgets(viewOutput.length, viewError.length, maxViewChars);
	const anyLineCapped = cappedOutput.truncated || cappedError.truncated || preCappedErrorLines > 0;
	const anyTruncated = needsBudgetTruncation || anyLineCapped || preTruncatedError;
	if (!anyTruncated) {
		return { outputText: viewOutput, errorText: viewError, truncated: false, fullOutputPath: undefined };
	}

	const rawToSpill =
		rawOutput && rawErrorToSpill ? `${rawOutput}\n${rawErrorToSpill}` : (rawOutput || rawErrorToSpill);
	const { fullOutputPath, spillSuffix } = spill(rawToSpill);

	const outputBudgetTruncated = viewOutput.length > outputBudget;
	const errorBudgetTruncated = viewError.length > errorBudget;

	let outputText = outputBudgetTruncated
		? truncateMiddle(
				viewOutput,
				outputBudget,
				(info) => `[Output truncated: ${formatOmittedRange(info)}${spillSuffix}]`,
			).text
		: viewOutput;
	let errorText = errorBudgetTruncated
		? truncateMiddle(
				viewError,
				errorBudget,
				(info) => `[Error truncated: ${formatOmittedRange(info)}${spillSuffix}]`,
			).text
		: viewError;

	if (!outputBudgetTruncated && !errorBudgetTruncated) {
		if (preTruncatedError) {
			const notice = `[Error truncated${spillSuffix}]`;
			errorText = errorText ? `${errorText}\n${notice}` : notice;
		} else if (anyLineCapped) {
			const totalCapped = cappedOutput.cappedLines + cappedError.cappedLines + preCappedErrorLines;
			const lineWord = totalCapped === 1 ? "1 line" : `${totalCapped} lines`;
			const capNotice = `[Long lines truncated: ${lineWord} exceeded ${maxLineChars} characters${spillSuffix}]`;
			if (cappedError.truncated || preCappedErrorLines > 0) {
				errorText = errorText ? `${errorText}\n${capNotice}` : capNotice;
			} else {
				outputText = outputText ? `${outputText}\n${capNotice}` : capNotice;
			}
		}
	}

	return { outputText, errorText, truncated: true, fullOutputPath };
}

/**
 * Format cell output and error text under one shared `maxViewChars` inline budget
 * and spill raw uncleaned text into `outputDir` when any truncation occurs.
 */
export function formatCellTextView(
	rawOutput: string,
	rawError: string,
	outputDir: string,
	maxViewChars: number,
	maxLineChars = DEFAULT_MAX_LINE_CHARS,
	options: FormatOutputAndErrorOptions | undefined = undefined,
	filePrefix = "",
): FormattedCellTextView {
	return formatOutputAndErrorView(
		rawOutput,
		rawError,
		maxViewChars,
		(rawToSpill) => {
			try {
				mkdirSync(outputDir, { recursive: true });
				const spillPath = join(outputDir, `${filePrefix}${randomUUID()}.txt`);
				writeFileSync(spillPath, rawToSpill, { encoding: "utf8", mode: 0o600, flag: "wx" });
				return { fullOutputPath: spillPath, spillSuffix: `. Full output saved to: ${spillPath}` };
			} catch (saveErr) {
				return {
					fullOutputPath: undefined,
					spillSuffix: `. Could not save full output: ${saveErr instanceof Error ? saveErr.message : String(saveErr)}`,
				};
			}
		},
		maxLineChars,
		options,
	);
}
