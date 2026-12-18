// Clear BUN_BE_BUN immediately so subprocesses spawned by user cells (e.g. `opencode`) behave normally.
delete process.env.BUN_BE_BUN;

import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import repl from "node:repl";
import { PassThrough } from "node:stream";
import { formatWithOptions, inspect } from "node:util";
import { Script } from "node:vm";

const MAX_OUTPUT_CHARS = 16 * 1024 * 1024;
const MAX_OUTPUT_ITEMS = 100_000;
const OUTPUT_FLUSH_THRESHOLD_CHARS = 64 * 1024;
const MAX_IMAGES_PER_CELL = 16;
const MAX_TOTAL_IMAGE_BYTES = 64 * 1024 * 1024;
const INSPECT_OPTIONS = { depth: 8, maxArrayLength: null, maxStringLength: null, colors: false };
const IMAGE_HINT =
  'image() expects a local file path, Buffer/Uint8Array, base64 data: URL, or { type: "image", data, mimeType }';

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

const comparableName = (name) => name.toLowerCase().replace(/[^a-z0-9]/g, "");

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
        "image() does not support remote HTTP(S) URLs directly. Download the image with fetch() first and pass the bytes or local file path.",
      );
    }
    if (lower.startsWith("data:")) {
      const bytes = parseDataUri(trimmed);
      const mimeType = detectImageMimeType(bytes);
      if (!mimeType) {
        throw new TypeError("image() data URI does not contain a supported image (png, jpeg, gif, webp, bmp)");
      }
      return { bytes, mimeType };
    }
    const resolvedPath = resolveImagePath(trimmed, cwd);
    const bytes = readFileSync(resolvedPath);
    const mimeType = detectImageMimeType(bytes);
    if (!mimeType) {
      throw new TypeError(`image() file is not a supported image format (png, jpeg, gif, webp, bmp): ${resolvedPath}`);
    }
    return { bytes, mimeType, sourcePath: resolvedPath };
  }

  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    const mimeType = detectImageMimeType(bytes);
    if (!mimeType) {
      throw new TypeError("image() Buffer/Uint8Array does not contain a supported image (png, jpeg, gif, webp, bmp)");
    }
    return { bytes, mimeType };
  }

  if (value && typeof value === "object" && !Array.isArray(value)) {
    const candidate = value;
    if (candidate.type === "image" && typeof candidate.data === "string") {
      const bytes = decodeBase64(candidate.data);
      const mimeType = detectImageMimeType(bytes);
      if (!mimeType) {
        throw new TypeError("image() object data is not a supported image format (png, jpeg, gif, webp, bmp)");
      }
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

function formatReplError(error) {
  if (typeof error === "string") return error;
  try {
    return inspect(error, { colors: false });
  } catch {
    /* Custom inspect hooks can be user code. */
  }
  try {
    return inspect(error, { colors: false, customInspect: false });
  } catch {
    /* Ignore throwing property getters during fallback inspection. */
  }
  try {
    if (typeof error?.stack === "string") return error.stack;
  } catch {
    /* Error stack getters can be user code. */
  }
  try {
    return String(error);
  } catch {
    return "Bun REPL error could not be rendered";
  }
}

function missingToolError(property, toolIdentifiers) {
  const wanted = comparableName(property);
  const exact = toolIdentifiers.filter((name) => comparableName(name) === wanted);
  const close =
    exact.length > 0
      ? exact
      : toolIdentifiers.filter(
          (name) =>
            wanted.length > 0 &&
            (comparableName(name).includes(wanted) || wanted.includes(comparableName(name))),
        );
  let message = `tools.${property} does not exist.`;
  if (close.length > 0) {
    message += ` Did you mean ${close.slice(0, 5).map((name) => `tools.${name}`).join(", ")}?`;
  } else if (toolIdentifiers.length === 0) {
    message += " No external or MCP tools are currently available in this session.";
  } else if (toolIdentifiers.length <= 20) {
    message += ` Available: ${toolIdentifiers.join(", ")}.`;
  }
  message += ` ALL_TOOLS lists every callable tool; await searchTools(query) finds tools by topic.`;
  return new TypeError(message);
}

function sendIpc(message) {
  if (!process.connected || typeof process.send !== "function") return false;
  try {
    process.send(message);
    return true;
  } catch {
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
});

// Bun 1.4.x node:repl routes thrown sync/async errors to `_handleError` without invoking `eval`'s callback.
// Hook `_handleError` so every cell error rejects cleanly instead of hanging.
let activeEvalReject = null;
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
let cachedCwdRequire;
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

const evalFn = replServer.eval.bind(replServer);
let activeSpan;
let nextHostCallId = 1;
const EMPTY_FROZEN_TOOLS = Object.freeze([]);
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
  const span = scope.getStore() ?? activeSpan;
  if (!span || span.settled) return;
  const rendered =
    args.length === 1 && typeof args[0] === "string"
      ? args[0]
      : args.length === 0
        ? ""
        : formatWithOptions({ colors: false }, ...args);
  pushLine(span, rendered);
}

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
  const span = scope.getStore() ?? activeSpan;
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
      ...(payload.options !== undefined ? { options: jsonClone(payload.options) } : {}),
    }));
  });
}

function createToolsProxy() {
  return new Proxy(Object.create(null), {
    get(_target, prop) {
      if (prop === "then" || typeof prop === "symbol") return undefined;
      const span = scope.getStore() ?? activeSpan;
      const toolIdentifiers = span?.toolIdentifiers ?? cachedCatalog.toolIdentifiers;
      const toolNameSet = span?.toolNameSet ?? cachedCatalog.toolNameSet;
      if (!toolNameSet.has(prop)) {
        return () => Promise.reject(missingToolError(prop, toolIdentifiers));
      }
      return (args) => {
        try {
          const active = requireActiveBridge(`tools.${prop}`);
          return invokeHost(active, { kind: "tool", name: prop, args });
        } catch (err) {
          return Promise.reject(err);
        }
      };
    },
    has(_target, prop) {
      const span = scope.getStore() ?? activeSpan;
      const toolNameSet = span?.toolNameSet ?? cachedCatalog.toolNameSet;
      return typeof prop === "string" && toolNameSet.has(prop);
    },
    ownKeys() {
      const span = scope.getStore() ?? activeSpan;
      return [...(span?.toolIdentifiers ?? cachedCatalog.toolIdentifiers)];
    },
    getOwnPropertyDescriptor(_target, prop) {
      const span = scope.getStore() ?? activeSpan;
      const toolNameSet = span?.toolNameSet ?? cachedCatalog.toolNameSet;
      if (typeof prop === "string" && toolNameSet.has(prop)) {
        return { configurable: true, enumerable: true, writable: false };
      }
      return undefined;
    },
  });
}

replServer.context.tools = createToolsProxy();
replServer.context.ALL_TOOLS = EMPTY_FROZEN_TOOLS;
replServer.context.searchTools = (query, options) => {
  try {
    const span = requireActiveBridge("searchTools");
    return invokeHost(span, { kind: "searchTools", query, options });
  } catch (err) {
    return Promise.reject(err);
  }
};
replServer.context.describeTool = (name) => {
  try {
    const span = requireActiveBridge("describeTool");
    return invokeHost(span, { kind: "describeTool", name });
  } catch (err) {
    return Promise.reject(err);
  }
};
replServer.context.describeNamespace = (name) => {
  try {
    const span = requireActiveBridge("describeNamespace");
    return invokeHost(span, { kind: "describeNamespace", name });
  } catch (err) {
    return Promise.reject(err);
  }
};

function settlePendingHostCalls(span, reason) {
  for (const { reject } of span.pendingHostCalls.values()) {
    reject(new Error(reason));
  }
  span.pendingHostCalls.clear();
}

function updateCachedCatalog(toolIdentifiers, allTools) {
  const identifiers = Array.isArray(toolIdentifiers) ? toolIdentifiers : [];
  const frozenAllTools = Object.freeze(
    (Array.isArray(allTools) ? allTools : []).map((entry) => Object.freeze({ ...entry })),
  );
  const toolNameSet = new Set(identifiers);
  for (const entry of frozenAllTools) {
    if (typeof entry.id === "string" && entry.id) toolNameSet.add(entry.id);
  }
  cachedCatalog = {
    toolIdentifiers: identifiers,
    toolNameSet,
    allTools: frozenAllTools,
  };
  replServer.context.ALL_TOOLS = cachedCatalog.allTools;
}

async function runCell(message) {
  const { cellId, code, filename, hasBridge } = message;
  if (message.catalog) {
    updateCachedCatalog(message.catalog.toolIdentifiers, message.catalog.allTools);
  }
  const span = {
    cellId,
    hasBridge: Boolean(hasBridge),
    toolIdentifiers: cachedCatalog.toolIdentifiers,
    toolNameSet: cachedCatalog.toolNameSet,
    settled: false,
    outputChars: 0,
    outputItems: 0,
    imageCount: 0,
    totalImageBytes: 0,
    hasText: false,
    endsWithNewline: true,
    pendingTextParts: [],
    pendingTextChars: 0,
    flushHandle: undefined,
    pendingHostCalls: new Map(),
  };

  activeSpan = span;
  replServer.context.ALL_TOOLS = cachedCatalog.allTools;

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
    sendIpc({ type: "done", cellId, rssBytes: process.memoryUsage().rss, ok: false, error: formatReplError(error) });
  } finally {
    activeEvalReject = null;
    if (activeSpan === span) activeSpan = undefined;
  }
}

process.on("message", (message) => {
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
    sendIpc({ type: "done", cellId: span.cellId, ok: false, error: formatReplError(error) });
  }
  process.exit(1);
});

process.on("unhandledRejection", (reason) => {
  const span = activeSpan;
  if (span && !span.settled) {
    try {
      pushLine(span, `UnhandledPromiseRejection: ${formatReplError(reason)}`);
    } catch {
      /* Ignore quota overflow on background rejection notice. */
    }
  }
});

sendIpc({ type: "ready", pid: process.pid, bunVersion: globalThis.Bun?.version ?? null });
