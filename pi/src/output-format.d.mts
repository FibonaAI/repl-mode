export const DEFAULT_MAX_VIEW_CHARS: number;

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

export interface OutputErrorBudgets {
	outputBudget: number;
	errorBudget: number;
	needsTruncation: boolean;
}

export function formatTimeoutSeconds(seconds: number): string;
export function collapseCarriageReturns(text: string): string;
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
