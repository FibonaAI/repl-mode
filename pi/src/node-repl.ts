import { type ChildProcess, spawn } from "node:child_process";
import {
	createMemoryWarningTracker,
	memoryLimitReason,
	resolveMaxMemoryMiB,
	resolveMemoryWarningRatio,
	watchReplMemory,
	type MemoryWarningInfo,
} from "./shared/repl-memory.ts";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ImageContent, TextContent, Usage } from "@earendil-works/pi-ai";
import type { DiscoveryGlobal, ReplNestedCallRecord, ReplToolBridge } from "./bridge.ts";
import {
	type CapturedImage,
	type FinalizeImageOptions,
	finalizeCapturedImages,
} from "./images.ts";
import {
	DEFAULT_MAX_LINE_CHARS,
	DEFAULT_MAX_VIEW_CHARS,
	formatCellTextView,
	formatTimeoutSeconds,
	resolveMaxLineChars as resolveSharedMaxLineChars,
	resolveMaxViewChars as resolveSharedMaxViewChars,
} from "./shared/output-format.ts";
import { buildReplResetNote } from "./prompt.ts";
import { createChildExitCleanup, killProcessTreeSync } from "./shared/repl-process.ts";

export { DEFAULT_MAX_LINE_CHARS, DEFAULT_MAX_VIEW_CHARS };
export const DEFAULT_CELL_TIMEOUT_SECONDS = 300;
const MAX_TIMER_MS = 2_147_483_647;
const MAX_STDERR_TAIL_BYTES = 4096;
const INTERRUPT_IPC_GRACE_MS = 150;
const INTERRUPT_SIGINT_GRACE_MS = 1000;
const CHILD_SCRIPT_PATH = fileURLToPath(new URL("./node-repl-child.ts", import.meta.url));
const NODE_MODULES_SEGMENT_RE = /(?:^|[\\/])node_modules(?:[\\/]|$)/;

/**
 * Node.js blocks built-in TypeScript stripping for files located under `node_modules/`
 * (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`). When `pi-repl-mode` is installed via npm,
 * preload a scoped `registerHooks` loader limited strictly to the package's own `src/` directory.
 */
function buildNodeModulesTsLoaderImportUrl(scriptPath: string): string | undefined {
	if (!scriptPath.endsWith(".ts")) return undefined;
	let realPath = scriptPath;
	try {
		realPath = realpathSync(scriptPath);
	} catch {
		/* Caller checks script existence; fall back to lexical path. */
	}
	if (!NODE_MODULES_SEGMENT_RE.test(scriptPath) && !NODE_MODULES_SEGMENT_RE.test(realPath)) {
		return undefined;
	}
	const isWin = process.platform === "win32";
	const normalizeUrlPrefix = (dirPath: string): string => {
		const url = pathToFileURL(dirPath.endsWith(sep) ? dirPath : `${dirPath}${sep}`).href;
		return isWin ? url.toLowerCase() : url;
	};
	const roots = [...new Set([normalizeUrlPrefix(dirname(scriptPath)), normalizeUrlPrefix(dirname(realPath))])];
	const loaderSource = [
		'import { readFileSync } from "node:fs";',
		'import { registerHooks, stripTypeScriptTypes } from "node:module";',
		'import { fileURLToPath } from "node:url";',
		`const roots = ${JSON.stringify(roots)};`,
		`const isWin = ${JSON.stringify(isWin)};`,
		"const origEmitWarning = process.emitWarning;",
		"registerHooks({",
		"  load(url, context, nextLoad) {",
		"    const cmp = isWin ? url.toLowerCase() : url;",
		'    if (cmp.endsWith(".ts") && roots.some((r) => cmp.startsWith(r))) {',
		'      const source = readFileSync(fileURLToPath(url), "utf8");',
		"      process.emitWarning = function (warning, ...rest) {",
		'        if (typeof warning === "string" && warning.includes("stripTypeScriptTypes")) return;',
		"        return origEmitWarning.call(this, warning, ...rest);",
		"      };",
		"      try {",
		'        return { format: "module", shortCircuit: true, source: stripTypeScriptTypes(source, { mode: "strip", sourceUrl: url }) };',
		"      } finally {",
		"        process.emitWarning = origEmitWarning;",
		"      }",
		"    }",
		"    return nextLoad(url, context);",
		"  },",
		"});",
	].join("\n");
	return `data:text/javascript;base64,${Buffer.from(loaderSource, "utf8").toString("base64")}`;
}

function missingChildScriptMessage(scriptPath: string): string {
	return `Cannot start the Node.js REPL because the extension's REPL script is no longer present at ${scriptPath} (the package was likely upgraded, moved, or uninstalled while this Pi session was running). Do not retry \`codemode\`; reload extensions with \`/reload\` or restart Pi to restore it.`;
}

type CapturedOutputItem =
	| { type: "line"; text: string }
	| { type: "stream"; text: string }
	| { type: "image"; captured: CapturedImage };

export interface NodeReplToolDetails {
	id: string;
	calls: ReplNestedCallRecord[];
	fullOutputPath?: string;
	error?: string;
	aborted: boolean;
	timedOut: boolean;
	truncated: boolean;
	busy?: boolean;
	replReset?: boolean;
	replResetReason?: string;
	memoryWarning?: MemoryWarningInfo;
	imageCount?: number;
	savedImages?: string[];
}

export interface NodeReplExecuteResult {
	content: Array<TextContent | ImageContent>;
	details: NodeReplToolDetails;
	usage?: Usage;
	isError?: boolean;
}

export interface NodeReplRuntimeOptions {
	cwd?: string;
	outputDir?: string;
	/** Optional persistent directory for `$REPL_ENV` package installs; omit to disable `$REPL_ENV`. */
	envDir?: string | null;
	defaultTimeout?: number | null;
	maxMemoryMiB?: number;
	memoryWarningRatio?: number | null;
	maxViewChars?: number;
	/** Maximum characters per individual line in the inline view before capping (default 4000; 0 disables). */
	maxLineChars?: number;
	/** Called when the REPL child process exits unexpectedly while idle between cells. */
	onUnexpectedExit?: (reason: string) => void;
	/** Called best-effort when a cell writes a spill file or saved image to `outputDir`. */
	onOutputWritten?: () => void;
	/** Optional override for the child REPL entrypoint script path (defaults to the bundled `node-repl-child.ts`). */
	childScriptPath?: string;
}

export interface NodeReplExecuteOptions {
	id?: string;
	signal?: AbortSignal;
	timeoutMs?: number | null;
	maxViewChars?: number;
	maxLineChars?: number;
	memoryWarningRatio?: number | null;
	toolBridge?: ReplToolBridge;
	calls?: ReplNestedCallRecord[];
	imageOptions?: Omit<FinalizeImageOptions, "outputDir">;
}

interface ActiveInterrupt {
	preservedError: string;
	fallbackError: string;
	exitResetReason: string;
}

interface ActiveCell {
	cellId: number;
	child: ChildProcess;
	outputs: CapturedOutputItem[];
	toolBridge?: ReplToolBridge;
	memoryWarningRatio: number | null;
	settled: boolean;
	aborted: boolean;
	timedOut: boolean;
	interrupt?: ActiveInterrupt;
	finish: (params: {
		ok: boolean;
		error?: string;
		rawError?: string;
		errorCappedLines?: number;
		errorTruncated?: boolean;
		killChild?: boolean;
		replResetReason?: string;
		memoryWarning?: MemoryWarningInfo;
	}) => void;
}

type ChildMessage =
	| { type: "output"; cellId: number; item: CapturedOutputItem }
	| {
			type: "host_call";
			cellId: number;
			callId: number;
			kind: "tool" | "discover" | "model";
			name?: string;
			global?: DiscoveryGlobal;
			args?: unknown;
	  }
	| {
			type: "done";
			cellId: number;
			rssBytes?: number;
			ok: boolean;
			error?: string;
			rawError?: string;
			errorCappedLines?: number;
			errorTruncated?: boolean;
	  };

const { liveChildPids, registerExitCleanup } = createChildExitCleanup("pi-repl-mode.exit-cleanup");

export function resolveMaxViewChars(value: unknown): number {
	return resolveSharedMaxViewChars(value, "replMode.maxViewChars");
}

export function resolveMaxLineChars(value: unknown): number {
	return resolveSharedMaxLineChars(value, "replMode.maxLineChars");
}

function resolveTimeoutMs(value: number | null | undefined, fallbackSeconds: number | null): number | null {
	if (value === undefined) return fallbackSeconds === null ? null : fallbackSeconds * 1000;
	if (value === null) return null;
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		throw new TypeError("Node REPL timeout must be a finite positive number");
	}
	return Math.min(value, MAX_TIMER_MS);
}

function formatReplError(error: unknown): string {
	try {
		const stack = (error as { stack?: unknown } | null | undefined)?.stack;
		if (typeof stack === "string") return stack;
	} catch {
		/* Ignore throwing stack getters. */
	}
	try {
		return String(error);
	} catch {
		return "Node REPL error could not be rendered";
	}
}

function serializeErrorForIpc(error: unknown): { name?: string; message: string; stack?: string; code?: unknown } {
	if (error instanceof Error) {
		const withCode = error as Error & { code?: unknown };
		return {
			name: error.name,
			message: error.message,
			...(typeof error.stack === "string" ? { stack: error.stack } : {}),
			...(withCode.code !== undefined ? { code: withCode.code } : {}),
		};
	}
	return { message: String(error) };
}

function isIpcChannelClosedError(error: unknown): boolean {
	const code = (error as { code?: unknown } | null | undefined)?.code;
	return code === "ERR_IPC_CHANNEL_CLOSED" || code === "EPIPE";
}

function jsonFallbackValue(value: unknown): unknown {
	return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function joinAdjacentText(items: Array<TextContent | ImageContent>): Array<TextContent | ImageContent> {
	const joined: Array<TextContent | ImageContent> = [];
	let parts: string[] = [];
	let lastPart = "";
	const flush = () => {
		if (parts.length > 0) joined.push({ type: "text", text: parts.join("") });
		parts = [];
		lastPart = "";
	};
	for (const item of items) {
		if (item.type !== "text") {
			flush();
			joined.push(item);
			continue;
		}
		if (lastPart !== "" && !lastPart.endsWith("\n")) {
			parts.push("\n");
			lastPart = "\n";
		}
		parts.push(item.text);
		if (item.text !== "") lastPart = item.text;
	}
	flush();
	return joined;
}

function combineCapturedText(items: readonly CapturedOutputItem[]): string {
	const parts: string[] = [];
	let hasText = false;
	let endsWithNewline = false;
	for (const item of items) {
		if (item.type === "image") continue;
		if (item.type === "stream") {
			if (item.text.length === 0) continue;
			parts.push(item.text);
			hasText = true;
			endsWithNewline = item.text.charCodeAt(item.text.length - 1) === 10;
		} else {
			if (hasText && !endsWithNewline) parts.push("\n");
			parts.push(item.text, "\n");
			hasText = true;
			endsWithNewline = true;
		}
	}
	if (!hasText) return "";
	const text = parts.join("");
	return text.endsWith("\r\n") ? text.slice(0, -2) : text.endsWith("\n") ? text.slice(0, -1) : text;
}

/**
 * Persistent Node.js REPL runtime isolated in a dedicated Node.js child process.
 */
export class NodeReplRuntime {
	readonly cwd: string;
	readonly outputDir: string;
	readonly envDir: string | undefined;
	readonly defaultTimeout: number | null;
	readonly maxViewChars: number;
	readonly maxLineChars: number;
	readonly maxMemoryMiB: number;
	readonly memoryWarningRatio: number | null;
	private _stopMemoryWatch?: () => void;
	closed = false;

	private readonly _ownsOutputDir: boolean;
	private readonly _childScriptPath: string;
	private _onUnexpectedExit?: (reason: string) => void;
	private _onOutputWritten?: () => void;
	private _child: ChildProcess | undefined;
	private _childStderrTail = "";
	private _activeCell: ActiveCell | undefined;
	private _nextCellId = 1;
	private _hasExecuted = false;
	private _syncedCatalogId: number | undefined;

	constructor(options: NodeReplRuntimeOptions = {}) {
		this.maxMemoryMiB = resolveMaxMemoryMiB(options.maxMemoryMiB, "replMode.maxMemoryMiB");
		this.memoryWarningRatio = resolveMemoryWarningRatio(options.memoryWarningRatio, "replMode.memoryWarningRatio");
		this.cwd = resolve(options.cwd ?? process.cwd());
		this._ownsOutputDir = !options.outputDir;
		this.outputDir = options.outputDir ? resolve(options.outputDir) : mkdtempSync(join(tmpdir(), "pi-repl-out-"));
		const configuredEnv = options.envDir?.trim();
		if (configuredEnv) {
			this.envDir = resolve(configuredEnv);
			mkdirSync(this.envDir, { recursive: true });
			const envPkg = join(this.envDir, "package.json");
			if (!existsSync(envPkg)) writeFileSync(envPkg, '{"private":true}\n');
		} else {
			this.envDir = undefined;
		}
		this.defaultTimeout =
			options.defaultTimeout === undefined ? DEFAULT_CELL_TIMEOUT_SECONDS : options.defaultTimeout;
		this.maxViewChars = resolveMaxViewChars(options.maxViewChars);
		this.maxLineChars = resolveMaxLineChars(options.maxLineChars);
		this._childScriptPath = options.childScriptPath ? resolve(options.childScriptPath) : CHILD_SCRIPT_PATH;
		this._onUnexpectedExit = options.onUnexpectedExit;
		this._onOutputWritten = options.onOutputWritten;
		registerExitCleanup();
	}

	get isRunning(): boolean {
		return this._activeCell !== undefined;
	}

	get hasExecuted(): boolean {
		return this._hasExecuted && this._child !== undefined;
	}

	get childPid(): number | undefined {
		return this._child?.pid;
	}

	/** Rebind the unexpected-exit callback (used when a reloaded extension adopts a live runtime). */
	setOnUnexpectedExit(handler?: (reason: string) => void): void {
		this._onUnexpectedExit = handler;
	}

	/** Rebind the output-written callback (used when a reloaded extension adopts a live runtime). */
	setOnOutputWritten(handler?: () => void): void {
		this._onOutputWritten = handler;
	}

	private _hasLiveChild(): boolean {
		return Boolean(this._child && this._child.exitCode === null && this._child.signalCode === null && this._child.connected);
	}

	private _ensureChild(): ChildProcess {
		if (this.closed) throw new Error("Node REPL runtime is closed");
		if (this._hasLiveChild()) return this._child!;
		const loaderImportUrl = buildNodeModulesTsLoaderImportUrl(this._childScriptPath);
		const childArgs = [
			...(loaderImportUrl ? ["--import", loaderImportUrl] : []),
			this._childScriptPath,
			...(this.envDir ? [this.envDir] : []),
		];
		const childEnv: NodeJS.ProcessEnv = { ...process.env };
		if (this.envDir) {
			childEnv.REPL_ENV = this.envDir;
		} else {
			delete childEnv.REPL_ENV;
		}
		const child = spawn(process.execPath, childArgs, {
			cwd: this.cwd,
			env: childEnv,
			stdio: ["ignore", "pipe", "pipe", "ipc"],
			serialization: "advanced",
			detached: process.platform !== "win32",
			windowsHide: true,
		});
		if (child.pid) liveChildPids.add(child.pid);
		this._stopMemoryWatch?.();
		this._child = child;
		this._stopMemoryWatch = child.pid
			? watchReplMemory(child.pid, this.maxMemoryMiB, reason => this._resetForMemory(child, reason))
			: undefined;
		this._childStderrTail = "";
		this._hasExecuted = false;
		this._syncedCatalogId = undefined;

		child.stdout?.resume();
		child.stderr?.on("data", (chunk: Buffer | string) => {
			if (this._child !== child) return;
			this._childStderrTail += typeof chunk === "string" ? chunk : chunk.toString("utf8");
			if (this._childStderrTail.length > MAX_STDERR_TAIL_BYTES) {
				this._childStderrTail = this._childStderrTail.slice(-MAX_STDERR_TAIL_BYTES);
			}
		});

		const checkMemoryWarning = createMemoryWarningTracker(this.maxMemoryMiB);
		child.on("message", (message: ChildMessage) => {
			if (this._child !== child) return;
			this._handleChildMessage(child, message, checkMemoryWarning);
		});

		const onTermination = (detail: string, includeStderr: boolean) => {
			if (child.pid) liveChildPids.delete(child.pid);
			const wasCurrent = this._child === child;
			const stderrTail = includeStderr && wasCurrent ? this._childStderrTail.trim() : "";
			if (wasCurrent) {
				this._stopMemoryWatch?.();
				this._stopMemoryWatch = undefined;
				this._child = undefined;
				this._hasExecuted = false;
				this._syncedCatalogId = undefined;
			}
			const active = this._activeCell;
			if (active?.child === child && !active.settled) {
				const interrupt = active.interrupt;
				const baseError = interrupt ? interrupt.fallbackError : detail;
				active.finish({
					ok: false,
					error: stderrTail ? `${baseError}\n${stderrTail}` : baseError,
					killChild: true,
					replResetReason: interrupt ? `${interrupt.exitResetReason} (${detail})` : detail,
				});
			} else if (wasCurrent) {
				if (child.pid !== undefined) killProcessTreeSync(child.pid, "SIGKILL", true);
				if (!this.closed) this._onUnexpectedExit?.(detail);
			}
		};

		child.on("error", (error: Error) => onTermination(`REPL child process error: ${error.message}`, false));
		child.on("exit", (code: number | null, sig: NodeJS.Signals | null) =>
			onTermination(
				sig !== null
					? `REPL child process exited with signal ${sig}`
					: `REPL child process exited with code ${code ?? "unknown"}`,
				true,
			),
		);

		return child;
	}

	private _resetForMemory(child: ChildProcess, reason: string): void {
		if (this._child !== child || this.closed) return;
		const active = this._activeCell;
		if (active?.child === child && !active.settled) {
			active.finish({ ok: false, error: reason, killChild: true, replResetReason: reason });
		} else {
			this._killChild(child);
			this._onUnexpectedExit?.(reason);
		}
	}

	private _killChild(child: ChildProcess | undefined, graceful = false): void {
		if (!child) return;
		if (this._child === child) {
			this._stopMemoryWatch?.();
			this._stopMemoryWatch = undefined;
			this._child = undefined;
			this._hasExecuted = false;
			this._syncedCatalogId = undefined;
		}
		const pid = child.pid;
		const childExited = child.exitCode !== null || child.signalCode !== null;
		if (graceful && !childExited && child.connected) {
			try {
				child.send({ type: "shutdown" });
			} catch {
				/* Fall through to signal kill. */
			}
		}
		if (pid !== undefined) {
			if (graceful && !childExited) {
				killProcessTreeSync(pid, "SIGTERM");
				const forceTimer = setTimeout(() => {
					if (child.exitCode === null && child.signalCode === null) killProcessTreeSync(pid, "SIGKILL");
					liveChildPids.delete(pid);
				}, 150);
				forceTimer.unref?.();
			} else {
				killProcessTreeSync(pid, "SIGKILL", childExited);
				liveChildPids.delete(pid);
			}
		}
		try {
			if (child.connected) child.disconnect();
		} catch {
			/* Ignore disconnect races. */
		}
	}

	private _handleChildMessage(
		child: ChildProcess,
		message: ChildMessage,
		checkMemoryWarning: ReturnType<typeof createMemoryWarningTracker>,
	): void {
		const active = this._activeCell;
		if (!active || active.child !== child || active.cellId !== message?.cellId || active.settled) return;

		if (message.type === "output") {
			active.outputs.push(message.item);
		} else if (message.type === "done") {
			const reason = memoryLimitReason(message.rssBytes, this.maxMemoryMiB);
			if (reason) this._resetForMemory(child, reason);
			else {
				const memoryWarning = checkMemoryWarning(message.rssBytes, active.memoryWarningRatio);
				if (active.interrupt !== undefined) {
					active.finish({ ok: false, error: active.interrupt.preservedError, killChild: false, memoryWarning });
				} else {
					active.finish({
						ok: message.ok,
						error: message.error,
						rawError: message.rawError,
						errorCappedLines: message.errorCappedLines,
						errorTruncated: message.errorTruncated,
						memoryWarning,
					});
				}
			}
		} else if (message.type === "host_call") {
			void this._dispatchHostCall(active, message);
		}
	}

	private async _dispatchHostCall(
		active: ActiveCell,
		message: Extract<ChildMessage, { type: "host_call" }>,
	): Promise<void> {
		const { cellId, callId, kind } = message;
		const reply = (payload: { ok: true; value?: unknown } | { ok: false; error: unknown }) => {
			if (this._activeCell !== active || active.settled || !active.child.connected) return;
			if (!payload.ok) {
				try {
					active.child.send({ type: "host_reply", cellId, callId, ok: false, error: serializeErrorForIpc(payload.error) });
				} catch {
					/* Child already closed. */
				}
				return;
			}
			try {
				active.child.send({ type: "host_reply", cellId, callId, ok: true, value: payload.value });
			} catch (sendError) {
				if (!active.child.connected || isIpcChannelClosedError(sendError)) return;
				try {
					active.child.send({
						type: "host_reply",
						cellId,
						callId,
						ok: true,
						value: jsonFallbackValue(payload.value),
					});
				} catch (fallbackError) {
					try {
						active.child.send({
							type: "host_reply",
							cellId,
							callId,
							ok: false,
							error: serializeErrorForIpc(fallbackError),
						});
					} catch {
						/* Child already closed. */
					}
				}
			}
		};

		try {
			const bridge = active.toolBridge;
			if (!bridge) throw new Error("Host tool bridge is unavailable for this REPL cell.");
			if (kind === "tool") {
				const name = message.name ?? "";
				const caller = bridge.getToolCaller(name);
				if (!caller) throw new TypeError(`tools.${name} does not exist.`);
				reply({ ok: true, value: await caller(message.args) });
			} else if (kind === "model") {
				if (!bridge.models) throw new Error("models requires an active Pi model registry.");
				const args = Array.isArray(message.args) ? message.args : [];
				reply({ ok: true, value: await bridge.models.call(message.name ?? "", args) });
			} else if (kind === "discover") {
				const global = message.global;
				if (!global) throw new Error("Discovery global name is required.");
				reply({ ok: true, value: await bridge.discover(global, Array.isArray(message.args) ? message.args : []) });
			} else {
				throw new Error(`Unsupported REPL host call kind: ${String(kind)}`);
			}
		} catch (error) {
			reply({ ok: false, error });
		}
	}

	/** Execute one JavaScript cell. Rejects concurrent calls while another cell is running. */
	execute(code: string, options: NodeReplExecuteOptions = {}): Promise<NodeReplExecuteResult> {
		if (this.closed) return Promise.reject(new Error("Node REPL runtime is closed"));
		if (typeof code !== "string") return Promise.reject(new TypeError("Node REPL code must be a string"));

		const cellId = this._nextCellId++;
		const id = options.id ?? `cell-${cellId}`;

		if (this._activeCell && !this._activeCell.settled) {
			const errMsg =
				"Another Node REPL cell is already executing. Wait for the current cell to finish before invoking codemode again.";
			return Promise.resolve({
				content: [{ type: "text", text: errMsg }],
				details: { id, calls: [], error: errMsg, aborted: false, timedOut: false, truncated: false, busy: true },
				isError: true,
			});
		}

		const timeoutMs = resolveTimeoutMs(options.timeoutMs, this.defaultTimeout);
		const maxViewChars = options.maxViewChars === undefined ? this.maxViewChars : resolveMaxViewChars(options.maxViewChars);
		const maxLineChars = options.maxLineChars === undefined ? this.maxLineChars : resolveMaxLineChars(options.maxLineChars);
		const memoryWarningRatio =
			options.memoryWarningRatio === undefined
				? this.memoryWarningRatio
				: resolveMemoryWarningRatio(options.memoryWarningRatio, "replMode.memoryWarningRatio");
		const { signal, toolBridge, imageOptions } = options;
		const calls = options.calls ?? toolBridge?.getCalls() ?? [];

		if (!this._hasLiveChild() && !existsSync(this._childScriptPath)) {
			const errText = missingChildScriptMessage(this._childScriptPath);
			return Promise.resolve({
				content: [{ type: "text", text: errText }],
				details: { id, calls: [], error: errText, aborted: false, timedOut: false, truncated: false },
				isError: true,
			});
		}

		let child: ChildProcess;
		try {
			child = this._ensureChild();
		} catch (spawnError) {
			const errText = formatReplError(spawnError);
			return Promise.resolve({
				content: [{ type: "text", text: errText }],
				details: { id, calls: [], error: errText, aborted: false, timedOut: false, truncated: false },
				isError: true,
			});
		}

		return new Promise<NodeReplExecuteResult>((resolveResult) => {
			let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
			let sigintTimer: ReturnType<typeof setTimeout> | undefined;
			let killTimer: ReturnType<typeof setTimeout> | undefined;
			let interrupting = false;

			const clearTimers = () => {
				if (timeoutTimer) {
					clearTimeout(timeoutTimer);
					timeoutTimer = undefined;
				}
				if (sigintTimer) {
					clearTimeout(sigintTimer);
					sigintTimer = undefined;
				}
				if (killTimer) {
					clearTimeout(killTimer);
					killTimer = undefined;
				}
			};

			const active: ActiveCell = {
				cellId,
				child,
				outputs: [],
				toolBridge,
				memoryWarningRatio,
				settled: false,
				aborted: false,
				timedOut: false,
				finish: ({ ok, error, rawError, errorCappedLines, errorTruncated, killChild, replResetReason, memoryWarning }) => {
					if (active.settled) return;
					active.settled = true;
					clearTimers();
					signal?.removeEventListener("abort", handleAbort);
					toolBridge?.cancelPending();
					if (killChild) this._killChild(child, false);
					if (!replResetReason && this._child === child) this._hasExecuted = true;

					void (async () => {
						let result!: NodeReplExecuteResult;
						try {
							const currentCalls = options.calls ?? toolBridge?.getCalls() ?? calls;
							for (const call of currentCalls) {
								if (call.status === "running") call.status = "cancelled";
							}
							const callsSnapshot = currentCalls.map((call) => ({ ...call }));

							const ordered: CapturedOutputItem[] = [...active.outputs];
							const resetNote = replResetReason ? buildReplResetNote(replResetReason) : "";
							const resultError = ok ? undefined : (error ?? "Unknown error");
							const callNote =
								resultError !== undefined && callsSnapshot.length > 0
									? `Tool calls made before the failure: ${callsSnapshot.map((c) => `${c.name} (${c.status})`).join(", ")}`
									: "";

							const allImages = ordered
								.filter((item): item is { type: "image"; captured: CapturedImage } => item.type === "image")
								.map((item) => item.captured);
							const generated = toolBridge?.models?.generatedImages ?? 0;
							if (generated && !allImages.length) {
								ordered.push({
									type: "line",
									text: `Note: models.generateImages() returned ${generated} image${generated === 1 ? "" : "s"} that the cell did not show. Show each image block of result.output with image(block).`,
								});
							}
							const finalizedImages = await finalizeCapturedImages(allImages, {
								outputDir: this.outputDir,
								...(imageOptions ?? {}),
							});

							const {
								outputText: capturedText,
								errorText,
								truncated,
								fullOutputPath,
							} = formatCellTextView(
								combineCapturedText(ordered),
								resultError ?? "",
								this.outputDir,
								maxViewChars,
								maxLineChars,
								!ok
									? {
											spillError: rawError,
											preCappedErrorLines: errorCappedLines,
											preTruncatedError: errorTruncated,
										}
									: undefined,
								"pi-repl-",
							);

							if (fullOutputPath || finalizedImages.savedImages.length > 0) {
								try {
									this._onOutputWritten?.();
								} catch {
									/* Best-effort cleanup trigger must not break cell result rendering. */
								}
							}

							const textSections: string[] = [];
							if (capturedText) textSections.push(capturedText);
							if (errorText || callNote) {
								const tailParts = [errorText, callNote, resetNote].filter(Boolean);
								textSections.push(tailParts.join("\n\n"));
							} else if (resetNote) {
								textSections.push(resetNote);
							}

							const finalText = textSections.join("\n");
							const contentBlocks: Array<TextContent | ImageContent> = [
								...(finalText ? [{ type: "text" as const, text: finalText }] : []),
								...finalizedImages.contentBlocks,
							];

							const joined = joinAdjacentText(contentBlocks);
							if (joined.length === 0) joined.push({ type: "text", text: "(no output)" });

							const details: NodeReplToolDetails = {
								id,
								calls: callsSnapshot,
								...(fullOutputPath ? { fullOutputPath } : {}),
								...(resultError !== undefined ? { error: resultError } : {}),
								aborted: active.aborted,
								timedOut: active.timedOut,
								truncated,
								...(replResetReason ? { replReset: true, replResetReason } : {}),
								...(!replResetReason && memoryWarning ? { memoryWarning } : {}),
								...(finalizedImages.imageCount > 0 ? { imageCount: finalizedImages.imageCount } : {}),
								...(finalizedImages.savedImages.length > 0 ? { savedImages: finalizedImages.savedImages } : {}),
							};
							result = { content: joined, details, ...(ok ? {} : { isError: true }) };
						} catch (failure) {
							const errText = `Node REPL result rendering failed: ${formatReplError(failure)}`;
							result = {
								content: [{ type: "text", text: errText }],
								details: {
									id,
									calls: [],
									error: errText,
									aborted: active.aborted,
									timedOut: active.timedOut,
									truncated: false,
								},
								isError: true,
							};
						} finally {
							if (this._activeCell === active) this._activeCell = undefined;
							if (toolBridge?.models?.usage) result.usage = toolBridge.models.usage;
							resolveResult(result);
						}
					})();
				},
			};

			const startInterrupt = (
				preservedError: string,
				fallbackError: string,
				fallbackResetReason: string,
				exitResetReason: string,
			) => {
				if (active.settled || interrupting) return;
				interrupting = true;
				active.interrupt = { preservedError, fallbackError, exitResetReason };
				if (timeoutTimer) {
					clearTimeout(timeoutTimer);
					timeoutTimer = undefined;
				}
				toolBridge?.cancelPending();

				const escalateToKill = () => {
					if (active.settled) return;
					active.finish({
						ok: false,
						error: fallbackError,
						killChild: true,
						replResetReason: fallbackResetReason,
					});
				};

				const sendSigintOrKill = () => {
					if (active.settled) return;
					if (process.platform !== "win32" && child.pid && child.exitCode === null && child.signalCode === null) {
						try {
							process.kill(child.pid, "SIGINT");
						} catch {
							escalateToKill();
							return;
						}
						killTimer = setTimeout(escalateToKill, INTERRUPT_SIGINT_GRACE_MS);
						killTimer.unref?.();
					} else {
						escalateToKill();
					}
				};

				if (child.connected) {
					try {
						child.send({ type: "cancel", cellId, error: preservedError });
					} catch {
						sendSigintOrKill();
						return;
					}
					sigintTimer = setTimeout(sendSigintOrKill, INTERRUPT_IPC_GRACE_MS);
					sigintTimer.unref?.();
				} else {
					sendSigintOrKill();
				}
			};

			const handleAbort = () => {
				active.aborted = true;
				const reason = signal?.reason;
				const message =
					reason instanceof Error
						? reason.message
						: typeof reason === "string" && reason
							? reason
							: "Node REPL execution aborted";
				startInterrupt(
					`${message}; partial effects may remain, and existing REPL state was preserved.`,
					message,
					"execution aborted",
					"execution aborted",
				);
			};

			this._activeCell = active;
			if (signal?.aborted) {
				handleAbort();
				return;
			}
			signal?.addEventListener("abort", handleAbort, { once: true });

			if (timeoutMs !== null) {
				timeoutTimer = setTimeout(() => {
					active.timedOut = true;
					const timeoutLabel = formatTimeoutSeconds(timeoutMs / 1000);
					const baseErr = `Node REPL execution timed out after ${timeoutLabel}`;
					startInterrupt(
						`${baseErr}; partial effects may remain, and existing REPL state was preserved.`,
						baseErr,
						`timed out after ${timeoutLabel} (REPL did not respond to interrupt)`,
						`timed out after ${timeoutLabel}`,
					);
				}, timeoutMs);
				timeoutTimer.unref?.();
			}

			try {
				const needsCatalogSync = Boolean(toolBridge && toolBridge.catalogId !== this._syncedCatalogId);
				child.send({
					type: "execute",
					cellId,
					code,
					hasBridge: Boolean(toolBridge),
					maxLineChars: maxLineChars > 0 && maxLineChars < maxViewChars ? maxLineChars : 0,
					pendingNamespaces: toolBridge?.pendingNamespaces ? [...toolBridge.pendingNamespaces] : [],
					...(needsCatalogSync && toolBridge
						? {
								catalog: {
									toolIdentifiers: [...toolBridge.toolIdentifiers],
									rawToolNames: [...toolBridge.rawToolNames],
									allTools: toolBridge.allTools.map((tool) => ({ name: tool.name, description: tool.description })),
								},
							}
						: {}),
				});
				if (needsCatalogSync && toolBridge) {
					this._syncedCatalogId = toolBridge.catalogId;
				}
			} catch (sendError) {
				active.finish({
					ok: false,
					error: `Failed to send code to REPL child process: ${formatReplError(sendError)}`,
					killChild: true,
					replResetReason: "REPL child IPC failed",
				});
			}
		});
	}

	/** Close the runtime, terminate its child process group, and clean up owned temp directories. */
	close(): void {
		if (this.closed) return;
		this.closed = true;
		if (this._activeCell && !this._activeCell.settled) {
			this._activeCell.aborted = true;
			this._activeCell.finish({
				ok: false,
				error: "Node REPL runtime closed",
				killChild: true,
				replResetReason: "runtime closed",
			});
		}
		this._killChild(this._child, true);
		if (this._ownsOutputDir) rmSync(this.outputDir, { recursive: true, force: true });
	}
}
