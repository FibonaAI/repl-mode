// Clear BUN_BE_BUN immediately so subprocesses spawned by user cells (e.g. `opencode`) behave normally.
delete process.env.BUN_BE_BUN;

import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import repl, { type REPLServer } from "node:repl";
import { PassThrough } from "node:stream";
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
  pushLine,
  replError,
  sendIpc,
  sendIpcWithJsonFallback,
} from "./shared/repl-child-helpers.ts";
import { buildCatalogState, defineToolGlobals } from "./tools-proxy.ts";

const BUN_FALLBACK_ERROR = "Bun REPL error could not be rendered";

interface BunCellSpan extends OutputCaptureSpan {
  hasBridge: boolean;
  maxLineChars: number;
  catalog: ReturnType<typeof buildCatalogState>;
  pendingHostCalls: Map<number, { resolve: (value: unknown) => void; reject: (error: unknown) => void }>;
  rejectEval?: (error: unknown) => void;
}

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

const scope = new AsyncLocalStorage<BunCellSpan>();
const input = new PassThrough();
const output = new PassThrough();
output.resume();

type BunReplServer = REPLServer & { _handleError?: (error: unknown) => void };
const replServer = repl.start({
  input,
  output,
  terminal: false,
  prompt: "",
  useGlobal: false,
  ignoreUndefined: true,
}) as BunReplServer;

// Bun 1.4.x node:repl routes thrown sync/async errors to `_handleError` without invoking `eval`'s callback.
// Hook `_handleError` so every cell error rejects cleanly instead of hanging.
let activeEvalReject: ((error: unknown) => void) | null = null;
replServer._handleError = (error) => {
  if (activeEvalReject) {
    const reject = activeEvalReject;
    activeEvalReject = null;
    reject(error);
  }
};

// Ensure `var crypto = require('node:crypto')` works cleanly in REPL context.
try {
  Object.defineProperty(replServer.context, "crypto", {
    value: globalThis.crypto,
    writable: true,
    configurable: true,
  });
} catch {
  /* ignore if already writable */
}

const envRequire = envPkg ? createRequire(envPkg) : undefined;
let cachedCwdForRequire = "";
let cachedCwdRequire: NodeRequire | undefined;
const currentCwdRequire = () => {
  const cwd = process.cwd();
  if (cwd !== cachedCwdForRequire || !cachedCwdRequire) {
    cachedCwdForRequire = cwd;
    cachedCwdRequire = createRequire(resolve(cwd, "bun-repl-cell.mjs"));
  }
  return cachedCwdRequire;
};
const baseRequire = envRequire ?? currentCwdRequire();

const replRequire = Object.assign(
  (specifier: string) => {
    if (envRequire && isBareSpecifier(specifier)) {
      try {
        return envRequire(specifier);
      } catch (error: any) {
        if (error?.code !== "MODULE_NOT_FOUND") throw error;
      }
    }
    return currentCwdRequire()(specifier);
  },
  {
    resolve: Object.assign(
      (specifier: string, opts?: { paths?: string[] }) => {
        if (envRequire && isBareSpecifier(specifier)) {
          try {
            return envRequire.resolve(specifier, opts);
          } catch (error: any) {
            if (error?.code !== "MODULE_NOT_FOUND") throw error;
          }
        }
        return currentCwdRequire().resolve(specifier, opts);
      },
      {
        paths: (specifier: string) => [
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

const evalFn = replServer.eval.bind(replServer);
let activeSpan: BunCellSpan | undefined;
let nextHostCallId = 1;
let cachedCatalog = buildCatalogState([], []);

installOutputCapture(replServer.context, {
  getSpan: () => scope.getStore() ?? activeSpan,
});

function requireActiveBridge(callerName) {
  const span = scope.getStore() ?? activeSpan;
  if (!span) throw new Error(`${callerName} can only be called while a REPL cell is running.`);
  if (span.settled) throw new Error(`${callerName} cannot be called after the REPL cell has ended.`);
  if (!span.hasBridge) throw new Error(`${callerName} is unavailable because no tool bridge is attached.`);
  return span;
}

function invokeHost(span, payload) {
  return new Promise((resolveCall, rejectCall) => {
    const callId = nextHostCallId++;
    span.pendingHostCalls.set(callId, { resolve: resolveCall, reject: rejectCall });
    const wirePayload = { type: "host_call", cellId: span.cellId, callId, ...payload };
    sendIpcWithJsonFallback(wirePayload, () => ({
      ...wirePayload,
      ...(payload.args !== undefined ? { args: jsonClone(payload.args) } : {}),
    }));
  });
}

defineToolGlobals(replServer.context, {
  getCatalog: () => (scope.getStore() ?? activeSpan)?.catalog ?? cachedCatalog,
  requireActiveBridge,
  invokeHost,
});

function settlePendingHostCalls(span, reason) {
  for (const { reject } of span.pendingHostCalls.values()) {
    reject(new Error(reason));
  }
  span.pendingHostCalls.clear();
}

function updateCachedCatalog(toolIdentifiers, entries) {
  cachedCatalog = buildCatalogState(toolIdentifiers, entries);
}

async function runCell(message) {
  const { cellId, code, filename, hasBridge } = message;
  if (message.catalog) {
    updateCachedCatalog(message.catalog.toolIdentifiers, message.catalog.entries);
  }
  const span: BunCellSpan = {
    cellId,
    hasBridge: Boolean(hasBridge),
    maxLineChars: typeof message.maxLineChars === "number" ? message.maxLineChars : DEFAULT_MAX_LINE_CHARS,
    catalog: cachedCatalog,
    settled: false,
    ...createOutputCaptureFields(true),
    pendingHostCalls: new Map(),
  };

  activeSpan = span;

  try {
    await scope.run(
      span,
      () =>
        new Promise((resolveEval, rejectEval) => {
          activeEvalReject = rejectEval;
          span.rejectEval = rejectEval;
          evalFn(code, replServer.context, filename, (err) => {
            // A cancelled cell's eval may finish after a newer cell started; leave that cell's handler alone.
            if (activeEvalReject === rejectEval) activeEvalReject = null;
            if (err) rejectEval(replError(err, code, filename));
            else resolveEval(undefined);
          });
        }),
    );
    flushPendingText(span);
    span.settled = true;
    settlePendingHostCalls(span, "REPL cell finished before host call completed.");
    sendIpc({ type: "done", cellId, rssBytes: process.memoryUsage().rss, ok: true });
  } catch (error) {
    flushPendingText(span);
    span.settled = true;
    settlePendingHostCalls(span, "REPL cell failed before host call completed.");
    const formattedError = formatReplErrorDetails(error, span.maxLineChars, BUN_FALLBACK_ERROR);
    sendIpc({
      type: "done",
      cellId,
      rssBytes: process.memoryUsage().rss,
      ok: false,
      error: formattedError.text,
      ...(formattedError.rawText !== undefined ? { rawError: formattedError.rawText } : {}),
      ...(formattedError.cappedLines ? { errorCappedLines: formattedError.cappedLines } : {}),
      ...(formattedError.truncated ? { errorTruncated: true } : {}),
    });
  } finally {
    activeEvalReject = null;
    if (activeSpan === span) activeSpan = undefined;
  }
}

process.on("message", (message: any) => {
  if (!message || typeof message !== "object") return;
  if (message.type === "eval") {
    void runCell(message);
    return;
  }
  if (message.type === "host_result") {
    const span = activeSpan;
    if (!span || span.cellId !== message.cellId) return;
    const pending = span.pendingHostCalls.get(message.callId);
    if (!pending) return;
    span.pendingHostCalls.delete(message.callId);
    if (message.ok) {
      pending.resolve(message.value);
    } else {
      pending.reject(new Error(message.error || "Host tool call failed"));
    }
    return;
  }
  if (message.type === "cancel") {
    const span = activeSpan;
    if (span && span.cellId === message.cellId && !span.settled && span.rejectEval) {
      if (activeEvalReject === span.rejectEval) activeEvalReject = null;
      span.rejectEval(new Error(message.error || "REPL cell interrupted"));
    }
    return;
  }
  if (message.type === "close") {
    try {
      replServer.close();
    } catch {
      /* ignore */
    }
    process.exit(0);
  }
});

// Self-terminate if the parent OpenCode process disappears unexpectedly.
process.on("disconnect", () => {
  process.exit(0);
});

process.on("uncaughtException", (error) => {
  const span = activeSpan;
  if (span && !span.settled) {
    flushPendingText(span);
    span.settled = true;
    settlePendingHostCalls(span, "REPL cell crashed with uncaught exception.");
    const formattedError = formatReplErrorDetails(error, span.maxLineChars, BUN_FALLBACK_ERROR);
    sendIpc({
      type: "done",
      cellId: span.cellId,
      ok: false,
      error: formattedError.text,
      ...(formattedError.rawText !== undefined ? { rawError: formattedError.rawText } : {}),
      ...(formattedError.cappedLines ? { errorCappedLines: formattedError.cappedLines } : {}),
      ...(formattedError.truncated ? { errorTruncated: true } : {}),
    });
  }
  process.exit(1);
});

process.on("unhandledRejection", (reason) => {
  const span = activeSpan;
  if (span && !span.settled) {
    try {
      pushLine(span, `UnhandledPromiseRejection: ${formatReplError(reason, span.maxLineChars, BUN_FALLBACK_ERROR)}`);
    } catch {
      /* Ignore quota overflow on background rejection notice. */
    }
  }
});

sendIpc({ type: "ready", pid: process.pid, bunVersion: globalThis.Bun?.version ?? null });
