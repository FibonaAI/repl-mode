import { AsyncLocalStorage } from "node:async_hooks";
import { isUtf8 } from "node:buffer";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import repl from "node:repl";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { formatWithOptions, inspect, types } from "node:util";
import { Script } from "node:vm";
import {
	capLongLines,
	collapseCarriageReturns,
	DEFAULT_MAX_LINE_CHARS,
	stripAnsi,
	truncateMiddle,
} from "./output-format.mjs";
import { defineToolGlobals, EMPTY_FROZEN_TOOLS, segmentsOf } from "./tools-proxy.mjs";

const MAX_OUTPUT_CHARS = 16 * 1024 * 1024;
const MAX_OUTPUT_ITEMS = 100_000;
const OUTPUT_FLUSH_THRESHOLD_CHARS = 64 * 1024;
const MAX_IMAGES_PER_CELL = 16;
const MAX_TOTAL_IMAGE_BYTES = 64 * 1024 * 1024;
const CELL_REFERRER_RE = /\/pi-repl-cell-\d+\.mjs$/;
const INSPECT_OPTIONS = { depth: 8, maxArrayLength: null, maxStringLength: null, colors: false };
const IMAGE_HINT =
	'image() expects a local file path, Buffer/Uint8Array, base64 data: URL, { image_url }, or { type: "image", data, mimeType }';

const envDirArg = process.argv[2]?.trim() || "";
const envDir = envDirArg ? resolve(envDirArg) : undefined;
const envPkg = envDir ? join(envDir, "package.json") : undefined;
if (envDir && envPkg) {
	mkdirSync(envDir, { recursive: true });
	if (!existsSync(envPkg)) writeFileSync(envPkg, '{"private":true}\n');
	process.env.REPL_ENV = envDir;
} else {
	delete process.env.REPL_ENV;
}

const isBareSpecifier = (specifier) =>
	Boolean(specifier) &&
	!specifier.startsWith(".") &&
	!specifier.startsWith("/") &&
	!specifier.startsWith("#") &&
	!/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(specifier);


function detectImageMimeType(buf) {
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

function decodeBase64(raw) {
	const cleaned = raw.replace(/\s+/g, "");
	if (cleaned.length === 0 || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
		throw new TypeError("image() received invalid base64 image data");
	}
	return Buffer.from(cleaned, "base64");
}

function parseDataUri(url) {
	const comma = url.indexOf(",");
	const header = comma === -1 ? "" : url.slice(5, comma).toLowerCase();
	if (comma === -1 || !header.split(";").includes("base64")) {
		throw new TypeError("image() expects a base64 data URI (e.g. data:image/png;base64,...)");
	}
	return decodeBase64(url.slice(comma + 1));
}

function resolveImagePath(inputPath, cwd) {
	let p = inputPath.trim();
	if (p.startsWith("@")) p = p.slice(1);
	if (p === "~") return homedir();
	if (p.startsWith("~/") || p.startsWith("~\\")) return resolve(homedir(), p.slice(2));
	return resolve(cwd, p);
}

function parseImageInput(value, cwd) {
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
		const copy = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
		const bytes = Buffer.from(copy);
		const mimeType = detectImageMimeType(bytes);
		if (!mimeType) throw new TypeError("image() buffer is not a supported PNG, JPEG, GIF, WebP, or BMP image");
		return { bytes, mimeType };
	}

	if (typeof value === "object" && value !== null && !Array.isArray(value)) {
		if (value.image_url !== undefined) {
			if (typeof value.image_url !== "string" || !value.image_url.trim()) {
				throw new TypeError(IMAGE_HINT);
			}
			const trimmedUrl = value.image_url.trim();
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
		if (value.type === "image") {
			if (typeof value.data !== "string" || !value.data.trim()) {
				throw new TypeError("image() expected non-empty base64 data in image block");
			}
			const raw = value.data.trim();
			const bytes = raw.toLowerCase().startsWith("data:") ? parseDataUri(raw) : decodeBase64(raw);
			const mimeType = detectImageMimeType(bytes);
			if (!mimeType) throw new TypeError("image() block data is not a supported PNG, JPEG, GIF, WebP, or BMP image");
			return { bytes, mimeType };
		}
	}

	throw new TypeError(IMAGE_HINT);
}

function replError(error, code, filename) {
	let actual = error;
	while (actual instanceof repl.Recoverable && actual.err) actual = actual.err;
	if (
		actual?.name !== "SyntaxError" ||
		(actual.message?.trim() && !/Unexpected token ['"]?(?:\n|\))['"]?\s*$/.test(actual.message))
	) {
		return actual;
	}
	for (const source of [code, `(async () => {${code}\n})`]) {
		try {
			new Script(source, { filename });
		} catch (diagnosed) {
			if (diagnosed?.name === "SyntaxError" && !/await is only valid/.test(diagnosed.message ?? "")) {
				return diagnosed;
			}
		}
	}
	return actual;
}

const SUBPROCESS_STREAM_MAX_CHARS = 10_000;

function boundRawStream(rawText) {
	if (rawText.length <= MAX_OUTPUT_CHARS) return rawText;
	let end = MAX_OUTPUT_CHARS;
	const prev = rawText.charCodeAt(end - 1);
	const next = rawText.charCodeAt(end);
	if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end -= 1;
	return `${rawText.slice(0, end)}\n[... ${rawText.length - end} characters omitted from raw spill (exceeded ${MAX_OUTPUT_CHARS} char limit) ...]`;
}

function formatSubprocessStream(name, value, maxLineChars = DEFAULT_MAX_LINE_CHARS) {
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

function formatSubprocessError(error, maxLineChars = DEFAULT_MAX_LINE_CHARS) {
	if (!types.isNativeError(error) || !Object.hasOwn(error, "stdout") || !Object.hasOwn(error, "stderr")) return;
	// Read stream descriptors rather than invoking getters on a thrown error.
	const { stdout, stderr, output, message, stack, ...metadata } = Object.getOwnPropertyDescriptors(error);
	if (![stdout.value, stderr.value].every((value) => typeof value === "string" || Buffer.isBuffer(value))) return;
	if (output) {
		// execSync/execFileSync expose [null, stdout, stderr]. Keep any nonstandard output intact.
		const streams = output.value;
		if (!metadata.status || !metadata.pid || !Array.isArray(streams) || streams.length !== 3) return;
		const [input, out, err] = [0, 1, 2].map((i) => Object.getOwnPropertyDescriptor(streams, i)?.value);
		if (input !== null || out !== stdout.value || err !== stderr.value) return;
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
	const stdoutPart = formatSubprocessStream("stdout", stdout.value, maxLineChars);
	const stderrPart = formatSubprocessStream("stderr", stderr.value, maxLineChars);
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

function formatReplErrorDetails(error, maxLineChars = DEFAULT_MAX_LINE_CHARS) {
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
		if (typeof error?.stack === "string") return { text: error.stack };
	} catch {
		/* Error stack getters can be user code. */
	}
	try {
		return { text: String(error) };
	} catch {
		return { text: "Node REPL error could not be rendered" };
	}
}

function formatReplError(error, maxLineChars = DEFAULT_MAX_LINE_CHARS) {
	return formatReplErrorDetails(error, maxLineChars).text;
}

function sendIpc(message) {
	if (!process.connected || typeof process.send !== "function") return false;
	try {
		process.send(message);
		return true;
	} catch {
		/* Ignore broken IPC during teardown. */
		return false;
	}
}

function sendIpcWithJsonFallback(message, jsonFallbackMessage) {
	if (!process.connected || typeof process.send !== "function") return;
	try {
		process.send(message);
	} catch (error) {
		if (!process.connected || error?.code === "ERR_IPC_CHANNEL_CLOSED" || error?.code === "EPIPE") return;
		try {
			process.send(jsonFallbackMessage());
		} catch {
			/* Ignore broken IPC during teardown. */
		}
	}
}

const jsonClone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

const scope = new AsyncLocalStorage();
let activeSpan;
const onRuntimeError = (err) => {
	const span = scope.getStore() ?? activeSpan;
	if (span && !span.settled) span.finish(err);
};
const input = new PassThrough();
const output = new PassThrough();
output.resume();

const replServer = repl.start({
	input,
	output,
	terminal: false,
	prompt: "",
	useGlobal: false,
	ignoreUndefined: true,
	breakEvalOnSigint: true,
	// Node 25.9+ (including Node 26+) removed the REPL domain and added public
	// options.handleError; always return "ignore" so late errors never run the
	// default writer (which can crash the child on throwing inspect.custom).
	handleError(err) {
		onRuntimeError(err);
		return "ignore";
	},
});

// Keep the child alive on SIGINT so breakEvalOnSigint interrupts synchronous JS loops
// without killing the REPL process:
// 1. During eval, node:repl calls startSigintWatchdog() before vm.Script.runInContext(),
//    and vm's sigintHandlersWrap calls process.removeAllListeners("SIGINT"). Keeping
//    keepAliveSigint attached prevents uv_signal_stop() from clobbering the watchdog
//    handler while synchronous JS is running.
// 2. When synchronous eval ends, node:repl's stopSigintWatchdog() resets the OS SIGINT
//    handler to SIG_DFL while libuv still considers its watcher active (listenerCount > 0).
//    rearmSigint() drops the count to 0 and re-adds listeners (0 -> 1) so libuv re-arms
//    uv_signal before any async continuation, spawnSync, or idle SIGINT arrives.
const keepAliveSigint = () => {};
const originalRemoveAllListeners = process.removeAllListeners.bind(process);
const originalOn = process.on.bind(process);
const originalOnce = process.once.bind(process);
const originalAddListener = process.addListener.bind(process);
process.removeAllListeners = function guardedRemoveAllListeners(eventName) {
	if (eventName === "SIGINT") {
		const userListeners = process.listeners("SIGINT").filter((fn) => fn !== keepAliveSigint);
		for (const fn of userListeners) process.removeListener("SIGINT", fn);
		return process;
	}
	return originalRemoveAllListeners(eventName);
};
process.on = function guardedOn(eventName, listener) {
	if (eventName === "SIGINT" && listener === keepAliveSigint && process.listeners("SIGINT").includes(keepAliveSigint)) {
		return process;
	}
	return originalOn(eventName, listener);
};
process.addListener = function guardedAddListener(eventName, listener) {
	if (eventName === "SIGINT" && listener === keepAliveSigint && process.listeners("SIGINT").includes(keepAliveSigint)) {
		return process;
	}
	return originalAddListener(eventName, listener);
};
function rearmSigint() {
	const existing = process.rawListeners("SIGINT");
	originalRemoveAllListeners("SIGINT");
	let hasKeepAlive = false;
	for (const listener of existing) {
		if (listener === keepAliveSigint) {
			if (hasKeepAlive) continue;
			hasKeepAlive = true;
			originalOn("SIGINT", keepAliveSigint);
		} else if (typeof listener.listener === "function") {
			originalOnce("SIGINT", listener.listener);
		} else {
			originalOn("SIGINT", listener);
		}
	}
	if (!hasKeepAlive) originalOn("SIGINT", keepAliveSigint);
}
originalOn("SIGINT", keepAliveSigint);

// Replace node:repl's non-writable WebCrypto accessor with a plain writable property
// so `var crypto = require('node:crypto')` works without throwing ERR_INVALID_THIS.
Object.defineProperty(replServer.context, "crypto", {
	value: globalThis.crypto,
	writable: true,
	configurable: true,
});

const envRequire = envPkg ? createRequire(envPkg) : undefined;
const envImportParent = envPkg ? pathToFileURL(envPkg).href : undefined;
let cachedCwdForRequire = "";
let cachedCwdRequire;
const currentCwdRequire = () => {
	const cwd = process.cwd();
	if (cwd !== cachedCwdForRequire || !cachedCwdRequire) {
		cachedCwdForRequire = cwd;
		cachedCwdRequire = createRequire(resolve(cwd, "pi-repl-cell.mjs"));
	}
	return cachedCwdRequire;
};
const baseRequire = envRequire ?? currentCwdRequire();

const replRequire = Object.assign(
	(specifier) => {
		if (envRequire && isBareSpecifier(specifier)) {
			try {
				return envRequire(specifier);
			} catch (error) {
				if (error?.code !== "MODULE_NOT_FOUND") throw error;
			}
		}
		return currentCwdRequire()(specifier);
	},
	{
		resolve: Object.assign(
			(specifier, opts) => {
				if (envRequire && isBareSpecifier(specifier)) {
					try {
						return envRequire.resolve(specifier, opts);
					} catch (error) {
						if (error?.code !== "MODULE_NOT_FOUND") throw error;
					}
				}
				return currentCwdRequire().resolve(specifier, opts);
			},
			{
				paths: (specifier) => [
					...(envRequire ? (envRequire.resolve.paths(specifier) ?? []) : []),
					...(currentCwdRequire().resolve.paths(specifier) ?? []),
				],
			},
		),
		cache: baseRequire.cache,
		extensions: baseRequire.extensions,
		main: baseRequire.main,
	},
);

replServer.context.require = replRequire;
if (Array.isArray(replServer.context.module?.paths)) {
	const merged = [
		...(envDir ? [resolve(envDir, "node_modules")] : []),
		...(currentCwdRequire().resolve.paths("x") ?? []),
		...replServer.context.module.paths,
	];
	replServer.context.module.paths.splice(0, replServer.context.module.paths.length, ...new Set(merged));
}

const initialReplReferrer = pathToFileURL(resolve(process.cwd(), "repl")).href;
let cachedCwdForImport = "";
let cachedCellImportParent = "";
let cachedReplDefaultReferrer = "";

function getCwdImportReferrers() {
	const cwd = process.cwd();
	if (cwd !== cachedCwdForImport) {
		cachedCwdForImport = cwd;
		cachedCellImportParent = pathToFileURL(resolve(cwd, "pi-repl-cell.mjs")).href;
		cachedReplDefaultReferrer = pathToFileURL(resolve(cwd, "repl")).href;
	}
	return { cellImportParent: cachedCellImportParent, replDefaultReferrer: cachedReplDefaultReferrer };
}

registerHooks({
	resolve(specifier, context, nextResolve) {
		const parentURL = context.parentURL;
		if (
			!parentURL ||
			(parentURL !== initialReplReferrer &&
				!parentURL.endsWith("/repl") &&
				!parentURL.endsWith("/pi-repl-cell.mjs") &&
				!CELL_REFERRER_RE.test(parentURL))
		) {
			return nextResolve(specifier, context);
		}
		if (!scope.getStore()) return nextResolve(specifier, context);
		const { cellImportParent, replDefaultReferrer } = getCwdImportReferrers();
		if (
			parentURL === initialReplReferrer ||
			parentURL === replDefaultReferrer ||
			parentURL === cellImportParent ||
			CELL_REFERRER_RE.test(parentURL)
		) {
			if (envImportParent && isBareSpecifier(specifier)) {
				try {
					return nextResolve(specifier, { ...context, parentURL: envImportParent });
				} catch (error) {
					if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
				}
			}
			return nextResolve(specifier, { ...context, parentURL: cellImportParent });
		}
		return nextResolve(specifier, context);
	},
});

const evalFn = replServer.eval.bind(replServer);
let nextHostCallId = 1;
let cachedCatalog = {
	toolIdentifiers: [],
	toolNameSet: new Set(),
	allTools: EMPTY_FROZEN_TOOLS,
};

function flushPendingText(span) {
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

function scheduleTextFlush(span) {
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

function recordOutputQuota(span, charCount) {
	span.outputChars += charCount;
	span.outputItems += 1;
	if (span.outputChars > MAX_OUTPUT_CHARS || span.outputItems > MAX_OUTPUT_ITEMS) {
		throw new RangeError(
			`REPL output exceeded the limit of ${MAX_OUTPUT_CHARS} characters or ${MAX_OUTPUT_ITEMS} output calls. Print a summary instead, or write large data to a file.`,
		);
	}
}

function pushLine(span, text) {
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

function pushStream(span, text) {
	if (!span || span.settled || text.length === 0) return;
	recordOutputQuota(span, text.length);
	span.pendingTextParts.push(text);
	span.pendingTextChars += text.length;
	span.hasText = true;
	span.endsWithNewline = text.charCodeAt(text.length - 1) === 10;
	scheduleTextFlush(span);
}

function pushOutput(span, item, charCount) {
	if (!span || span.settled) return;
	recordOutputQuota(span, charCount);
	flushPendingText(span);
	sendIpc({ type: "output", cellId: span.cellId, item });
}

function pushConsole(...args) {
	const span = scope.getStore();
	if (!span || span.settled) return;
	const rendered =
		args.length === 1 && typeof args[0] === "string"
			? args[0]
			: args.length === 0
				? ""
				: formatWithOptions({ colors: false }, ...args);
	pushLine(span, rendered);
}

// Intercept stdout/stderr during active cells so `process.stdout.write` and imported modules'
// console logs arrive over IPC in exact call order.
function interceptStream(stream) {
	const originalWrite = stream.write.bind(stream);
	stream.write = function patchedWrite(chunk, encoding, callback) {
		const cb = typeof encoding === "function" ? encoding : callback;
		const enc = typeof encoding === "string" ? encoding : "utf8";
		const span = scope.getStore() ?? activeSpan;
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
				if (typeof cb === "function") cb(err);
				throw err;
			}
		}
		return originalWrite(chunk, encoding, callback);
	};
}

interceptStream(process.stdout);
interceptStream(process.stderr);

replServer.context.console = {
	log: (...args) => pushConsole(...args),
	info: (...args) => pushConsole(...args),
	warn: (...args) => pushConsole(...args),
	error: (...args) => pushConsole(...args),
	debug: (...args) => pushConsole(...args),
	dir: (obj, opts) => pushConsole(inspect(obj, { ...INSPECT_OPTIONS, ...(opts ?? {}), colors: false })),
	table: (data) => pushConsole(inspect(data, INSPECT_OPTIONS)),
	assert: (condition, ...args) => {
		if (!condition) pushConsole("Assertion failed:", ...args);
	},
};

replServer.context.image = (value) => {
	const span = scope.getStore();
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

function requireActiveBridge(callerName) {
	const span = scope.getStore();
	if (!span) throw new Error(`${callerName} cannot run outside an active REPL cell.`);
	if (span.settled) throw new Error("Node REPL cell has already finished; tool calls cannot run outside an active cell");
	if (!span.hasBridge) throw new Error(`${callerName} requires an active Pi session context.`);
	return span;
}

function invokeHost(span, payload) {
	flushPendingText(span);
	// Pi model arguments are JSON. Reject cycles and BigInt before registering a pending call.
	if (payload.kind === "model") payload.args = jsonClone(payload.args);
	const callId = nextHostCallId++;
	return new Promise((resolveCall, rejectCall) => {
		span.pendingHostCalls.set(callId, { resolve: resolveCall, reject: rejectCall });
		const message = { type: "host_call", cellId: span.cellId, callId, ...payload };
		sendIpcWithJsonFallback(message, () => ({
			...message,
			...(payload.args !== undefined ? { args: jsonClone(payload.args) } : {}),
		}));
	});
}

defineToolGlobals(replServer.context, {
	getSpan: () => scope.getStore(),
	requireActiveBridge,
	invokeHost,
});

// Node <=25.8 routes REPL runtime errors through _domain; Node 25.9+ uses options.handleError above.
replServer._domain?.removeAllListeners?.("error");
replServer._domain?.on("error", onRuntimeError);
process.on("uncaughtException", onRuntimeError);
process.on("unhandledRejection", onRuntimeError);
process.on("disconnect", () => process.exit(0));

function handleExecute({ cellId, code, hasBridge, catalog, pendingNamespaces, maxLineChars }) {
	if (catalog) {
		const toolIdentifiers = catalog.toolIdentifiers ?? [];
		const rawToolNames = catalog.rawToolNames ?? [];
		const frozenTools = Object.freeze(
			(catalog.allTools ?? []).map((t) => Object.freeze({ name: t.name, description: t.description })),
		);
		cachedCatalog = {
			toolIdentifiers,
			toolSegments: toolIdentifiers.map(segmentsOf),
			toolNameSet: new Set([...toolIdentifiers, ...rawToolNames]),
			allTools: frozenTools,
		};
	}
	const activeCatalog = hasBridge
		? cachedCatalog
		: { toolIdentifiers: [], toolSegments: [], toolNameSet: new Set(), allTools: EMPTY_FROZEN_TOOLS };
	const activePending = hasBridge
		? (Array.isArray(pendingNamespaces) ? pendingNamespaces : []).map((name) => ({ name, segments: segmentsOf(name) }))
		: [];
	const span = {
		cellId,
		hasBridge: Boolean(hasBridge),
		maxLineChars: typeof maxLineChars === "number" ? maxLineChars : DEFAULT_MAX_LINE_CHARS,
		toolIdentifiers: activeCatalog.toolIdentifiers,
		toolSegments: activeCatalog.toolSegments ?? activeCatalog.toolIdentifiers.map(segmentsOf),
		toolNameSet: activeCatalog.toolNameSet,
		allTools: activeCatalog.allTools,
		pendingNamespaces: activePending,
		namespaceCache: new Map(),
		callers: new Map(),
		pendingHostCalls: new Map(),
		pendingTextParts: [],
		pendingTextChars: 0,
		flushHandle: undefined,
		hasText: false,
		endsWithNewline: false,
		outputChars: 0,
		outputItems: 0,
		imageCount: 0,
		totalImageBytes: 0,
		settled: false,
		finish(error) {
			if (span.settled) return;
			span.settled = true;
			if (activeSpan === span) activeSpan = undefined;
			rearmSigint();
			flushPendingText(span);
			for (const pending of span.pendingHostCalls.values()) {
				pending.reject(new Error("Node REPL cell finished before tool call completed"));
			}
			span.pendingHostCalls.clear();
			try {
				const formattedError = error ? formatReplErrorDetails(error, span.maxLineChars) : undefined;
				sendIpc({
					type: "done",
					cellId,
					rssBytes: process.memoryUsage.rss(),
					ok: !error,
					...(formattedError
						? {
								error: formattedError.text,
								...(formattedError.rawText !== undefined ? { rawError: formattedError.rawText } : {}),
								...(formattedError.cappedLines ? { errorCappedLines: formattedError.cappedLines } : {}),
								...(formattedError.truncated ? { errorTruncated: true } : {}),
							}
						: {}),
				});
			} catch (renderFailure) {
				sendIpc({
					type: "done",
					cellId,
					ok: false,
					error: `Node REPL result rendering failed: ${formatReplError(renderFailure)}`,
				});
			}
		},
	};

	activeSpan = span;
	const cellFilename = resolve(process.cwd(), `pi-repl-cell-${cellId}.mjs`);
	scope.run(span, () => {
		try {
			evalFn(`${code}\n`, replServer.context, cellFilename, (err, value) => {
				if (value && typeof value.then === "function") Promise.resolve(value).catch(() => {});
				span.finish(err ? replError(err, code, cellFilename) : undefined);
			});
		} catch (err) {
			span.finish(replError(err, code, cellFilename));
		} finally {
			rearmSigint();
		}
	});
}

function handleHostReply({ cellId, callId, ok, value, error }) {
	const span = activeSpan;
	if (!span || span.cellId !== cellId) return;
	const pending = span.pendingHostCalls.get(callId);
	if (!pending) return;
	span.pendingHostCalls.delete(callId);
	if (ok) {
		pending.resolve(value);
		return;
	}
	if (error instanceof Error) {
		pending.reject(error);
		return;
	}
	const err = new Error(error?.message ?? "Host tool call failed");
	if (error?.name) err.name = error.name;
	if (error?.stack) err.stack = error.stack;
	if (error?.code !== undefined) err.code = error.code;
	pending.reject(err);
}

function handleCancel({ cellId, error }) {
	const span = activeSpan;
	if (!span || span.cellId !== cellId || span.settled) return;
	const cancelErr = Object.assign(
		new Error(typeof error === "string" && error ? error : "Node REPL cell interrupted"),
		{ name: "TimeoutError" },
	);
	span.finish(cancelErr);
}

process.on("message", (message) => {
	if (!message || typeof message !== "object") return;
	if (message.type === "execute") handleExecute(message);
	else if (message.type === "cancel") handleCancel(message);
	else if (message.type === "host_reply") handleHostReply(message);
	else if (message.type === "shutdown") {
		replServer.close();
		input.end();
		output.end();
		process.exit(0);
	}
});
