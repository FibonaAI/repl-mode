import { homedir } from "node:os";
import type { Plugin } from "@opencode/plugin";
import { join, resolve } from "node:path";
import {
  buildReplToolCatalogSync,
  createReplToolBridge,
  initEffectSchema,
} from "./bridge.ts";
import {
  BunReplRuntime,
  DEFAULT_CELL_TIMEOUT_SECONDS,
  ensureReplEnvDir,
  resolveMaxLineChars,
  resolveMaxViewChars,
} from "./bun-repl.ts";
import { createOutputDirLease, type OutputDirLease, scheduleOutputCleanup } from "./shared/output-cleanup.ts";
import {
  buildCodemodeDescription,
  buildReplMemoryWarningNotice,
  buildReplResetNotice,
  buildReplSystemPrompt,
  CODEMODE_TOOL_NAME,
  REPL_COMPACTION_NOTICE,
} from "./prompt.ts";
import { formatCellDescription } from "./shared/output-format.ts";
import { CELL_DESCRIPTION_OPTIONS } from "./shared/prompt-core.ts";
import { resolveMaxMemoryMiB, resolveMemoryWarningRatio } from "./shared/repl-memory.ts";

export { CODEMODE_TOOL_NAME };
export const REPL_DATA_DIR_NAME = "opencode-repl-mode";
export const DEFAULT_INLINE_BUDGET = 0;

/** OpenCode built-in file/shell tools removed in `mode: "pure"` (MCP, web, and plugin tools remain in `tools.*`). */
export const PURE_EXCLUDED_BUILTIN_TOOLS = new Set(["read", "edit", "patch", "write", "shell", "grep", "glob"]);
const MODES = new Set(["on", "only", "pure"]);
const TOOL_PROTOCOLS = new Set(["json", "freeform"]);

function getDefaultDataDir() {
  const xdgData = process.env.XDG_DATA_HOME?.trim();
  const base = xdgData ? resolve(xdgData) : join(homedir(), ".local", "share");
  return join(base, "opencode", REPL_DATA_DIR_NAME);
}

export function getDefaultReplEnvDir() {
  return join(getDefaultDataDir(), "env");
}

export function getDefaultReplOutputsRoot() {
  return join(getDefaultDataDir(), "outputs");
}

export function getDefaultReplOutputDir(sessionId) {
  const safeId = String(sessionId || "session").replace(/[^A-Za-z0-9_.-]/g, "_");
  return join(getDefaultReplOutputsRoot(), safeId);
}

function readChoice(value, allowed, fallback, key) {
  if (value === undefined || value === null) return fallback;
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : value;
  if (!allowed.has(normalized)) {
    throw new TypeError(`opencode-repl-mode ${key} must be one of ${[...allowed].map((v) => `"${v}"`).join(", ")}`);
  }
  return normalized;
}

export interface ReplModePluginOptions {
  mode?: unknown;
  toolProtocol?: unknown;
  maxMemoryMiB?: unknown;
  memoryWarningRatio?: unknown;
  maxViewChars?: unknown;
  maxLineChars?: unknown;
  allowPackageInstall?: unknown;
  defaultTimeout?: unknown;
  inlineBudget?: unknown;
  envDir?: unknown;
  outputDir?: unknown;
  cellsFile?: unknown;
  bunBin?: unknown;
  excludeTools?: unknown;
  keepTopLevelTools?: unknown;
}

export function normalizeOptions(
  defaults: ReplModePluginOptions = {},
  runtimeOptions: ReplModePluginOptions = {},
) {
  const merged = { ...defaults, ...(runtimeOptions && typeof runtimeOptions === "object" ? runtimeOptions : {}) };
  const mode = readChoice(merged.mode, MODES, "pure", "mode");
  const toolProtocol = readChoice(merged.toolProtocol, TOOL_PROTOCOLS, "json", "toolProtocol");
  const maxMemoryMiB = resolveMaxMemoryMiB(merged.maxMemoryMiB, "opencode-repl-mode maxMemoryMiB");
  const memoryWarningRatio = resolveMemoryWarningRatio(merged.memoryWarningRatio, "opencode-repl-mode memoryWarningRatio");
  const maxViewChars = resolveMaxViewChars(merged.maxViewChars);
  const maxLineChars = resolveMaxLineChars(merged.maxLineChars);
  const allowPackageInstall = Boolean(merged.allowPackageInstall);
  const parsedTimeout = Number(merged.defaultTimeout);
  const defaultTimeout =
    Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : DEFAULT_CELL_TIMEOUT_SECONDS;
  const parsedBudget = Number(merged.inlineBudget);
  const inlineBudget =
    merged.inlineBudget !== undefined && merged.inlineBudget !== null && Number.isFinite(parsedBudget) && parsedBudget >= 0
      ? parsedBudget
      : DEFAULT_INLINE_BUDGET;
  const envDir = allowPackageInstall
    ? (typeof merged.envDir === "string" && merged.envDir.trim()
        ? resolve(merged.envDir.trim())
        : getDefaultReplEnvDir())
    : undefined;
  const outputDir =
    typeof merged.outputDir === "string" && merged.outputDir.trim() ? resolve(merged.outputDir.trim()) : undefined;
  const cellsFile =
    typeof merged.cellsFile === "string" && merged.cellsFile.trim() ? resolve(merged.cellsFile.trim()) : undefined;
  const bunBin =
    typeof merged.bunBin === "string" && merged.bunBin.trim() ? merged.bunBin.trim() : undefined;
  const excludeTools = new Set(
    Array.isArray(merged.excludeTools)
      ? merged.excludeTools.filter((name) => typeof name === "string" && name.trim()).map((name) => name.trim())
      : [],
  );
  const keepTopLevelTools = new Set(
    Array.isArray(merged.keepTopLevelTools)
      ? merged.keepTopLevelTools.filter((name) => typeof name === "string" && name.trim()).map((name) => name.trim())
      : [],
  );
  return {
    mode,
    toolProtocol,
    maxMemoryMiB,
    memoryWarningRatio,
    maxViewChars,
    maxLineChars,
    allowPackageInstall,
    defaultTimeout,
    inlineBudget,
    envDir,
    outputDir,
    cellsFile,
    bunBin,
    excludeTools,
    keepTopLevelTools,
  };
}

function isBuiltInCodeModeText(text) {
  return (
    typeof text === "string" &&
    (text.startsWith("# Code Mode\n") ||
      text === "# Code Mode" ||
      text.startsWith("No Code Mode tools are currently available."))
  );
}

export function extractNamespaceDescriptions(codeModeText) {
  const map = new Map();
  if (typeof codeModeText !== "string" || !codeModeText) return map;
  for (const line of codeModeText.split("\n")) {
    const match = line.match(/^- ([A-Za-z0-9_.-]+)(?: \([^)]+\))? \/\/ (.+)$/);
    if (!match || match[1].startsWith("tools.")) continue;
    const desc = match[2].replace(/\s*\(more: search\)\s*$/, "").trim();
    if (desc) map.set(match[1], desc);
  }
  return map;
}

/**
 * Replace OpenCode's built-in `core/codemode` instructions in `input.system` with the REPL's
 * `# Code Mode` catalog section while preserving sibling instruction blocks bundled into the same
 * SystemPart (`core/skill-guidance`, `core/instructions` / AGENTS.md, `core/date`, `core/environment`,
 * and `core/temp-dir`). When `renderSection` returns empty text, `core/codemode` is removed.
 */
export function replaceBuiltInCodeModeInSystem(system, renderSection) {
  if (!Array.isArray(system)) return;
  const resolveSection = (rawCodeModeText) => {
    if (typeof renderSection === "function") {
      return renderSection(extractNamespaceDescriptions(rawCodeModeText)) || "";
    }
    return typeof renderSection === "string" ? renderSection : "";
  };

  let replaced = false;
  for (let i = system.length - 1; i >= 0; i -= 1) {
    const part = system[i];
    if (!part || typeof part !== "object") continue;

    const instructions = part.metadata?.experimental?.instructions;
    if (Array.isArray(instructions) && instructions.length > 0) {
      const idx = instructions.findIndex(
        (entry) => entry && (entry.key === "core/codemode" || isBuiltInCodeModeText(entry.text)),
      );
      if (idx !== -1) {
        const nextText = replaced ? "" : resolveSection(instructions[idx].text);
        replaced = true;
        const nextInstructions = [];
        for (let j = 0; j < instructions.length; j += 1) {
          const entry = instructions[j];
          if (!entry) continue;
          if (entry.key === "core/codemode" || isBuiltInCodeModeText(entry.text)) {
            if (j === idx && nextText) {
              nextInstructions.push({ ...entry, key: "core/codemode", text: nextText });
            }
          } else {
            nextInstructions.push(entry);
          }
        }
        if (nextInstructions.length === 0) {
          system.splice(i, 1);
        } else {
          part.metadata.experimental.instructions = nextInstructions;
          part.text = nextInstructions
            .map((entry) => (typeof entry.text === "string" ? entry.text : ""))
            .filter(Boolean)
            .join("\n\n");
        }
        continue;
      }
    }

    const text = typeof part.text === "string" ? part.text : "";
    if (!isBuiltInCodeModeText(text)) continue;

    const nextText = replaced ? "" : resolveSection(text);
    replaced = true;

    if (text.startsWith("No Code Mode tools are currently available.")) {
      const rest = text.replace(/^No Code Mode tools are currently available\.[^\n]*(?:\n\n|\n|$)/, "");
      const combined = [nextText, rest].filter((s) => s && s.trim()).join("\n\n");
      if (combined) {
        part.text = combined;
      } else {
        system.splice(i, 1);
      }
      continue;
    }

    if (nextText) {
      part.text = nextText;
    } else {
      system.splice(i, 1);
    }
  }

  if (!replaced) {
    const fallbackSection = resolveSection("");
    if (fallbackSection) {
      system.push({ type: "text", text: fallbackSection });
    }
  }
}

function messageHasPriorReplActivity(messages) {
  if (!Array.isArray(messages)) return false;
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    const content = msg.content;
    if (Array.isArray(content)) {
      for (const part of content) {
        if (
          part &&
          typeof part === "object" &&
          (part.type === "tool-call" || part.type === "tool-result") &&
          (part.toolName === CODEMODE_TOOL_NAME || part.name === CODEMODE_TOOL_NAME)
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

function findLastUserMessageIndex(messages) {
  if (!Array.isArray(messages)) return -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") return i;
  }
  return -1;
}

/**
 * Create an OpenCode v2 plugin replacing built-in stateless Code Mode (`execute`)
 * with a persistent, process-isolated Bun REPL (`codemode`).
 */
export function createReplModePlugin(defaultOptions: ReplModePluginOptions = {}): Plugin.Plugin {
  return {
    id: "opencode-repl-mode",
    async setup(ctx: Plugin.Context) {
      await initEffectSchema();

      const opts = normalizeOptions(defaultOptions, ctx?.options);
      const workspaceDir = resolve(ctx?.location?.directory || process.cwd());
      const resolvedBunBin = opts.bunBin || process.env.OPENCODE_REPL_BUN_BIN || process.execPath;

      if (opts.allowPackageInstall && opts.envDir) {
        ensureReplEnvDir(opts.envDir, resolvedBunBin);
        // Also expose REPL_ENV in host env so `tools.shell` commands using `"$REPL_ENV"` work seamlessly.
        process.env.REPL_ENV = opts.envDir;
      }

      /** @type {Map<string, { runtime?: BunReplRuntime, hasExecuted: boolean, pendingResetReason?: string, pendingMemoryWarning?: { rssMiB: number, limitMiB: number }, injectedNotices: Array<{ beforeIndex: number, kind: "reset" | "memory", text: string }> }>} */
      const CATALOG_TAG_PREFIX = "opencode-repl-mode:catalog:";
      const MAX_TRACKED_CATALOGS = 64;
      let catalogSeq = 0;
      const catalogsByTag = new Map();
      const catalogNamespaceDescriptions = new WeakMap();
      const sessions = new Map();
      let outputLease: OutputDirLease | undefined;
      let latestCatalog = null;
      let latestNamespaceDescriptions = new Map();

      function resolveCatalogFromTools(tools) {
        if (!tools || typeof tools !== "object") return latestCatalog;
        const cm = tools[CODEMODE_TOOL_NAME];
        if (!cm || typeof cm !== "object") return null;
        const schema = cm.input;
        const tag = schema && typeof schema === "object" ? schema.$comment : undefined;
        if (typeof tag === "string" && tag.startsWith(CATALOG_TAG_PREFIX)) {
          delete schema.$comment;
          return catalogsByTag.get(tag) ?? latestCatalog;
        }
        return latestCatalog;
      }

      function getSessionState(sessionId) {
        const key = String(sessionId || "default");
        let state = sessions.get(key);
        if (!state) {
          state = {
            runtime: undefined,
            hasExecuted: false,
            pendingResetReason: undefined,
            pendingMemoryWarning: undefined,
            injectedNotices: [],
          };
          sessions.set(key, state);
        }
        return state;
      }

      function triggerOutputsCleanup(currentSessionId, createLeaseIfMissing = false) {
        if (opts.outputDir) return;
        const outputsRoot = getDefaultReplOutputsRoot();
        const preserveDirs = new Set<string>();
        if (currentSessionId !== undefined && currentSessionId !== null) {
          preserveDirs.add(getDefaultReplOutputDir(String(currentSessionId || "default")));
        }
        for (const [key, state] of sessions) {
          preserveDirs.add(state.runtime?.outputDir ?? getDefaultReplOutputDir(key));
        }
        if (preserveDirs.size === 0) return;
        const resolvedRoot = resolve(outputsRoot);
        if (outputLease && outputLease.rootDir !== resolvedRoot) {
          outputLease.release();
          outputLease = undefined;
        }
        if (!outputLease) outputLease = createOutputDirLease(resolvedRoot);
        outputLease.update(preserveDirs, { createIfMissing: createLeaseIfMissing });
        void scheduleOutputCleanup(outputsRoot, { preserveDirs });
      }

      function ensureSessionRuntime(sessionId) {
        const key = String(sessionId || "default");
        const state = getSessionState(key);
        if (!state.runtime) {
          const sessionOutputDir = opts.outputDir ?? getDefaultReplOutputDir(key);
          state.runtime = new BunReplRuntime({
            cwd: workspaceDir,
            bunBin: resolvedBunBin,
            envDir: opts.allowPackageInstall ? opts.envDir : undefined,
            outputDir: sessionOutputDir,
            cellsFile: opts.cellsFile,
            defaultTimeout: opts.defaultTimeout,
            maxMemoryMiB: opts.maxMemoryMiB,
            memoryWarningRatio: opts.memoryWarningRatio,
            maxViewChars: opts.maxViewChars,
            maxLineChars: opts.maxLineChars,
            onUnexpectedExit(reason) {
              state.pendingResetReason = reason;
              state.pendingMemoryWarning = undefined;
            },
            onOutputWritten() {
              triggerOutputsCleanup(key, true);
            },
          });
          triggerOutputsCleanup(key, true);
        }
        return { state, runtime: state.runtime };
      }

      await ctx.tool.transform((editor) => {
        const bridgedTools = [];
        for (const tool of editor.list()) {
          if (!tool || !tool.id) continue;
          if (tool.id === CODEMODE_TOOL_NAME || tool.id === "execute") continue;
          if (opts.excludeTools.has(tool.id) || (opts.mode === "pure" && PURE_EXCLUDED_BUILTIN_TOOLS.has(tool.id))) {
            editor.remove(tool.id);
            continue;
          }

          // Tools flagged `codemode` are OpenCode's execute-only tools; they never sit at top level.
          const keepDirect =
            opts.mode === "on" ? !tool.options?.codemode : opts.keepTopLevelTools.has(tool.id);

          if (!keepDirect) {
            editor.remove(tool.id);
          }

          // Bridge all non-excluded tools into `tools.*` inside `codemode` (including `skill`, `subagent`, `question`).
          bridgedTools.push({
            ...tool,
            isDirectTopLevel: keepDirect,
          });
        }

        const catalog = buildReplToolCatalogSync(bridgedTools, {
          inlineBudget: opts.inlineBudget,
          mode: opts.mode,
        });
        const catalogTag = `${CATALOG_TAG_PREFIX}${++catalogSeq}`;
        catalogsByTag.set(catalogTag, catalog);
        if (catalogsByTag.size > MAX_TRACKED_CATALOGS) {
          const oldest = catalogsByTag.keys().next().value;
          if (oldest !== undefined) catalogsByTag.delete(oldest);
        }
        latestCatalog = catalog;

        editor.add({
          name: CODEMODE_TOOL_NAME,
          description: buildCodemodeDescription("", {
            hasCallableTools: catalog.entries.length > 0,
            maxViewChars: opts.maxViewChars,
          }),
          input: {
            type: "object",
            $comment: catalogTag,
            properties: {
              code: {
                type: "string",
                description: "JavaScript source to run in the persistent Bun REPL.",
              },
              description: { type: "string", ...CELL_DESCRIPTION_OPTIONS },
              timeout: {
                type: "number",
                exclusiveMinimum: 0,
                description: `Optional cell timeout in seconds (default ${opts.defaultTimeout}).`,
              },
            },
            required: ["code", "description"],
            additionalProperties: false,
          },
          // OpenCode uses raw-code calls only when the model's `capabilities.freeform` allows it; JSON otherwise.
          ...(opts.toolProtocol === "freeform" ? { freeform: { type: "text", field: "code" } } : {}),
          options: {
            codemode: false,
          },
          async execute(rawArgs, toolCtx) {
            const args = rawArgs as { code?: unknown; description?: unknown; timeout?: unknown } | undefined;
            const description = formatCellDescription(args?.description);
            const title = description || CODEMODE_TOOL_NAME;
            // OpenCode can pass raw JSON arguments to plugins without schema validation.
            function invalidInput(content: string) {
              return {
                content,
                metadata: {
                  title: `${title} (error)`,
                  truncated: false,
                  aborted: false,
                  timedOut: false,
                  busy: false,
                  isError: true,
                },
              };
            }
            if (typeof args?.code !== "string" || !args.code.trim()) {
              return invalidInput("Expected non-empty JavaScript source in `code`.");
            }
            if (!description) {
              return invalidInput("Expected a non-empty string in `description`.");
            }
            if (
              args.timeout !== undefined &&
              (typeof args.timeout !== "number" || !Number.isFinite(args.timeout) || args.timeout <= 0)
            ) {
              return invalidInput("Expected `timeout` to be a finite positive number of seconds.");
            }
            if (Object.keys(args).some((key) => key !== "code" && key !== "description" && key !== "timeout")) {
              return invalidInput("Only `code`, `description` and `timeout` are supported.");
            }
            if (description) await toolCtx?.progress?.({ title });
            const sessionId = toolCtx?.sessionID || "default";
            const { state, runtime } = ensureSessionRuntime(sessionId);
            // The REPL can die between two calls of the same turn, before any context hook runs.
            if (state.pendingResetReason && !runtime.isRunning) {
              const reason = state.pendingResetReason;
              state.pendingResetReason = undefined;
              state.pendingMemoryWarning = undefined;
              state.hasExecuted = true;
              return {
                content: `${buildReplResetNotice(reason)} This cell was not executed; previous in-memory bindings were cleared.`,
                metadata: {
                  title: `${title} (reset)`,
                  truncated: false,
                  aborted: false,
                  timedOut: false,
                  busy: false,
                  replReset: true,
                  replResetReason: reason,
                  isError: true,
                },
              };
            }
            const calls = [];
            const attachments = [];
            const cellController = new AbortController();
            const onOuterAbort = () => cellController.abort();
            if (toolCtx?.signal) {
              if (toolCtx.signal.aborted) cellController.abort();
              else toolCtx.signal.addEventListener("abort", onOuterAbort, { once: true });
            }

            const bridge = createReplToolBridge(catalog, toolCtx, {
              signal: cellController.signal,
              calls,
              attachments,
              permissionAssert: typeof ctx?.permission?.assert === "function" ? ctx.permission.assert : undefined,
              listMcpServers: typeof ctx?.mcp?.list === "function" ? ctx.mcp.list : undefined,
              namespaceDescriptions: catalogNamespaceDescriptions.get(catalog) ?? latestNamespaceDescriptions,
            });

            state.hasExecuted = true;
            state.pendingResetReason = undefined;

            try {
              const result = await runtime.execute(args.code, {
                id: toolCtx?.id,
                timeout: args.timeout,
                maxViewChars: opts.maxViewChars,
                maxLineChars: opts.maxLineChars,
                memoryWarningRatio: opts.memoryWarningRatio,
                signal: cellController.signal,
                toolBridge: bridge,
                calls,
              });
              const details = result.details || {};
              if (details.replReset) {
                state.pendingMemoryWarning = undefined;
              } else if (!details.busy) {
                state.pendingMemoryWarning = details.memoryWarning;
              }
              let finalContent = result.content;
              if (attachments.length > 0) {
                if (Array.isArray(finalContent)) {
                  finalContent = [...finalContent, ...attachments];
                } else {
                  finalContent = [
                    ...(typeof finalContent === "string" && finalContent ? [{ type: "text", text: finalContent }] : []),
                    ...attachments,
                  ];
                }
              }
              return {
                content: finalContent,
                metadata: {
                  title: details.timedOut
                    ? `${title} (timed out)`
                    : details.aborted
                      ? `${title} (aborted)`
                      : details.busy
                        ? `${title} (busy)`
                        : result.isError
                          ? `${title} (error)`
                          : title,
                  truncated: Boolean(details.truncated),
                  ...(details.fullOutputPath ? { outputPath: details.fullOutputPath } : {}),
                  ...(details.imageCount ? { imageCount: details.imageCount } : {}),
                  ...(details.replReset ? { replReset: true, replResetReason: details.replResetReason } : {}),
                  ...(calls.length > 0 ? { nestedCalls: calls.length } : {}),
                  aborted: Boolean(details.aborted),
                  timedOut: Boolean(details.timedOut),
                  busy: Boolean(details.busy),
                  isError: Boolean(result.isError),
                },
              };
            } finally {
              cellController.abort();
              toolCtx?.signal?.removeEventListener("abort", onOuterAbort);
            }
          },
        });
      });

      await ctx.session.hook("context", (input) => {
        if (!input || typeof input !== "object") return;

        // Completely suppress OpenCode's built-in stateless `execute` tool and resolve the catalog bound to this request's codemode tool.
        const activeCatalog = resolveCatalogFromTools(input.tools);
        if (input.tools && typeof input.tools === "object") {
          delete input.tools.execute;
        }
        if (Array.isArray(input.system)) {
          replaceBuiltInCodeModeInSystem(input.system, (nsDescs) => {
            if (nsDescs && nsDescs.size > 0) {
              const copied = new Map(nsDescs);
              latestNamespaceDescriptions = copied;
              if (activeCatalog) catalogNamespaceDescriptions.set(activeCatalog, copied);
            }
            return activeCatalog ? activeCatalog.renderCodeModeSection(nsDescs) : "";
          });
          input.system.push({
            type: "text",
            text: buildReplSystemPrompt({
              allowPackageInstall: opts.allowPackageInstall,
              maxMemoryMiB: opts.maxMemoryMiB,
            }),
          });
        }

        if (typeof input.sessionID === "string" && input.sessionID) {
          getSessionState(input.sessionID);
          triggerOutputsCleanup(input.sessionID);
        }

        // Prefix-cache-safe one-shot reset notice when re-entering a session with prior REPL history
        // or after an idle child process crash.
        if (Array.isArray(input.messages)) {
          const state = getSessionState(input.sessionID);
          const isFreshProcess = !state.runtime || !state.runtime.isRunning;

          // If conversation compacted/shrunk below an old notice anchor, drop stale anchors.
          state.injectedNotices = state.injectedNotices.filter((n) => n.beforeIndex <= input.messages.length);

          if (isFreshProcess) {
            state.pendingMemoryWarning = undefined;
            let reason = state.pendingResetReason;
            if (!reason && !state.hasExecuted && messageHasPriorReplActivity(input.messages)) {
              reason = "session resumed in a new OpenCode process";
            }
            if (reason) {
              const lastUserIdx = findLastUserMessageIndex(input.messages);
              const beforeIndex = lastUserIdx >= 0 ? lastUserIdx : input.messages.length;
              const alreadyAtIndex = state.injectedNotices.some(
                (n) => n.beforeIndex === beforeIndex && n.kind === "reset",
              );
              if (!alreadyAtIndex) {
                state.injectedNotices.push({
                  beforeIndex,
                  kind: "reset",
                  text: buildReplResetNotice(reason),
                });
              }
              state.pendingResetReason = undefined;
              // Prevent re-triggering on subsequent steps before the model invokes `codemode`.
              state.hasExecuted = true;
            }
          } else if (state.pendingMemoryWarning) {
            const warning = state.pendingMemoryWarning;
            state.pendingMemoryWarning = undefined;
            const beforeIndex = input.messages.length;
            const alreadyAtIndex = state.injectedNotices.some(
              (n) => n.beforeIndex === beforeIndex && n.kind === "memory",
            );
            if (!alreadyAtIndex) {
              state.injectedNotices.push({
                beforeIndex,
                kind: "memory",
                text: buildReplMemoryWarningNotice(warning.rssMiB, warning.limitMiB),
              });
            }
          }

          if (state.injectedNotices.length > 0) {
            const ordered = [...state.injectedNotices].sort((a, b) => a.beforeIndex - b.beforeIndex);
            let offset = 0;
            for (const notice of ordered) {
              const idx = Math.min(notice.beforeIndex + offset, input.messages.length);
              input.messages.splice(idx, 0, {
                role: "user",
                content: [{ type: "text", text: notice.text }],
              });
              offset += 1;
            }
          }
        }
      });

      await ctx.session.hook("compaction", (input) => {
        resolveCatalogFromTools(input?.tools);
        if (input?.sessionID) {
          const state = sessions.get(String(input.sessionID));
          if (state) state.injectedNotices = [];
        }
        if (Array.isArray(input?.system)) {
          input.system.push({
            type: "text",
            text: REPL_COMPACTION_NOTICE,
          });
        }
      });

      return async () => {
        const runtimes = [];
        for (const state of sessions.values()) {
          if (state.runtime) runtimes.push(state.runtime.close());
        }
        sessions.clear();
        await Promise.allSettled(runtimes);
        outputLease?.release();
        outputLease = undefined;
      };
    },
  };
}

export default createReplModePlugin();
