import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { finalizeCapturedImages } from "./images.ts";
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
import {
  createMemoryWarningTracker,
  memoryLimitReason,
  resolveMaxMemoryMiB,
  resolveMemoryWarningRatio,
  watchReplMemory,
  type MemoryWarningInfo,
} from "./shared/repl-memory.ts";

export { DEFAULT_MAX_LINE_CHARS, DEFAULT_MAX_VIEW_CHARS };
export const DEFAULT_CELL_TIMEOUT_SECONDS = 300;
const MAX_TIMER_MS = 2_147_483_647;
const STARTUP_TIMEOUT_MS = 15_000;
const MAX_STDERR_TAIL_BYTES = 4096;
// Bun cannot break synchronous JavaScript on SIGINT, so a cell that ignores the IPC cancel is killed.
const INTERRUPT_GRACE_MS = 1000;
const CHILD_SCRIPT_PATH = fileURLToPath(new URL("./bun-repl-child.ts", import.meta.url));

const { liveChildPids, registerExitCleanup } = createChildExitCleanup("opencode-repl-mode.exit-cleanup");

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/**
 * Provision `$REPL_ENV` and a tiny `$REPL_ENV/bin/bun` shim that invokes the host's
 * embedded Bun binary (`BUN_BE_BUN=1`), so package installs work even when standalone
 * `bun` is not installed on PATH.
 */
export function ensureReplEnvDir(envDir, bunBin) {
  const resolvedEnv = resolve(envDir);
  mkdirSync(resolvedEnv, { recursive: true });
  const pkgPath = join(resolvedEnv, "package.json");
  if (!existsSync(pkgPath)) {
    writeFileSync(pkgPath, '{"private":true}\n');
  }
  if (process.platform !== "win32" && bunBin) {
    const binDir = join(resolvedEnv, "bin");
    mkdirSync(binDir, { recursive: true });
    const shimPath = join(binDir, "bun");
    const content = `#!/bin/sh\nexec env BUN_BE_BUN=1 ${shellQuote(bunBin)} "$@"\n`;
    writeFileSync(shimPath, content, { mode: 0o755 });
    try {
      chmodSync(shimPath, 0o755);
    } catch {
      /* ignore */
    }
  }
  return resolvedEnv;
}

export function resolveMaxViewChars(value) {
  return resolveSharedMaxViewChars(value, "opencode-repl-mode maxViewChars");
}

export function resolveMaxLineChars(value) {
  return resolveSharedMaxLineChars(value, "opencode-repl-mode maxLineChars");
}

function renderTextOutputs(items) {
  let out = "";
  let hasText = false;
  let endsWithNewline = true;
  for (const item of items) {
    if (item.type === "line") {
      if (hasText && !endsWithNewline) out += "\n";
      out += item.text;
      hasText = true;
      endsWithNewline = item.text.length > 0 && item.text.charCodeAt(item.text.length - 1) === 10;
    } else if (item.type === "stream") {
      if (item.text.length === 0) continue;
      out += item.text;
      hasText = true;
      endsWithNewline = item.text.charCodeAt(item.text.length - 1) === 10;
    }
  }
  if (hasText && endsWithNewline) out = out.endsWith("\r\n") ? out.slice(0, -2) : out.slice(0, -1);
  return { text: out, hasText };
}

function appendTextSection(existing, section) {
  if (!section) return existing;
  return existing ? `${existing}\n${section}` : section;
}

function sendIpcWithJsonFallback(child, message, jsonFallbackMessage) {
  if (!child.connected || typeof child.send !== "function") return;
  try {
    child.send(message);
  } catch (error) {
    if (!child.connected || error?.code === "ERR_IPC_CHANNEL_CLOSED" || error?.code === "EPIPE") return;
    try {
      child.send(jsonFallbackMessage());
    } catch {
      /* Ignore broken IPC during teardown. */
    }
  }
}

const jsonClone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

function formatExitReason(code, signal, stderrTail) {
  const detail = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
  const trimmed = stderrTail.trim();
  return trimmed ? `${detail}: ${trimmed}` : detail;
}

export interface BunReplRuntimeOptions {
  cwd?: string;
  bunBin?: string;
  childScriptPath?: string;
  defaultTimeout?: number | null;
  maxViewChars?: number;
  maxLineChars?: number;
  cellsFile?: string;
  onUnexpectedExit?: (reason: string) => void;
  onOutputWritten?: () => void;
  maxMemoryMiB?: number;
  memoryWarningRatio?: number | null;
  envDir?: string;
  outputDir?: string;
}

export interface BunReplExecuteOptions {
  id?: string;
  timeout?: number;
  maxViewChars?: number;
  maxLineChars?: number;
  memoryWarningRatio?: number | null;
  signal?: AbortSignal;
  toolBridge?: any;
  calls?: any[];
}

interface ActiveCellFinishParams {
  ok: boolean;
  error?: string;
  rawError?: string;
  errorCappedLines?: number;
  errorTruncated?: boolean;
  killChild?: boolean;
  replResetReason?: string;
  memoryWarning?: MemoryWarningInfo;
}

export class BunReplRuntime {
  cwd: string;
  bunBin: string;
  childScriptPath: string;
  defaultTimeout: number | null;
  maxViewChars: number;
  maxLineChars: number;
  cellsFile: string | undefined;
  onUnexpectedExit: ((reason: string) => void) | undefined;
  onOutputWritten: (() => void) | undefined;
  maxMemoryMiB: number;
  memoryWarningRatio: number | null;
  stopMemoryWatch: (() => void) | undefined;
  ownedDirs: string[];
  envDir: string | undefined;
  outputDir: string;
  child: ChildProcess | undefined;
  readyPromise: Promise<unknown> | undefined;
  stderrTail: string;
  cellSeq: number;
  executing: boolean;
  activeCell: any;
  syncedCatalog: { toolIdentifiers: unknown; entries: unknown } | undefined;
  closed: boolean;

  constructor(options: BunReplRuntimeOptions = {}) {
    this.cwd = resolve(options.cwd ?? process.cwd());
    this.bunBin = options.bunBin || process.env.OPENCODE_REPL_BUN_BIN || process.execPath;
    this.childScriptPath = options.childScriptPath ? resolve(options.childScriptPath) : CHILD_SCRIPT_PATH;
    this.defaultTimeout = options.defaultTimeout === undefined ? DEFAULT_CELL_TIMEOUT_SECONDS : options.defaultTimeout;
    this.maxViewChars = resolveMaxViewChars(options.maxViewChars);
    this.maxLineChars = resolveMaxLineChars(options.maxLineChars);
    this.cellsFile = options.cellsFile ? resolve(options.cellsFile) : undefined;
    this.onUnexpectedExit = options.onUnexpectedExit;
    this.onOutputWritten = options.onOutputWritten;
    this.maxMemoryMiB = resolveMaxMemoryMiB(options.maxMemoryMiB, "opencode-repl-mode maxMemoryMiB");
    this.memoryWarningRatio = resolveMemoryWarningRatio(options.memoryWarningRatio, "opencode-repl-mode memoryWarningRatio");
    this.stopMemoryWatch = undefined;
    this.ownedDirs = [];

    this.envDir = options.envDir ? ensureReplEnvDir(options.envDir, this.bunBin) : undefined;
    if (options.outputDir) {
      this.outputDir = resolve(options.outputDir);
    } else {
      const dir = mkdtempSync(join(tmpdir(), "opencode-repl-output-"));
      this.ownedDirs.push(dir);
      this.outputDir = dir;
    }

    this.child = undefined;
    this.readyPromise = undefined;
    this.stderrTail = "";
    this.cellSeq = 0;
    this.executing = false;
    this.activeCell = undefined;
    this.syncedCatalog = undefined;
    this.closed = false;
  }

  get isRunning() {
    return Boolean(this.child && this.child.exitCode === null && this.child.signalCode === null && this.child.connected);
  }

  get isBusy() {
    return this.executing || this.activeCell !== undefined;
  }

  _recordCell(entry) {
    if (!this.cellsFile) return;
    try {
      mkdirSync(dirname(this.cellsFile), { recursive: true });
      appendFileSync(this.cellsFile, JSON.stringify(entry) + "\n");
    } catch {
      /* Observational recording must not break execution. */
    }
  }

  _killChild(child?: ChildProcess, signal: NodeJS.Signals = "SIGKILL") {
    const target = child ?? this.child;
    if (!target) return;
    if (this.child === target) {
      this.stopMemoryWatch?.();
      this.stopMemoryWatch = undefined;
      this.child = undefined;
      this.readyPromise = undefined;
      this.syncedCatalog = undefined;
    }
    const childExited = target.exitCode !== null || target.signalCode !== null;
    if (target.pid) {
      liveChildPids.delete(target.pid);
      killProcessTreeSync(target.pid, signal, childExited);
    } else if (!childExited) {
      try {
        target.kill(signal);
      } catch {
        /* Already exited. */
      }
    }
  }

  _ensureChild() {
    if (this.child && this.readyPromise && this.child.exitCode === null && this.child.signalCode === null && this.child.connected) {
      return { child: this.child, ready: this.readyPromise };
    }
    if (!existsSync(this.childScriptPath)) {
      throw new Error(
        `Cannot start the Bun REPL because the plugin's REPL script is no longer present at ${this.childScriptPath} (the package was likely upgraded, moved, or uninstalled while this OpenCode session was running). Do not retry \`codemode\`; restart OpenCode to restore it.`,
      );
    }
    registerExitCleanup();
    this.stderrTail = "";
    this.syncedCatalog = undefined;

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      BUN_BE_BUN: "1",
    };
    if (this.envDir) {
      ensureReplEnvDir(this.envDir, this.bunBin);
      childEnv.REPL_ENV = this.envDir;
      const envModules = join(this.envDir, "node_modules");
      childEnv.NODE_PATH = childEnv.NODE_PATH ? `${envModules}${delimiter}${childEnv.NODE_PATH}` : envModules;
    } else {
      delete childEnv.REPL_ENV;
    }

    const args = ["--no-install", this.childScriptPath];
    if (this.envDir) args.push(this.envDir);

    const child = spawn(this.bunBin, args, {
      cwd: this.cwd,
      detached: process.platform !== "win32",
      env: childEnv,
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      serialization: typeof globalThis.Bun !== "undefined" ? "advanced" : "json",
    });

    if (child.pid) liveChildPids.add(child.pid);
    this.child = child;
    this.stopMemoryWatch?.();
    this.stopMemoryWatch = undefined;

    let resolveReady;
    let rejectReady;
    let readySettled = false;
    const ready = new Promise((res, rej) => {
      resolveReady = res;
      rejectReady = rej;
    });
    const startupTimer = setTimeout(() => {
      if (!readySettled) {
        readySettled = true;
        this._killChild(child, "SIGKILL");
        rejectReady(new Error(`Bun REPL child did not become ready within ${STARTUP_TIMEOUT_MS}ms`));
      }
    }, STARTUP_TIMEOUT_MS);
    startupTimer.unref?.();
    this.readyPromise = ready;

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-MAX_STDERR_TAIL_BYTES);
    });

    const checkMemoryWarning = createMemoryWarningTracker(this.maxMemoryMiB);
    child.on("message", (raw: any) => {
      if (!raw || typeof raw !== "object") return;
      if (raw.type === "ready") {
        if (!readySettled) {
          readySettled = true;
          clearTimeout(startupTimer);
          // Watch only a started REPL: a startup kill would surface as a spawn failure, not a reset with a reason.
          if (this.child === child && child.pid) {
            this.stopMemoryWatch = watchReplMemory(child.pid, this.maxMemoryMiB, (reason) =>
              this._resetForMemory(child, reason),
            );
          }
          resolveReady(raw);
        }
        return;
      }
      this._handleChildMessage(child, raw, checkMemoryWarning);
    });

    child.on("error", (err) => {
      if (child.pid) liveChildPids.delete(child.pid);
      if (this.child === child) {
        this.stopMemoryWatch?.();
        this.stopMemoryWatch = undefined;
        this.child = undefined;
        this.readyPromise = undefined;
        this.syncedCatalog = undefined;
      }
      const message = err instanceof Error ? err.message : String(err);
      if (!readySettled) {
        readySettled = true;
        clearTimeout(startupTimer);
        rejectReady(new Error(`Failed to spawn Bun REPL child: ${message}`));
      }
      const active = this.activeCell;
      if (active && active.child === child && !active.settled) {
        const interrupt = active.interrupt;
        active.finish({
          ok: false,
          error: interrupt ? interrupt.fallbackError : `REPL child process error: ${message}`,
          killChild: true,
          replResetReason: interrupt
            ? `${interrupt.exitResetReason} (REPL child process error: ${message})`
            : `REPL child process error: ${message}`,
        });
      }
    });

    child.on("exit", (code, signal) => {
      if (child.pid) liveChildPids.delete(child.pid);
      const isCurrent = this.child === child;
      if (isCurrent) {
        this.stopMemoryWatch?.();
        this.stopMemoryWatch = undefined;
        this.child = undefined;
        this.readyPromise = undefined;
        this.syncedCatalog = undefined;
      }
      const reason = formatExitReason(code, signal, this.stderrTail);
      if (!readySettled) {
        readySettled = true;
        clearTimeout(startupTimer);
        rejectReady(new Error(`Bun REPL child exited before becoming ready (${reason})`));
      }
      const active = this.activeCell;
      if (active && active.child === child && !active.settled) {
        const interrupt = active.interrupt;
        active.finish({
          ok: false,
          error: interrupt ? interrupt.fallbackError : `REPL child process exited unexpectedly (${reason}).`,
          killChild: true,
          replResetReason: interrupt
            ? `${interrupt.exitResetReason} (REPL process exited: ${reason})`
            : `REPL process exited (${reason})`,
        });
      } else if (isCurrent) {
        if (child.pid) killProcessTreeSync(child.pid, "SIGKILL", true);
        if (!this.closed) this.onUnexpectedExit?.(`REPL process exited (${reason})`);
      }
    });

    return { child, ready };
  }

  _handleChildMessage(child, msg, checkMemoryWarning: ReturnType<typeof createMemoryWarningTracker>) {
    const active = this.activeCell;
    if (!active || active.child !== child || active.cellId !== msg.cellId || active.settled) return;

    if (msg.type === "output") {
      active.outputs.push(msg.item);
      return;
    }

    if (msg.type === "host_call") {
      void this._dispatchHostCall(active, msg);
      return;
    }

    if (msg.type === "done") {
      const reason = memoryLimitReason(msg.rssBytes, this.maxMemoryMiB);
      if (reason) this._resetForMemory(child, reason);
      else {
        const memoryWarning = checkMemoryWarning(msg.rssBytes, active.memoryWarningRatio);
        if (active.interrupt !== undefined) {
          active.finish({ ok: false, error: active.interrupt.preservedError, memoryWarning });
        } else {
          active.finish({
            ok: msg.ok,
            error: msg.error,
            rawError: msg.rawError,
            errorCappedLines: msg.errorCappedLines,
            errorTruncated: msg.errorTruncated,
            memoryWarning,
          });
        }
      }
    }
  }

  _resetForMemory(child, reason) {
    if (this.child !== child || this.closed) return;
    const active = this.activeCell;
    if (active && active.child === child && !active.settled) {
      active.finish({ ok: false, error: reason, killChild: true, replResetReason: reason });
    } else {
      this._killChild(child, "SIGKILL");
      this.onUnexpectedExit?.(reason);
    }
  }

  async _dispatchHostCall(active, msg) {
    const bridge = active.toolBridge;
    const reply = (payload) => {
      if (active.settled || this.activeCell !== active) return;
      const base = {
        type: "host_result",
        cellId: msg.cellId,
        callId: msg.callId,
        ...payload,
      };
      sendIpcWithJsonFallback(active.child, base, () => ({
        ...base,
        ...(payload.ok ? { value: jsonClone(payload.value) } : {}),
      }));
    };

    if (!bridge) {
      reply({ ok: false, error: "No tool bridge is attached to this REPL cell." });
      return;
    }

    try {
      let value;
      if (msg.kind === "tool") {
        value = await bridge.callTool(msg.name ?? "", msg.args);
      } else {
        throw new Error(`Unknown host_call kind: ${String(msg.kind)}`);
      }
      reply({ ok: true, value });
    } catch (error) {
      reply({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  async execute(code: unknown, options: BunReplExecuteOptions = {}) {
    const id = options.id || randomUUID();
    const startedAt = new Date().toISOString();

    if (this.closed) {
      return {
        content: "REPL runtime is closed.",
        details: { id, calls: [], aborted: false, timedOut: false, truncated: false, error: "closed" },
        isError: true,
      };
    }

    if (this.executing || this.activeCell) {
      return {
        content:
          "REPL is busy executing another cell. Wait for the current cell to finish before calling codemode again.",
        details: {
          id,
          calls: options.calls ?? [],
          aborted: false,
          timedOut: false,
          truncated: false,
          busy: true,
          error: "REPL is busy executing another cell.",
        },
        isError: true,
      };
    }

    const source = String(code ?? "");
    const maxViewChars = options.maxViewChars === undefined ? this.maxViewChars : resolveMaxViewChars(options.maxViewChars);
    const maxLineChars = options.maxLineChars === undefined ? this.maxLineChars : resolveMaxLineChars(options.maxLineChars);
    const memoryWarningRatio =
      options.memoryWarningRatio === undefined
        ? this.memoryWarningRatio
        : resolveMemoryWarningRatio(options.memoryWarningRatio, "opencode-repl-mode memoryWarningRatio");
    const timeoutSeconds =
      typeof options.timeout === "number" && Number.isFinite(options.timeout) && options.timeout > 0
        ? options.timeout
        : this.defaultTimeout;
    const timeoutMs =
      typeof timeoutSeconds === "number" && Number.isFinite(timeoutSeconds) && timeoutSeconds > 0
        ? Math.min(Math.max(1, Math.round(timeoutSeconds * 1000)), MAX_TIMER_MS)
        : null;

    if (options.signal?.aborted) {
      return {
        content: "REPL cell execution aborted.",
        details: { id, calls: options.calls ?? [], aborted: true, timedOut: false, truncated: false },
        isError: true,
      };
    }

    this.executing = true;
    let child;
    let ready;
    try {
      ({ child, ready } = this._ensureChild());
      await ready;
    } catch (error) {
      this.executing = false;
      const msg = error instanceof Error ? error.message : String(error);
      return {
        content: msg,
        details: { id, calls: options.calls ?? [], aborted: false, timedOut: false, truncated: false, error: msg },
        isError: true,
      };
    }

    if (options.signal?.aborted) {
      this.executing = false;
      return {
        content: "REPL cell execution aborted.",
        details: { id, calls: options.calls ?? [], aborted: true, timedOut: false, truncated: false },
        isError: true,
      };
    }

    const cellId = ++this.cellSeq;
    const filename = `bun-repl-cell-${cellId}.mjs`;

    return new Promise((resolveExecute) => {
      let timer;
      let killTimer;
      // Ask the child to reject the pending cell (keeps state); kill it if synchronous code ignores the request.
      const startInterrupt = (preservedError, fallbackError, fallbackResetReason, exitResetReason) => {
        if (active.settled || active.interrupt !== undefined) return;
        active.interrupt = { preservedError, fallbackError, exitResetReason };
        if (timer !== undefined) clearTimeout(timer);
        options.toolBridge?.cancelAll?.();
        const escalate = () =>
          active.finish({ ok: false, error: fallbackError, killChild: true, replResetReason: fallbackResetReason });
        if (!child.connected) return escalate();
        try {
          child.send({ type: "cancel", cellId, error: preservedError });
        } catch {
          return escalate();
        }
        killTimer = setTimeout(escalate, INTERRUPT_GRACE_MS);
        killTimer.unref?.();
      };
      const onAbort = () => {
        active.aborted = true;
        startInterrupt(
          "REPL cell execution aborted; partial effects may remain, and existing REPL state was preserved.",
          "REPL cell execution aborted.",
          "execution aborted",
          "execution aborted",
        );
      };

      const active = {
        cellId,
        child,
        outputs: [],
        toolBridge: options.toolBridge,
        memoryWarningRatio,
        settled: false,
        aborted: false,
        timedOut: false,
        interrupt: undefined,
        finish: ({ ok, error, rawError, errorCappedLines, errorTruncated, killChild, replResetReason, memoryWarning }: ActiveCellFinishParams) => {
          if (active.settled) return;
          active.settled = true;
          if (timer !== undefined) clearTimeout(timer);
          if (killTimer !== undefined) clearTimeout(killTimer);
          options.signal?.removeEventListener("abort", onAbort);
          options.toolBridge?.cancelAll?.();
          if (this.activeCell === active) this.activeCell = undefined;
          this.executing = false;
          if (killChild) this._killChild(child, "SIGKILL");

          const { text: rawText, hasText } = renderTextOutputs(active.outputs);
          const capturedImages = active.outputs.filter((item) => item.type === "image").map((item) => item.captured);
          const finalizedImages =
            capturedImages.length > 0
              ? finalizeCapturedImages(capturedImages, { outputDir: this.outputDir })
              : { blocks: [], notes: [], savedPaths: [], imageCount: 0 };

          const {
            outputText,
            errorText,
            truncated: anyTruncated,
            fullOutputPath,
          } = formatCellTextView(
            rawText,
            !ok && error ? error : "",
            this.outputDir,
            maxViewChars,
            maxLineChars,
            !ok && error
              ? {
                  spillError: rawError,
                  preCappedErrorLines: errorCappedLines,
                  preTruncatedError: errorTruncated,
                }
              : undefined,
          );
          if (fullOutputPath || finalizedImages.savedPaths.length > 0) {
            try {
              this.onOutputWritten?.();
            } catch {
              /* Best-effort cleanup trigger must not break cell result rendering. */
            }
          }
          let combinedText = outputText;
          if (finalizedImages.notes.length > 0) {
            combinedText = appendTextSection(combinedText, finalizedImages.notes.join("\n"));
          }
          if (errorText) {
            combinedText = appendTextSection(combinedText, errorText);
          }
          if (replResetReason) {
            combinedText = appendTextSection(
              combinedText,
              `\n${buildReplResetNote(replResetReason)}`,
            );
          }
          if (!combinedText && finalizedImages.blocks.length === 0) {
            combinedText = ok ? "(no output)" : "(error)";
          }

          let content;
          if (finalizedImages.blocks.length > 0) {
            content = [];
            if (combinedText) content.push({ type: "text", text: combinedText });
            content.push(...finalizedImages.blocks);
          } else {
            content = combinedText;
          }

          const details = {
            id,
            calls: options.calls ?? [],
            aborted: active.aborted,
            timedOut: active.timedOut,
            truncated: anyTruncated,
            ...(fullOutputPath ? { fullOutputPath } : {}),
            ...(!ok && error ? { error } : {}),
            ...(replResetReason ? { replReset: true, replResetReason } : {}),
            ...(!replResetReason && memoryWarning ? { memoryWarning } : {}),
            ...(finalizedImages.imageCount > 0 ? { imageCount: finalizedImages.imageCount } : {}),
            ...(finalizedImages.savedPaths.length > 0 ? { savedImages: finalizedImages.savedPaths } : {}),
          };

          this._recordCell({
            id,
            status: active.timedOut ? "timed_out" : active.aborted ? "aborted" : ok ? "completed" : "error",
            startedAt,
            finishedAt: new Date().toISOString(),
            timeout_seconds: timeoutSeconds,
            full_output_path: fullOutputPath ?? null,
            aborted: active.aborted,
            timedOut: active.timedOut,
            code_length: source.length,
            has_text: hasText,
            ...(finalizedImages.imageCount > 0 ? { image_count: finalizedImages.imageCount } : {}),
          });

          resolveExecute({
            content,
            details,
            isError: !ok,
          });
        },
      };

      this.activeCell = active;
      options.signal?.addEventListener("abort", onAbort, { once: true });

      if (timeoutMs !== null) {
        timer = setTimeout(() => {
          if (active.settled) return;
          active.timedOut = true;
          const timeoutLabel = formatTimeoutSeconds(timeoutSeconds);
          startInterrupt(
            `REPL cell timed out after ${timeoutLabel}; partial effects may remain, and existing REPL state was preserved.`,
            `REPL cell timed out after ${timeoutLabel}.`,
            `timed out after ${timeoutLabel} (REPL did not respond to interrupt)`,
            `timed out after ${timeoutLabel}`,
          );
        }, timeoutMs);
        timer.unref?.();
      }

      const bridge = options.toolBridge;
      let catalogPayload;
      if (bridge) {
        const nextIdentifiers = bridge.toolIdentifiers ?? [];
        const nextEntries = bridge.childEntries ?? [];
        const unchanged =
          this.syncedCatalog &&
          this.syncedCatalog.toolIdentifiers === nextIdentifiers &&
          this.syncedCatalog.entries === nextEntries;
        if (!unchanged) {
          this.syncedCatalog = { toolIdentifiers: nextIdentifiers, entries: nextEntries };
          catalogPayload = { toolIdentifiers: nextIdentifiers, entries: nextEntries };
        }
      }

      try {
        child.send({
          type: "eval",
          cellId,
          code: source,
          filename,
          hasBridge: Boolean(bridge),
          maxLineChars: maxLineChars > 0 && maxLineChars < maxViewChars ? maxLineChars : 0,
          ...(catalogPayload ? { catalog: catalogPayload } : {}),
        });
      } catch (error) {
        active.finish({
          ok: false,
          error: `Failed to send code to Bun REPL child: ${error instanceof Error ? error.message : String(error)}`,
          killChild: true,
          replResetReason: "IPC write failed",
        });
      }
    });
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    const active = this.activeCell;
    if (active && !active.settled) {
      active.aborted = true;
      active.finish({
        ok: false,
        error: "REPL closed.",
        killChild: true,
      });
    }
    const child = this.child;
    if (child) {
      this.child = undefined;
      this.readyPromise = undefined;
      this.syncedCatalog = undefined;
      if (child.connected) {
        try {
          child.send({ type: "close" });
        } catch {
          /* ignore */
        }
      }
      await new Promise<void>((resolveClose) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolveClose();
          return;
        }
        const killTimer = setTimeout(() => {
          this._killChild(child, "SIGKILL");
          resolveClose();
        }, 1000);
        killTimer.unref?.();
        child.once("exit", () => {
          clearTimeout(killTimer);
          resolveClose();
        });
      });
      if (child.pid) liveChildPids.delete(child.pid);
    }
    for (const dir of this.ownedDirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
    this.ownedDirs.length = 0;
  }
}
