import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { join, resolve } from "node:path";
import repl, { type REPLServer } from "node:repl";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { DEFAULT_MAX_LINE_CHARS } from "./shared/output-format.ts";
import {
	createOutputCaptureFields,
	flushPendingText,
	formatReplError,
	formatReplErrorDetails,
	installOutputCapture,
	isBareSpecifier,
	jsonClone,
	type OutputCaptureSpan,
	replError,
	sendIpc,
	sendIpcWithJsonFallback,
} from "./shared/repl-child-helpers.ts";
import {
	type AllToolSummary,
	defineToolGlobals,
	EMPTY_FROZEN_TOOLS,
	type HostCallPayload,
	type PendingNamespaceEntry,
	segmentsOf,
	type ToolProxySpan,
} from "./tools-proxy.ts";

const NODE_FALLBACK_ERROR = "Node REPL error could not be rendered";
const CELL_REFERRER_RE = /\/pi-repl-cell-\d+\.mjs$/;

interface CachedCatalog {
	toolIdentifiers: string[];
	toolSegments: string[][];
	toolNameSet: Set<string>;
	allTools: readonly AllToolSummary[];
}

interface PendingHostCall {
	resolve: (value: unknown) => void;
	reject: (error: unknown) => void;
}

interface NodeCellSpan extends OutputCaptureSpan, ToolProxySpan {
	hasBridge: boolean;
	maxLineChars: number;
	pendingHostCalls: Map<number, PendingHostCall>;
	finish: (error?: unknown) => void;
}

interface ExecuteMessage {
	type: "execute";
	cellId: number;
	code: string;
	hasBridge?: boolean;
	catalog?: {
		toolIdentifiers?: string[];
		rawToolNames?: string[];
		allTools?: Array<{ name: string; description: string }>;
	};
	pendingNamespaces?: string[];
	maxLineChars?: number;
}

interface HostReplyMessage {
	type: "host_reply";
	cellId: number;
	callId: number;
	ok: boolean;
	value?: unknown;
	error?: unknown;
}

interface CancelMessage {
	type: "cancel";
	cellId: number;
	error?: string;
}

type ParentMessage = ExecuteMessage | HostReplyMessage | CancelMessage | { type: "shutdown" };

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

const scope = new AsyncLocalStorage<NodeCellSpan>();
let activeSpan: NodeCellSpan | undefined;
const onRuntimeError = (err: unknown): void => {
	const span = scope.getStore() ?? activeSpan;
	if (span && !span.settled) span.finish(err);
};
const input = new PassThrough();
const output = new PassThrough();
output.resume();

type ReplServerWithDomain = REPLServer & {
	_domain?: {
		removeAllListeners?: (event: string) => void;
		on: (event: string, listener: (err: unknown) => void) => void;
	};
};

const replOptions = {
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
	handleError(err: unknown) {
		onRuntimeError(err);
		return "ignore" as const;
	},
};
const replServer = repl.start(replOptions) as ReplServerWithDomain;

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
const keepAliveSigint = (): void => {};
const originalRemoveAllListeners = process.removeAllListeners.bind(process);
const originalOn = process.on.bind(process);
const originalOnce = process.once.bind(process);
const originalAddListener = process.addListener.bind(process);
process.removeAllListeners = function guardedRemoveAllListeners(eventName?: string | symbol) {
	if (eventName === "SIGINT") {
		const userListeners = process.listeners("SIGINT").filter((fn) => fn !== keepAliveSigint);
		for (const fn of userListeners) process.removeListener("SIGINT", fn);
		return process;
	}
	return originalRemoveAllListeners(eventName);
} as typeof process.removeAllListeners;
process.on = function guardedOn(eventName: string | symbol, listener: (...args: unknown[]) => void) {
	if (eventName === "SIGINT" && listener === keepAliveSigint && process.listeners("SIGINT").includes(keepAliveSigint)) {
		return process;
	}
	return originalOn(eventName, listener);
} as typeof process.on;
process.addListener = function guardedAddListener(eventName: string | symbol, listener: (...args: unknown[]) => void) {
	if (eventName === "SIGINT" && listener === keepAliveSigint && process.listeners("SIGINT").includes(keepAliveSigint)) {
		return process;
	}
	return originalAddListener(eventName, listener);
} as typeof process.addListener;
function rearmSigint(): void {
	const existing = process.rawListeners("SIGINT") as Array<
		((...args: unknown[]) => void) & { listener?: (...args: unknown[]) => void }
	>;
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
let cachedCwdRequire: NodeRequire | undefined;
const currentCwdRequire = (): NodeRequire => {
	const cwd = process.cwd();
	if (cwd !== cachedCwdForRequire || !cachedCwdRequire) {
		cachedCwdForRequire = cwd;
		cachedCwdRequire = createRequire(resolve(cwd, "pi-repl-cell.mjs"));
	}
	return cachedCwdRequire;
};
const baseRequire = envRequire ?? currentCwdRequire();

function hasErrorCode(error: unknown, code: string): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

const replRequire = Object.assign(
	(specifier: string): unknown => {
		if (envRequire && isBareSpecifier(specifier)) {
			try {
				return envRequire(specifier);
			} catch (error) {
				if (!hasErrorCode(error, "MODULE_NOT_FOUND")) throw error;
			}
		}
		return currentCwdRequire()(specifier);
	},
	{
		resolve: Object.assign(
			(specifier: string, opts?: { paths?: string[] }): string => {
				if (envRequire && isBareSpecifier(specifier)) {
					try {
						return envRequire.resolve(specifier, opts);
					} catch (error) {
						if (!hasErrorCode(error, "MODULE_NOT_FOUND")) throw error;
					}
				}
				return currentCwdRequire().resolve(specifier, opts);
			},
			{
				paths: (specifier: string): string[] => [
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

function getCwdImportReferrers(): { cellImportParent: string; replDefaultReferrer: string } {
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
					if (!hasErrorCode(error, "ERR_MODULE_NOT_FOUND")) throw error;
				}
			}
			return nextResolve(specifier, { ...context, parentURL: cellImportParent });
		}
		return nextResolve(specifier, context);
	},
});

const evalFn = replServer.eval.bind(replServer);
let nextHostCallId = 1;
let cachedCatalog: CachedCatalog = {
	toolIdentifiers: [],
	toolSegments: [],
	toolNameSet: new Set(),
	allTools: EMPTY_FROZEN_TOOLS,
};

installOutputCapture(replServer.context, {
	getSpan: () => scope.getStore(),
	getStreamSpan: () => scope.getStore() ?? activeSpan,
});

function requireActiveBridge(callerName: string): NodeCellSpan {
	const span = scope.getStore();
	if (!span) throw new Error(`${callerName} cannot run outside an active REPL cell.`);
	if (span.settled) throw new Error("Node REPL cell has already finished; tool calls cannot run outside an active cell");
	if (!span.hasBridge) throw new Error(`${callerName} requires an active Pi session context.`);
	return span;
}

function invokeHost(span: NodeCellSpan, payload: HostCallPayload): Promise<unknown> {
	flushPendingText(span);
	// Pi model arguments are JSON. Reject cycles and BigInt before registering a pending call.
	const normalizedPayload: HostCallPayload =
		payload.kind === "model" ? { ...payload, args: jsonClone(payload.args) as unknown[] } : payload;
	const callId = nextHostCallId++;
	return new Promise((resolveCall, rejectCall) => {
		span.pendingHostCalls.set(callId, { resolve: resolveCall, reject: rejectCall });
		const message = { type: "host_call", cellId: span.cellId, callId, ...normalizedPayload };
		sendIpcWithJsonFallback(message, () => ({
			...message,
			...(normalizedPayload.args !== undefined ? { args: jsonClone(normalizedPayload.args) } : {}),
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

function handleExecute({ cellId, code, hasBridge, catalog, pendingNamespaces, maxLineChars }: ExecuteMessage): void {
	if (catalog) {
		const toolIdentifiers = catalog.toolIdentifiers ?? [];
		const rawToolNames = catalog.rawToolNames ?? [];
		const frozenTools: readonly AllToolSummary[] = Object.freeze(
			(catalog.allTools ?? []).map((t) => Object.freeze({ name: t.name, description: t.description })),
		);
		cachedCatalog = {
			toolIdentifiers,
			toolSegments: toolIdentifiers.map(segmentsOf),
			toolNameSet: new Set([...toolIdentifiers, ...rawToolNames]),
			allTools: frozenTools,
		};
	}
	const activeCatalog: CachedCatalog = hasBridge
		? cachedCatalog
		: { toolIdentifiers: [], toolSegments: [], toolNameSet: new Set(), allTools: EMPTY_FROZEN_TOOLS };
	const activePending: PendingNamespaceEntry[] = hasBridge
		? (Array.isArray(pendingNamespaces) ? pendingNamespaces : []).map((name) => ({ name, segments: segmentsOf(name) }))
		: [];
	const span: NodeCellSpan = {
		cellId,
		hasBridge: Boolean(hasBridge),
		maxLineChars: typeof maxLineChars === "number" ? maxLineChars : DEFAULT_MAX_LINE_CHARS,
		toolIdentifiers: activeCatalog.toolIdentifiers,
		toolSegments: activeCatalog.toolSegments,
		toolNameSet: activeCatalog.toolNameSet,
		allTools: activeCatalog.allTools,
		pendingNamespaces: activePending,
		namespaceCache: new Map(),
		callers: new Map(),
		pendingHostCalls: new Map(),
		...createOutputCaptureFields(false),
		settled: false,
		finish(error?: unknown) {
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
				const formattedError = error ? formatReplErrorDetails(error, span.maxLineChars, NODE_FALLBACK_ERROR) : undefined;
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
					error: `Node REPL result rendering failed: ${formatReplError(renderFailure, DEFAULT_MAX_LINE_CHARS, NODE_FALLBACK_ERROR)}`,
				});
			}
		},
	};

	activeSpan = span;
	const cellFilename = resolve(process.cwd(), `pi-repl-cell-${cellId}.mjs`);
	scope.run(span, () => {
		try {
			evalFn(`${code}\n`, replServer.context, cellFilename, (err, value) => {
				if (value && typeof (value as { then?: unknown }).then === "function") Promise.resolve(value).catch(() => {});
				span.finish(err ? replError(err, code, cellFilename) : undefined);
			});
		} catch (err) {
			span.finish(replError(err, code, cellFilename));
		} finally {
			rearmSigint();
		}
	});
}

function handleHostReply({ cellId, callId, ok, value, error }: HostReplyMessage): void {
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
	const errObj = error as { name?: string; message?: string; stack?: string; code?: unknown } | null | undefined;
	const err = new Error(errObj?.message ?? "Host tool call failed") as Error & { code?: unknown };
	if (errObj?.name) err.name = errObj.name;
	if (errObj?.stack) err.stack = errObj.stack;
	if (errObj?.code !== undefined) err.code = errObj.code;
	pending.reject(err);
}

function handleCancel({ cellId, error }: CancelMessage): void {
	const span = activeSpan;
	if (!span || span.cellId !== cellId || span.settled) return;
	const cancelErr = Object.assign(
		new Error(typeof error === "string" && error ? error : "Node REPL cell interrupted"),
		{ name: "TimeoutError" },
	);
	span.finish(cancelErr);
}

process.on("message", (raw: unknown) => {
	if (!raw || typeof raw !== "object" || !("type" in raw)) return;
	const message = raw as ParentMessage;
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
