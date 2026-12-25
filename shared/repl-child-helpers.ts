import { isUtf8 } from "node:buffer";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import repl from "node:repl";
import { formatWithOptions, inspect, types } from "node:util";
import { Script } from "node:vm";
import {
	capLongLines,
	collapseCarriageReturns,
	DEFAULT_MAX_LINE_CHARS,
	stripAnsi,
	truncateMiddle,
} from "./output-format.ts";

export const MAX_OUTPUT_CHARS = 16 * 1024 * 1024;
export const SUBPROCESS_STREAM_MAX_CHARS = 10_000;
export const IMAGE_HINT =
	'image() expects a local file path, Buffer/Uint8Array, base64 data: URL, { image_url }, or { type: "image", data, mimeType }';

export type DetectedImageMimeType =
	| "image/png"
	| "image/jpeg"
	| "image/gif"
	| "image/webp"
	| "image/bmp";

export interface ParsedImageInput {
	bytes: Buffer;
	mimeType: DetectedImageMimeType;
	sourcePath?: string;
}

export interface FormattedReplErrorDetails {
	text: string;
	rawText?: string;
	cappedLines?: number;
	truncated?: boolean;
}

export function detectImageMimeType(buf: Uint8Array): DetectedImageMimeType | null {
	if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
	if (
		buf.length >= 8 &&
		buf[0] === 0x89 &&
		buf[1] === 0x50 &&
		buf[2] === 0x4e &&
		buf[3] === 0x47 &&
		buf[4] === 0x0d &&
		buf[5] === 0x0a &&
		buf[6] === 0x1a &&
		buf[7] === 0x0a
	) {
		return "image/png";
	}
	if (buf.length >= 6) {
		const head6 = Buffer.from(buf.buffer, buf.byteOffset, 6).toString("ascii");
		if (head6 === "GIF87a" || head6 === "GIF89a") return "image/gif";
	}
	if (
		buf.length >= 12 &&
		Buffer.from(buf.buffer, buf.byteOffset, 4).toString("ascii") === "RIFF" &&
		Buffer.from(buf.buffer, buf.byteOffset + 8, 4).toString("ascii") === "WEBP"
	) {
		return "image/webp";
	}
	if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) return "image/bmp";
	return null;
}

export function decodeBase64(raw: string): Buffer {
	const cleaned = raw.replace(/\s+/g, "");
	if (cleaned.length === 0 || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
		throw new TypeError("image() received invalid base64 image data");
	}
	return Buffer.from(cleaned, "base64");
}

export function parseDataUri(url: string): Buffer {
	const comma = url.indexOf(",");
	const header = comma === -1 ? "" : url.slice(5, comma).toLowerCase();
	if (comma === -1 || !header.split(";").includes("base64")) {
		throw new TypeError("image() expects a base64 data URI (e.g. data:image/png;base64,...)");
	}
	return decodeBase64(url.slice(comma + 1));
}

export function resolveImagePath(inputPath: string, cwd: string): string {
	let p = inputPath.trim();
	if (p.startsWith("@")) p = p.slice(1);
	if (p === "~") return homedir();
	if (p.startsWith("~/") || p.startsWith("~\\")) return resolve(homedir(), p.slice(2));
	return resolve(cwd, p);
}

export function parseImageInput(value: unknown, cwd: string): ParsedImageInput {
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (!trimmed) throw new TypeError(IMAGE_HINT);
		const lower = trimmed.toLowerCase();
		if (lower.startsWith("http://") || lower.startsWith("https://")) {
			throw new TypeError(
				"image() does not support remote HTTP(S) URLs directly. Download the image with fetch() first and pass the Buffer or saved file path.",
			);
		}
		if (lower.startsWith("data:")) {
			const bytes = parseDataUri(trimmed);
			const mimeType = detectImageMimeType(bytes);
			if (!mimeType) throw new TypeError("image() data URI is not a supported PNG, JPEG, GIF, WebP, or BMP image");
			return { bytes, mimeType };
		}
		const sourcePath = resolveImagePath(trimmed, cwd);
		const bytes = readFileSync(sourcePath);
		const mimeType = detectImageMimeType(bytes);
		if (!mimeType) {
			throw new TypeError(`image() could not recognize "${trimmed}" as a supported PNG, JPEG, GIF, WebP, or BMP image`);
		}
		return { bytes, mimeType, sourcePath };
	}

	if (Buffer.isBuffer(value) || value instanceof Uint8Array || types.isUint8Array(value)) {
		const view = value as Uint8Array;
		const copy = Buffer.from(view.buffer, view.byteOffset, view.byteLength);
		const bytes = Buffer.from(copy);
		const mimeType = detectImageMimeType(bytes);
		if (!mimeType) throw new TypeError("image() buffer is not a supported PNG, JPEG, GIF, WebP, or BMP image");
		return { bytes, mimeType };
	}

	if (typeof value === "object" && value !== null && !Array.isArray(value)) {
		const obj = value as { image_url?: unknown; type?: unknown; data?: unknown };
		if (obj.image_url !== undefined) {
			if (typeof obj.image_url !== "string" || !obj.image_url.trim()) {
				throw new TypeError(IMAGE_HINT);
			}
			const trimmedUrl = obj.image_url.trim();
			const lowerUrl = trimmedUrl.toLowerCase();
			if (lowerUrl.startsWith("http://") || lowerUrl.startsWith("https://")) {
				throw new TypeError(
					"image() does not support remote HTTP(S) URLs directly. Download the image with fetch() first and pass the Buffer or saved file path.",
				);
			}
			if (!lowerUrl.startsWith("data:")) {
				throw new TypeError("image() image_url expects a base64 data URI (e.g. data:image/png;base64,...)");
			}
			const bytes = parseDataUri(trimmedUrl);
			const mimeType = detectImageMimeType(bytes);
			if (!mimeType) throw new TypeError("image() data URI is not a supported PNG, JPEG, GIF, WebP, or BMP image");
			return { bytes, mimeType };
		}
		if (obj.type === "image") {
			if (typeof obj.data !== "string" || !obj.data.trim()) {
				throw new TypeError("image() expected non-empty base64 data in image block");
			}
			const raw = obj.data.trim();
			const bytes = raw.toLowerCase().startsWith("data:") ? parseDataUri(raw) : decodeBase64(raw);
			const mimeType = detectImageMimeType(bytes);
			if (!mimeType) throw new TypeError("image() block data is not a supported PNG, JPEG, GIF, WebP, or BMP image");
			return { bytes, mimeType };
		}
	}

	throw new TypeError(IMAGE_HINT);
}

/** Unwrap `repl.Recoverable` and recover full `SyntaxError` diagnostics when Node/Bun swallows the message. */
export function replError(error: unknown, code: string, filename: string): unknown {
	let actual: unknown = error;
	while (actual instanceof repl.Recoverable && actual.err) actual = actual.err;
	const errObj = actual as { name?: unknown; message?: unknown } | null | undefined;
	const msg = typeof errObj?.message === "string" ? errObj.message : "";
	if (
		errObj?.name !== "SyntaxError" ||
		(msg.trim() && !/Unexpected token ['"]?(?:\n|\))['"]?\s*$/.test(msg))
	) {
		return actual;
	}
	for (const source of [code, `(async () => {${code}\n})`]) {
		try {
			new Script(source, { filename });
		} catch (diagnosed) {
			const diag = diagnosed as { name?: unknown; message?: unknown } | null | undefined;
			const diagMsg = typeof diag?.message === "string" ? diag.message : "";
			if (diag?.name === "SyntaxError" && !/await is only valid/.test(diagMsg)) {
				return diagnosed;
			}
		}
	}
	return actual;
}

function boundRawStream(rawText: string): string {
	if (rawText.length <= MAX_OUTPUT_CHARS) return rawText;
	let end = MAX_OUTPUT_CHARS;
	const prev = rawText.charCodeAt(end - 1);
	const next = rawText.charCodeAt(end);
	if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end -= 1;
	return `${rawText.slice(0, end)}\n[... ${rawText.length - end} characters omitted from raw spill (exceeded ${MAX_OUTPUT_CHARS} char limit) ...]`;
}

function formatSubprocessStream(
	name: string,
	value: string | Buffer,
	maxLineChars = DEFAULT_MAX_LINE_CHARS,
): { view: string; raw: string; cappedLines: number; streamTruncated: boolean } {
	const isBuffer = Buffer.isBuffer(value);
	if (isBuffer && !isUtf8(value)) {
		const summary = `${name}: <binary, ${value.length} bytes>`;
		return { view: summary, raw: summary, cappedLines: 0, streamTruncated: false };
	}
	const rawText = isBuffer ? value.toString("utf8") : value;
	// Commands can emit ANSI escapes even when our own inspector has colors disabled.
	const text = stripAnsi(rawText);
	if (isBuffer && /[\x00-\x08\x0e-\x1f\x7f]/.test(text)) {
		const summary = `${name}: <binary, ${value.length} bytes>`;
		return { view: summary, raw: summary, cappedLines: 0, streamTruncated: false };
	}
	const collapsed = collapseCarriageReturns(text);
	const lineCap =
		maxLineChars > 0 && maxLineChars < SUBPROCESS_STREAM_MAX_CHARS
			? capLongLines(collapsed, maxLineChars)
			: { text: collapsed, truncated: false, cappedLines: 0 };
	// Keep util.inspect's default string bound while preserving both start and end diagnostics.
	const middle = truncateMiddle(lineCap.text, SUBPROCESS_STREAM_MAX_CHARS);
	return {
		view: `${name}:\n${middle.text}`,
		raw: `${name}:\n${boundRawStream(rawText)}`,
		cappedLines: lineCap.cappedLines,
		streamTruncated: middle.truncated,
	};
}

export function formatSubprocessError(
	error: unknown,
	maxLineChars = DEFAULT_MAX_LINE_CHARS,
): FormattedReplErrorDetails | undefined {
	if (!types.isNativeError(error) || !Object.hasOwn(error, "stdout") || !Object.hasOwn(error, "stderr")) return;
	// Read stream descriptors rather than invoking getters on a thrown error.
	const descriptors = Object.getOwnPropertyDescriptors(error) as Record<string, PropertyDescriptor>;
	const { stdout, stderr, output, message, stack: _stack, ...metadata } = descriptors;
	const stdoutVal = stdout?.value;
	const stderrVal = stderr?.value;
	if (![stdoutVal, stderrVal].every((value) => typeof value === "string" || Buffer.isBuffer(value))) return;
	if (output) {
		// execSync/execFileSync expose [null, stdout, stderr]. Keep any nonstandard output intact.
		const streams = output.value;
		if (!metadata.status || !metadata.pid || !Array.isArray(streams) || streams.length !== 3) return;
		const [input, out, err] = [0, 1, 2].map((i) => Object.getOwnPropertyDescriptor(streams, i)?.value);
		if (input !== null || out !== stdoutVal || err !== stderrVal) return;
	} else if (typeof metadata.cmd?.value !== "string" || typeof metadata.killed?.value !== "boolean") {
		return; // Not a promisified exec/execFile error either.
	}
	if (metadata.cause || inspect.custom in error) return;
	const trace = error.stack;
	if (typeof trace !== "string") return;
	if (metadata.error?.value === error) delete metadata.error; // spawnSync timeout self-reference
	if (metadata.signal?.value === null) delete metadata.signal;
	const cmd = metadata.cmd?.value;
	if (typeof cmd === "string" && cmd.length > 0 && trace.includes(cmd)) {
		const frameIdx = trace.indexOf("\n    at ");
		const traceHeader = frameIdx === -1 ? trace : trace.slice(0, frameIdx);
		if (typeof message?.value === "string" ? message.value.includes(cmd) : traceHeader.includes(cmd)) {
			delete metadata.cmd;
		}
	}
	delete metadata.pid;
	const details = Object.defineProperties({}, metadata);
	const detailsText = inspect(details, { colors: false, customInspect: false });
	const stdoutPart = formatSubprocessStream("stdout", stdoutVal as string | Buffer, maxLineChars);
	const stderrPart = formatSubprocessStream("stderr", stderrVal as string | Buffer, maxLineChars);
	const view = [trace, detailsText, stdoutPart.view, stderrPart.view].join("\n");
	const rawText =
		stdoutPart.raw !== stdoutPart.view || stderrPart.raw !== stderrPart.view
			? [trace, detailsText, stdoutPart.raw, stderrPart.raw].join("\n")
			: undefined;
	const cappedLines = stdoutPart.cappedLines + stderrPart.cappedLines;
	const truncated = stdoutPart.streamTruncated || stderrPart.streamTruncated;
	return {
		text: view,
		...(rawText !== undefined ? { rawText } : {}),
		...(cappedLines > 0 ? { cappedLines } : {}),
		...(truncated ? { truncated: true } : {}),
	};
}

export function formatReplErrorDetails(
	error: unknown,
	maxLineChars = DEFAULT_MAX_LINE_CHARS,
	fallbackMessage = "REPL error could not be rendered",
): FormattedReplErrorDetails {
	if (typeof error === "string") return { text: error };
	try {
		const subprocess = formatSubprocessError(error, maxLineChars);
		if (subprocess !== undefined) return subprocess;
	} catch {
		/* Fall back to generic inspection for unusual error objects. */
	}
	try {
		return { text: inspect(error, { colors: false }) };
	} catch {
		/* Custom inspect hooks can be user code. */
	}
	try {
		return { text: inspect(error, { colors: false, customInspect: false }) };
	} catch {
		/* Ignore throwing property getters during fallback inspection. */
	}
	try {
		const stack = (error as { stack?: unknown } | null | undefined)?.stack;
		if (typeof stack === "string") return { text: stack };
	} catch {
		/* Error stack getters can be user code. */
	}
	try {
		return { text: String(error) };
	} catch {
		return { text: fallbackMessage };
	}
}

export function formatReplError(
	error: unknown,
	maxLineChars = DEFAULT_MAX_LINE_CHARS,
	fallbackMessage = "REPL error could not be rendered",
): string {
	return formatReplErrorDetails(error, maxLineChars, fallbackMessage).text;
}

export function sendIpc(message: unknown): boolean {
	if (!process.connected || typeof process.send !== "function") return false;
	try {
		process.send(message);
		return true;
	} catch {
		/* Ignore broken IPC during teardown. */
		return false;
	}
}

export function sendIpcWithJsonFallback(message: unknown, jsonFallbackMessage: () => unknown): void {
	if (!process.connected || typeof process.send !== "function") return;
	try {
		process.send(message);
	} catch (error) {
		const code = (error as { code?: unknown } | null | undefined)?.code;
		if (!process.connected || code === "ERR_IPC_CHANNEL_CLOSED" || code === "EPIPE") return;
		try {
			process.send(jsonFallbackMessage());
		} catch {
			/* Ignore broken IPC during teardown. */
		}
	}
}

export function jsonClone(value: unknown): unknown {
	return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

export const MAX_OUTPUT_ITEMS = 100_000;
export const OUTPUT_FLUSH_THRESHOLD_CHARS = 64 * 1024;
export const MAX_IMAGES_PER_CELL = 16;
export const MAX_TOTAL_IMAGE_BYTES = 64 * 1024 * 1024;
const INSPECT_OPTIONS = { depth: 8, maxArrayLength: null, maxStringLength: null, colors: false } as const;

export interface OutputCaptureSpan {
	cellId: number;
	settled: boolean;
	outputChars: number;
	outputItems: number;
	imageCount: number;
	totalImageBytes: number;
	hasText: boolean;
	endsWithNewline: boolean;
	pendingTextParts: string[];
	pendingTextChars: number;
	flushHandle: ReturnType<typeof setImmediate> | undefined;
}

export function createOutputCaptureFields(endsWithNewline = false): Omit<OutputCaptureSpan, "cellId" | "settled"> {
	return {
		outputChars: 0,
		outputItems: 0,
		imageCount: 0,
		totalImageBytes: 0,
		hasText: false,
		endsWithNewline,
		pendingTextParts: [],
		pendingTextChars: 0,
		flushHandle: undefined,
	};
}

export function isBareSpecifier(specifier: string): boolean {
	return (
		Boolean(specifier) &&
		!specifier.startsWith(".") &&
		!specifier.startsWith("/") &&
		!specifier.startsWith("#") &&
		!/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(specifier)
	);
}

export function flushPendingText(span: OutputCaptureSpan | undefined): void {
	if (!span) return;
	if (span.flushHandle !== undefined) {
		clearImmediate(span.flushHandle);
		span.flushHandle = undefined;
	}
	if (span.pendingTextParts.length === 0) return;
	const text = span.pendingTextParts.length === 1 ? span.pendingTextParts[0] : span.pendingTextParts.join("");
	span.pendingTextParts.length = 0;
	span.pendingTextChars = 0;
	sendIpc({ type: "output", cellId: span.cellId, item: { type: "stream", text } });
}

function scheduleTextFlush(span: OutputCaptureSpan): void {
	if (span.pendingTextChars >= OUTPUT_FLUSH_THRESHOLD_CHARS) {
		flushPendingText(span);
		return;
	}
	if (span.flushHandle === undefined) {
		span.flushHandle = setImmediate(() => {
			span.flushHandle = undefined;
			if (!span.settled) flushPendingText(span);
		});
	}
}

function recordOutputQuota(span: OutputCaptureSpan, charCount: number): void {
	span.outputChars += charCount;
	span.outputItems += 1;
	if (span.outputChars > MAX_OUTPUT_CHARS || span.outputItems > MAX_OUTPUT_ITEMS) {
		throw new RangeError(
			`REPL output exceeded the limit of ${MAX_OUTPUT_CHARS} characters or ${MAX_OUTPUT_ITEMS} output calls. Print a summary instead, or write large data to a file.`,
		);
	}
}

export function pushLine(span: OutputCaptureSpan | undefined, text: string): void {
	if (!span || span.settled) return;
	recordOutputQuota(span, text.length);
	if (span.hasText && !span.endsWithNewline) {
		span.pendingTextParts.push("\n");
		span.pendingTextChars += 1;
	}
	if (text.length > 0) {
		span.pendingTextParts.push(text, "\n");
		span.pendingTextChars += text.length + 1;
	} else {
		span.pendingTextParts.push("\n");
		span.pendingTextChars += 1;
	}
	span.hasText = true;
	span.endsWithNewline = true;
	scheduleTextFlush(span);
}

export function pushStream(span: OutputCaptureSpan | undefined, text: string): void {
	if (!span || span.settled || text.length === 0) return;
	recordOutputQuota(span, text.length);
	span.pendingTextParts.push(text);
	span.pendingTextChars += text.length;
	span.hasText = true;
	span.endsWithNewline = text.charCodeAt(text.length - 1) === 10;
	scheduleTextFlush(span);
}

export function pushOutput(span: OutputCaptureSpan | undefined, item: unknown, charCount: number): void {
	if (!span || span.settled) return;
	recordOutputQuota(span, charCount);
	flushPendingText(span);
	sendIpc({ type: "output", cellId: span.cellId, item });
}

/**
 * Intercept `process.stdout` / `process.stderr` and wire `console` and `image()` on the
 * REPL context so explicit output and captured images arrive over IPC in exact call order.
 */
export function installOutputCapture(
	context: Record<string, unknown>,
	options: {
		getSpan: () => OutputCaptureSpan | undefined;
		getStreamSpan?: () => OutputCaptureSpan | undefined;
	},
): void {
	const { getSpan } = options;
	const getStreamSpan = options.getStreamSpan ?? getSpan;

	function pushConsole(...args: unknown[]): void {
		const span = getSpan();
		if (!span || span.settled) return;
		const rendered =
			args.length === 1 && typeof args[0] === "string"
				? args[0]
				: args.length === 0
					? ""
					: formatWithOptions({ colors: false }, ...args);
		pushLine(span, rendered);
	}

	function interceptStream(stream: NodeJS.WriteStream): void {
		const originalWrite = stream.write.bind(stream) as (
			chunk: Uint8Array | string,
			encoding?: BufferEncoding | ((err?: Error | null) => void),
			callback?: (err?: Error | null) => void,
		) => boolean;
		stream.write = function patchedWrite(
			chunk: Uint8Array | string,
			encoding?: BufferEncoding | ((err?: Error | null) => void),
			callback?: (err?: Error | null) => void,
		): boolean {
			const cb = typeof encoding === "function" ? encoding : callback;
			const enc: BufferEncoding = typeof encoding === "string" ? encoding : "utf8";
			const span = getStreamSpan();
			if (span && !span.settled) {
				const text =
					typeof chunk === "string"
						? chunk
						: Buffer.isBuffer(chunk)
							? chunk.toString(enc)
							: chunk instanceof Uint8Array
								? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString(enc)
								: String(chunk);
				try {
					if (text.length > 0) pushStream(span, text);
					if (typeof cb === "function") cb();
					return true;
				} catch (err) {
					if (typeof cb === "function") cb(err instanceof Error ? err : new Error(String(err)));
					throw err;
				}
			}
			return originalWrite(chunk, encoding, callback);
		} as typeof stream.write;
	}

	interceptStream(process.stdout);
	interceptStream(process.stderr);

	context.console = {
		log: (...args: unknown[]) => pushConsole(...args),
		info: (...args: unknown[]) => pushConsole(...args),
		warn: (...args: unknown[]) => pushConsole(...args),
		error: (...args: unknown[]) => pushConsole(...args),
		debug: (...args: unknown[]) => pushConsole(...args),
		dir: (obj: unknown, opts?: Record<string, unknown>) =>
			pushConsole(inspect(obj, { ...INSPECT_OPTIONS, ...(opts ?? {}), colors: false })),
		table: (data: unknown) => pushConsole(inspect(data, INSPECT_OPTIONS)),
		assert: (condition: unknown, ...args: unknown[]) => {
			if (!condition) pushConsole("Assertion failed:", ...args);
		},
	};

	context.image = (value: unknown) => {
		const span = getSpan();
		if (!span || span.settled) return;
		if (span.imageCount >= MAX_IMAGES_PER_CELL) {
			throw new RangeError(`image() limit exceeded: at most ${MAX_IMAGES_PER_CELL} images per cell`);
		}
		const captured = parseImageInput(value, process.cwd());
		if (span.totalImageBytes + captured.bytes.length > MAX_TOTAL_IMAGE_BYTES) {
			throw new RangeError(
				`image() total size exceeded the limit of ${MAX_TOTAL_IMAGE_BYTES} bytes in a single cell`,
			);
		}
		span.imageCount += 1;
		span.totalImageBytes += captured.bytes.length;
		pushOutput(span, { type: "image", captured }, Math.ceil((captured.bytes.length * 4) / 3));
	};
}
