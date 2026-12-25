export const DEFAULT_MAX_VIEW_CHARS: number;
export const DEFAULT_MAX_LINE_CHARS: number;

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

export function formatTimeoutSeconds(seconds: number): string;
export function stripAnsi(text: string): string;
export function collapseCarriageReturns(text: string): string;
export function capLongLines(text: string, maxLineChars?: number): CapLongLinesResult;
export function formatOmittedRange(info: TruncateMiddleInfo): string;
export function splitOutputErrorBudgets(
	outputLength: number,
	errorLength: number,
	maxViewChars: number,
): OutputErrorBudgets;
export function truncateMiddle(
	text: string,
	maxChars: number,
	formatNotice?: (info: TruncateMiddleInfo) => string,
): TruncateMiddleResult;
export function formatOutputAndErrorView(
	rawOutput: string,
	rawError: string,
	maxViewChars: number,
	spill: (rawToSpill: string) => SpillResult,
	maxLineChars?: number,
	options?: FormatOutputAndErrorOptions,
): FormattedCellTextView;
