import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	convertToPng,
	formatDimensionNote,
	getAgentDir,
	resizeImage,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionFactory,
	type ExtensionToolContext,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { readFreeformTimeout, REPL_FREEFORM_SAMPLING } from "./freeform.ts";
import {
	createReplToolBridge,
	createReplToolCatalogCache,
	resolveReplToolCatalog,
	type ReplNestedCallRecord,
} from "./bridge.ts";
import {
	DEFAULT_CODEMODE_INLINE_BUDGET,
	getScriptReach,
	prepareReplLoadout,
	PURE_EXCLUDED_BUILTIN_TOOLS,
} from "./loadout.ts";
import { resolveMaxMemoryMiB } from "./repl-memory.ts";
import { DEFAULT_CELL_TIMEOUT_SECONDS, NodeReplRuntime } from "./node-repl.ts";
import {
	buildCodemodeDescription,
	buildReplPromptGuidelines,
	buildReplResetNotice,
	CODEMODE_TOOL_NAME,
	REPL_COMPACTION_NOTICE,
	REPL_PROMPT_SNIPPET,
	REPL_RESET_MESSAGE_TYPE,
	type ReplMode,
} from "./prompt.ts";
import { replRenderers } from "./renderer.ts";

export { CODEMODE_TOOL_NAME };
export const REPL_DATA_DIR_NAME = "pi-repl-mode";
export const REPL_TOOL_PROTOCOL_FLAG = "repl-tool-protocol";
export const REPL_MODE_FLAG = "repl-mode";
export const ALLOW_PACKAGE_INSTALL_FLAG = "repl-package-install";
export const DEFAULT_REPL_MODE: ReplMode = "pure";
const RELOAD_HANDOFF_KEY = Symbol.for("pi-repl-mode.reload-handoff");
const RELOAD_HANDOFF_TTL_MS = 10_000;
const RUNTIME_SOURCE_PATHS = [
	fileURLToPath(new URL("./node-repl.ts", import.meta.url)),
	fileURLToPath(new URL("./node-repl-child.mjs", import.meta.url)),
	fileURLToPath(new URL("./repl-memory.ts", import.meta.url)),
	fileURLToPath(new URL("./images.ts", import.meta.url)),
];

interface AliveCompactionSummary {
	timestamp: number;
	summary: string;
}

interface ReloadHandoffEntry {
	runtime: NodeReplRuntime;
	cwd: string;
	envDir: string | undefined;
	outputDir: string;
	defaultTimeout: number;
	fingerprint: string;
	aliveCompactionSummary: AliveCompactionSummary | undefined;
	timer: ReturnType<typeof setTimeout>;
}

function getReloadHandoffMap(): Map<string, ReloadHandoffEntry> {
	const store = globalThis as Record<symbol, Map<string, ReloadHandoffEntry> | undefined>;
	let map = store[RELOAD_HANDOFF_KEY];
	if (!map) {
		map = new Map();
		store[RELOAD_HANDOFF_KEY] = map;
	}
	return map;
}

function getRuntimeFingerprint(): string {
	return RUNTIME_SOURCE_PATHS.map((filePath) => {
		try {
			const stat = statSync(filePath);
			return `${stat.mtimeMs}:${stat.size}`;
		} catch {
			return "missing";
		}
	}).join("|");
}

function takeReloadHandoff(sessionId: string): ReloadHandoffEntry | undefined {
	const map = getReloadHandoffMap();
	const entry = map.get(sessionId);
	if (!entry) return undefined;
	clearTimeout(entry.timer);
	map.delete(sessionId);
	return entry;
}

export function getDefaultReplEnvDir(): string {
	return join(getAgentDir(), REPL_DATA_DIR_NAME, "env");
}

export function getDefaultReplOutputDir(sessionId: string): string {
	return join(getAgentDir(), REPL_DATA_DIR_NAME, "outputs", sessionId || "session");
}

export interface ReplModeExtensionOptions {
	/** Optional override for REPL mode (`"on"` | `"only"` | `"pure"`). Omit to follow `--repl-mode` / `replMode.mode` (default `"pure"`). */
	mode?: ReplMode;
	/** Wire protocol for codemode (default JSON; freeform requires a grammar-capable provider). */
	toolProtocol?: "json" | "freeform";
	/** Optional override for nested tool catalog inline token budget (default 3000). */
	inlineBudget?: number;
	/** Default cell timeout in seconds (default 300). */
	defaultTimeout?: number;
	/** Resident memory budget for the Node.js REPL child process (MiB). */
	maxMemoryMiB?: number;
	/**
	 * Enable persistent `$REPL_ENV` initialization, `$REPL_ENV`-first module resolution,
	 * and package-install guidance in the prompt (default `false`).
	 * Can also be enabled via `--repl-package-install` or `settings.json` (`replMode.allowPackageInstall`).
	 */
	allowPackageInstall?: boolean;
	/** Optional persistent directory for `$REPL_ENV` npm installs when `allowPackageInstall` is enabled (defaults to `<agentDir>/pi-repl-mode/env`). */
	envDir?: string;
	/** Optional directory for truncated output and saved image spills. */
	outputDir?: string;
}

export interface ReplModeSettings {
	mode?: unknown;
	toolProtocol?: unknown;
	inlineBudget?: unknown;
	defaultTimeout?: unknown;
	maxMemoryMiB?: unknown;
	allowPackageInstall?: unknown;
	envDir?: unknown;
	outputDir?: unknown;
}

function parseReplMode(value: unknown): ReplMode | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.trim().toLowerCase();
	if (normalized === "only" || normalized === "on" || normalized === "pure") return normalized;
	return undefined;
}

function sessionStartReasonLabel(reason: string): string {
	switch (reason) {
		case "resume":
			return "session resumed";
		case "fork":
			return "session forked";
		case "reload":
			return "extensions reloaded";
		case "new":
			return "new session started";
		default:
			return "new Pi process started";
	}
}

function entryTouchesReplState(entry: SessionEntry, ignoreSummaryEntryId?: string): boolean {
	if (entry.type === "compaction") return true;
	if (entry.type === "branch_summary") return entry.id !== ignoreSummaryEntryId;
	if (entry.type !== "message") return false;
	const msg = entry.message as {
		role?: string;
		toolName?: string;
		content?: Array<{ type?: string; name?: string }>;
	};
	if (msg.role === "toolResult" && msg.toolName === CODEMODE_TOOL_NAME) return true;
	if (
		msg.role === "assistant" &&
		Array.isArray(msg.content) &&
		msg.content.some((block) => block?.type === "toolCall" && block.name === CODEMODE_TOOL_NAME)
	) {
		return true;
	}
	return false;
}

/**
 * Determine whether switching from `oldLeafId` to `newLeafId` crosses any
 * `codemode` execution (or compaction / prior branch summary) on either side
 * of their lowest common ancestor. Fails safe (`true`) if paths are unavailable.
 */
function treeSwitchChangesReplState(
	ctx: ExtensionContext,
	oldLeafId: string | null,
	newLeafId: string | null,
	currentSummaryEntryId?: string,
): boolean {
	if (oldLeafId === newLeafId) return false;
	const getBranch = ctx.sessionManager.getBranch?.bind(ctx.sessionManager);
	if (!getBranch) return true;

	const oldBranch = oldLeafId ? getBranch(oldLeafId) : [];
	const newBranch = newLeafId ? getBranch(newLeafId) : [];
	if ((oldLeafId && oldBranch.length === 0) || (newLeafId && newBranch.length === 0)) {
		return true;
	}

	let common = 0;
	while (common < oldBranch.length && common < newBranch.length && oldBranch[common]?.id === newBranch[common]?.id) {
		common++;
	}

	for (let i = common; i < oldBranch.length; i++) {
		const entry = oldBranch[i];
		if (entry && entryTouchesReplState(entry)) return true;
	}
	for (let i = common; i < newBranch.length; i++) {
		const entry = newBranch[i];
		if (entry && entryTouchesReplState(entry, currentSummaryEntryId)) return true;
	}
	return false;
}

function branchNeedsReplResetNotice(entries: readonly SessionEntry[]): boolean {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (!entry) continue;
		if (entry.type === "custom_message" && entry.customType === REPL_RESET_MESSAGE_TYPE) return false;
		if (entry.type === "compaction" || entry.type === "branch_summary") return true;
		if (entry.type === "message") {
			const msg = entry.message as {
				role?: string;
				toolName?: string;
				details?: { replReset?: boolean };
				content?: Array<{ type?: string; name?: string }>;
			};
			if (msg.role === "toolResult" && msg.toolName === CODEMODE_TOOL_NAME) {
				return msg.details?.replReset !== true;
			}
			if (
				msg.role === "assistant" &&
				Array.isArray(msg.content) &&
				msg.content.some((block) => block?.type === "toolCall" && block.name === CODEMODE_TOOL_NAME)
			) {
				return true;
			}
		}
	}
	return false;
}

/**
 * Drop-in replacement for Pi's built-in QuickJS `codemode` extension (`builtin:codemode`).
 * Registers `codemode` directly via Pi's public `pi.registerTool()` API with `prepareLoadout`,
 * `reachesTools`, independent `replMode` settings / `--repl-mode` CLI flag, and TUI renderers
 * backed by a persistent, process-isolated standard Node.js REPL.
 */
export function createReplModeExtension(options: ReplModeExtensionOptions = {}): ExtensionFactory {
	return (pi: ExtensionAPI) => {
		let runtime: NodeReplRuntime | undefined;
		let runtimeCwd: string | undefined;
		let appliedReplEnv: string | undefined;
		let idleExitNoticePending = false;
		let pendingResetReason: string | undefined = "new Pi process started";
		let resetNoticeSentForCurrentState = false;
		let aliveCompactionSummary: AliveCompactionSummary | undefined;
		const toolCatalogCache = createReplToolCatalogCache();

		pi.registerFlag(REPL_MODE_FLAG, {
			description: 'REPL mode: "on", "only", or "pure" (default)',
			type: "string",
		});

		pi.registerFlag(REPL_TOOL_PROTOCOL_FLAG, {
			description: 'Codemode tool protocol: "json" (default) or "freeform"',
			type: "string",
		});

		pi.registerFlag(ALLOW_PACKAGE_INSTALL_FLAG, {
			description: "Enable persistent $REPL_ENV package installs for the Node.js REPL",
			type: "boolean",
			default: false,
		});

		function getReplModeSettings(): ReplModeSettings | undefined {
			try {
				const settings = pi.getSettings() as { replMode?: ReplModeSettings };
				return settings?.replMode;
			} catch {
				return undefined;
			}
		}

		function isPackageInstallAllowed(): boolean {
			if (options.allowPackageInstall !== undefined) return options.allowPackageInstall;
			try {
				if (pi.getFlag(ALLOW_PACKAGE_INSTALL_FLAG) === true) return true;
			} catch {
				/* Flag store unavailable before runner initialization. */
			}
			return getReplModeSettings()?.allowPackageInstall === true;
		}

		function ensureReplEnv(): string {
			const settingsEnvDir = getReplModeSettings()?.envDir;
			const configuredSettingsEnv = typeof settingsEnvDir === "string" ? settingsEnvDir.trim() : "";
			const envDir = resolve(
				options.envDir?.trim() || configuredSettingsEnv || process.env.REPL_ENV?.trim() || getDefaultReplEnvDir(),
			);
			mkdirSync(envDir, { recursive: true });
			const envPkg = join(envDir, "package.json");
			if (!existsSync(envPkg)) writeFileSync(envPkg, '{"private":true}\n');
			if (!process.env.REPL_ENV) {
				process.env.REPL_ENV = envDir;
				appliedReplEnv = envDir;
			}
			return envDir;
		}

		function clearAppliedReplEnv(): void {
			if (appliedReplEnv !== undefined && process.env.REPL_ENV === appliedReplEnv) {
				delete process.env.REPL_ENV;
			}
			appliedReplEnv = undefined;
		}

		function resolveActiveEnvDir(): string | undefined {
			if (!isPackageInstallAllowed()) {
				clearAppliedReplEnv();
				return undefined;
			}
			return ensureReplEnv();
		}

		function resolveSessionId(ctx: ExtensionContext): string {
			return ctx.sessionManager.getSessionId?.() || "session";
		}

		function resolveOutputDir(ctx: ExtensionContext): string {
			const settingsOutputDir = getReplModeSettings()?.outputDir;
			const configuredSettingsOutputDir = typeof settingsOutputDir === "string" ? settingsOutputDir.trim() : "";
			const configured = options.outputDir?.trim() || configuredSettingsOutputDir;
			if (configured) return resolve(configured);
			return resolve(getDefaultReplOutputDir(resolveSessionId(ctx)));
		}

		function handleUnexpectedExit(reason: string): void {
			pendingResetReason = reason;
			idleExitNoticePending = true;
			aliveCompactionSummary = undefined;
			resetNoticeSentForCurrentState = false;
		}

		function closeRuntime(resetReason?: string): void {
			if (resetReason) {
				pendingResetReason = resetReason;
				resetNoticeSentForCurrentState = false;
			}
			if (!runtime) return;
			const current = runtime;
			runtime = undefined;
			runtimeCwd = undefined;
			current.close();
		}

		function ensureRuntime(ctx: ExtensionToolContext): NodeReplRuntime {
			const targetCwd = resolve(ctx.cwd || process.cwd());
			const targetEnvDir = resolveActiveEnvDir();
			if (runtime && !runtime.closed && runtimeCwd === targetCwd && runtime.envDir === targetEnvDir) return runtime;
			const hadPrior = Boolean(runtime);
			const resetReason = hadPrior
				? runtimeCwd !== targetCwd
					? "working directory changed"
					: "REPL environment configuration changed"
				: undefined;
			closeRuntime(resetReason);
			runtimeCwd = targetCwd;
			runtime = new NodeReplRuntime({
				cwd: targetCwd,
				envDir: targetEnvDir,
				outputDir: resolveOutputDir(ctx),
				defaultTimeout: getEffectiveDefaultTimeout(),
				maxMemoryMiB: getEffectiveMaxMemoryMiB(),
				onUnexpectedExit: handleUnexpectedExit,
			});
			return runtime;
		}

		function formatTimeoutDescription(): string {
			return `Optional cell timeout in seconds (default ${getEffectiveDefaultTimeout()}).`;
		}

		function getStringFlag(name: string): string | undefined {
			try {
				const raw = pi.getFlag(name);
				if (typeof raw === "string" && raw.trim().length > 0) return raw.trim();
			} catch {
				/* Flag store unavailable before runner initialization. */
			}
			return undefined;
		}

		function useFreeform(): boolean {
			const protocol = options.toolProtocol ?? getStringFlag(REPL_TOOL_PROTOCOL_FLAG) ?? getReplModeSettings()?.toolProtocol ?? "json";
			if (protocol !== "json" && protocol !== "freeform") throw new Error('Invalid repl tool protocol: expected "json" or "freeform".');
			return protocol === "freeform";
		}

		function getEffectiveMode(): ReplMode {
			if (options.mode !== undefined) return options.mode;
			const flagMode = parseReplMode(getStringFlag(REPL_MODE_FLAG));
			if (flagMode) return flagMode;
			const settingMode = parseReplMode(getReplModeSettings()?.mode);
			if (settingMode) return settingMode;
			return DEFAULT_REPL_MODE;
		}

		function getEffectiveInlineBudget(): number {
			if (options.inlineBudget !== undefined) return options.inlineBudget;
			const replBudget = getReplModeSettings()?.inlineBudget;
			if (typeof replBudget === "number" && Number.isFinite(replBudget) && replBudget >= 0) return replBudget;
			return DEFAULT_CODEMODE_INLINE_BUDGET;
		}

		function getEffectiveMaxMemoryMiB(): number {
			return resolveMaxMemoryMiB(options.maxMemoryMiB ?? getReplModeSettings()?.maxMemoryMiB);
		}

		function getEffectiveDefaultTimeout(): number {
			if (typeof options.defaultTimeout === "number" && Number.isFinite(options.defaultTimeout) && options.defaultTimeout > 0) {
				return options.defaultTimeout;
			}
			const settingTimeout = getReplModeSettings()?.defaultTimeout;
			if (typeof settingTimeout === "number" && Number.isFinite(settingTimeout) && settingTimeout > 0) {
				return settingTimeout;
			}
			return DEFAULT_CELL_TIMEOUT_SECONDS;
		}

		const codemodeParameters = Type.Object(
			{
				code: Type.String({
					description: "JavaScript source to run in the persistent Node.js REPL.",
				}),
				timeout: Type.Optional(
					Type.Number({
						exclusiveMinimum: 0,
						description: formatTimeoutDescription(),
					}),
				),
			},
			{ additionalProperties: false },
		);

		function syncTimeoutSchemaDescription(): void {
			const timeoutProp = codemodeParameters.properties.timeout as { description?: string };
			timeoutProp.description = formatTimeoutDescription();
		}

		pi.registerTool({
			name: CODEMODE_TOOL_NAME,
			label: CODEMODE_TOOL_NAME,
			exposure: "model-only",
			executionMode: "sequential",
			description: buildCodemodeDescription(),
			promptSnippet: REPL_PROMPT_SNIPPET,
			get promptGuidelines() {
				return buildReplPromptGuidelines({
					allowPackageInstall: isPackageInstallAllowed(),
				});
			},
			get constrainedSampling() {
				return useFreeform() ? REPL_FREEFORM_SAMPLING : undefined;
			},
			parameters: codemodeParameters,
			prepareLoadout(loadout) {
				syncTimeoutSchemaDescription();
				return prepareReplLoadout(loadout, {
					freeform: useFreeform(),
					mode: getEffectiveMode(),
					inlineBudget: getEffectiveInlineBudget(),
				});
			},
			reachesTools(input) {
				return getScriptReach((input as { code?: unknown } | null | undefined)?.code);
			},
			async execute(toolCallId, params, signal, onUpdate, ctx) {
				// A child can die between two tool calls in the same agent turn, with no before_agent_start.
				if (idleExitNoticePending && pendingResetReason) {
					const reason = pendingResetReason;
					idleExitNoticePending = false;
					pendingResetReason = undefined;
					resetNoticeSentForCurrentState = true;
					return { content: [{ type: "text", text: `${buildReplResetNotice(reason)} This cell was not executed; previous in-memory bindings were cleared.` }], details: { calls: [], replReset: true, replResetReason: reason }, isError: true };
				}
				const rawParams = params as { code?: unknown; timeout?: unknown } | null | undefined;
				const rawCode = rawParams?.code;
				if (typeof rawCode !== "string" || !rawCode.trim()) {
					return {
						content: [{ type: "text", text: "Expected non-empty JavaScript source in `code`." }],
						details: { calls: [] },
						isError: true,
					};
				}

				let rawTimeout = rawParams?.timeout;
				if (useFreeform() && rawTimeout === undefined) {
					try {
						rawTimeout = readFreeformTimeout(rawCode);
					} catch (error) {
						return { content: [{ type: "text", text: (error as Error).message }], details: { calls: [] }, isError: true };
					}
				}
				if (rawTimeout !== undefined && (typeof rawTimeout !== "number" || !Number.isFinite(rawTimeout) || rawTimeout <= 0)) {
					return {
						content: [{ type: "text", text: "Expected `timeout` to be a finite positive number of seconds." }],
						details: { calls: [] },
						isError: true,
					};
				}
				const effectiveTimeoutSec = rawTimeout ?? getEffectiveDefaultTimeout();
				const timeoutMs = Math.max(1, Math.round(effectiveTimeoutSec * 1000));

				const currentRuntime = ensureRuntime(ctx);
				const calls: ReplNestedCallRecord[] = [];
				const publish = () => {
					onUpdate?.({ content: [], details: { calls: calls.map((c) => ({ ...c })) } });
				};
				publish();

				const activeMode = getEffectiveMode();
				const isExcludedInPure = (name: string) => activeMode === "pure" && PURE_EXCLUDED_BUILTIN_TOOLS.has(name);
				const callableTools = (ctx?.tools ?? []).filter(
					(tool) => tool.name !== CODEMODE_TOOL_NAME && !isExcludedInPure(tool.name),
				);
				const toolMetadata = ctx ? pi.getAllTools().filter((tool) => !isExcludedInPure(tool.name)) : [];
				const toolBridge = ctx
					? createReplToolBridge({
							toolCallId,
							callableTools,
							toolMetadata,
							catalog: resolveReplToolCatalog(toolCatalogCache, callableTools, toolMetadata),
							executeTool: (name, args, execOpts) => ctx.executeTool(name, args, execOpts),
							calls,
							signal,
							onCallsUpdate: publish,
						})
					: undefined;

				const imageSettings = pi.getSettings().images;
				const resizeOptions = (
					ctx?.model as { inputLimits?: { images?: { resize?: unknown } } } | undefined
				)?.inputLimits?.images?.resize as Parameters<typeof resizeImage>[2];

				const result = await currentRuntime.execute(rawCode, {
					id: toolCallId,
					...(timeoutMs !== undefined ? { timeoutMs } : {}),
					signal,
					toolBridge,
					calls,
					imageOptions: {
						autoResizeImages: imageSettings?.autoResize ?? true,
						blockImages: imageSettings?.blockImages ?? false,
						...(resizeOptions ? { resizeOptions } : {}),
						processors: {
							convertToPng,
							resizeImage: (bytes, mimeType, opts) =>
								resizeImage(bytes, mimeType, opts as Parameters<typeof resizeImage>[2]),
							formatDimensionNote,
						},
						modelId: ctx?.model?.id,
						modelSupportsImages: ctx?.model ? ctx.model.input.includes("image") : undefined,
					},
				});

				if (result.details?.replReset) {
					aliveCompactionSummary = undefined;
					pendingResetReason = undefined;
					resetNoticeSentForCurrentState = true;
				} else if (!result.details?.busy && currentRuntime.hasExecuted) {
					pendingResetReason = undefined;
					resetNoticeSentForCurrentState = false;
				}

				return result;
			},
			...replRenderers,
		});

		pi.on("session_start", (event, ctx) => {
			syncTimeoutSchemaDescription();
			const envDir = resolveActiveEnvDir();
			const sessionId = resolveSessionId(ctx);
			const targetCwd = resolve(ctx.cwd || process.cwd());
			const outputDir = resolveOutputDir(ctx);
			const rawFlagMode = getStringFlag(REPL_MODE_FLAG);
			if (rawFlagMode && !parseReplMode(rawFlagMode)) {
				ctx.ui?.notify?.(
					`[pi-repl-mode] Ignoring invalid --${REPL_MODE_FLAG}="${rawFlagMode}" (expected "on", "only", or "pure"); using "${getEffectiveMode()}".`,
					"warning",
				);
			}
			const defaultTimeout = getEffectiveDefaultTimeout();

			const handoff = takeReloadHandoff(sessionId);
			if (handoff) {
				const canAdopt =
					event.reason === "reload" &&
					!handoff.runtime.closed &&
					handoff.runtime.hasExecuted &&
					!handoff.runtime.isRunning &&
					handoff.cwd === targetCwd &&
					handoff.envDir === envDir &&
					handoff.outputDir === outputDir &&
					handoff.defaultTimeout === defaultTimeout &&
					handoff.runtime.maxMemoryMiB === getEffectiveMaxMemoryMiB() &&
					handoff.fingerprint === getRuntimeFingerprint();
				if (canAdopt) {
					runtime = handoff.runtime;
					runtimeCwd = targetCwd;
					runtime.setOnUnexpectedExit(handleUnexpectedExit);
					pendingResetReason = undefined;
					resetNoticeSentForCurrentState = false;
					aliveCompactionSummary = handoff.aliveCompactionSummary;
					return;
				}
				handoff.runtime.close();
			}

			aliveCompactionSummary = undefined;
			if (!runtime || !runtime.hasExecuted) {
				pendingResetReason = sessionStartReasonLabel(event.reason);
				resetNoticeSentForCurrentState = false;
			}
		});

		pi.on("before_agent_start", (_event, ctx) => {
			if (!pi.getActiveTools().includes(CODEMODE_TOOL_NAME)) return;

			const targetCwd = resolve(ctx.cwd || process.cwd());
			if (runtime && !runtime.closed && runtimeCwd !== targetCwd) {
				closeRuntime("working directory changed");
			}

			if ((!runtime || !runtime.hasExecuted) && !resetNoticeSentForCurrentState) {
				const branch = ctx.sessionManager.getBranch?.() ?? [];
				if (idleExitNoticePending || branchNeedsReplResetNotice(branch)) {
					idleExitNoticePending = false;
					const reason = pendingResetReason ?? "new Pi process started";
					pi.sendMessage(
						{
							customType: REPL_RESET_MESSAGE_TYPE,
							content: buildReplResetNotice(reason),
							display: true,
							details: { reason },
						},
						{ triggerTurn: false },
					);
					resetNoticeSentForCurrentState = true;
					pendingResetReason = undefined;
				}
			}
		});

		pi.on("session_compact", (event) => {
			if (runtime && !runtime.closed && runtime.hasExecuted && event.compactionEntry) {
				aliveCompactionSummary = {
					timestamp: new Date(event.compactionEntry.timestamp).getTime(),
					summary: event.compactionEntry.summary,
				};
			} else {
				aliveCompactionSummary = undefined;
			}
		});

		pi.on("context_with_system", (event) => {
			if (!aliveCompactionSummary || !Array.isArray(event.messages)) return;
			const target = aliveCompactionSummary;
			let changed = false;
			const nextMessages = event.messages.map((message) => {
				if (
					message.role === "compactionSummary" &&
					message.timestamp === target.timestamp &&
					message.summary === target.summary &&
					!message.summary.includes(REPL_COMPACTION_NOTICE)
				) {
					changed = true;
					return {
						...message,
						summary: `${message.summary}\n\n${REPL_COMPACTION_NOTICE}`,
					};
				}
				return message;
			});
			return changed ? { messages: nextMessages } : undefined;
		});

		pi.on("session_tree", (event, ctx) => {
			if (event.newLeafId === event.oldLeafId) return;

			if (runtime && !runtime.closed && runtime.hasExecuted) {
				if (treeSwitchChangesReplState(ctx, event.oldLeafId, event.newLeafId, event.summaryEntry?.id)) {
					closeRuntime("session branch switched via /tree");
				}
				return;
			}

			// No live REPL state to preserve; re-evaluate whether the target branch needs a reset notice.
			pendingResetReason ??= "session branch switched via /tree";
			resetNoticeSentForCurrentState = false;
		});

		pi.on("session_shutdown", (event, ctx) => {
			const sessionId = resolveSessionId(ctx);
			const stale = takeReloadHandoff(sessionId);
			stale?.runtime.close();

			if (
				event.reason === "reload" &&
				runtime &&
				!runtime.closed &&
				runtime.hasExecuted &&
				!runtime.isRunning
			) {
				const handedOff = runtime;
				const handedOffCwd = runtimeCwd ?? resolve(ctx.cwd || process.cwd());
				runtime = undefined;
				runtimeCwd = undefined;
				handedOff.setOnUnexpectedExit(undefined);

				const map = getReloadHandoffMap();
				const timer = setTimeout(() => {
					const pending = map.get(sessionId);
					if (pending?.runtime === handedOff) {
						map.delete(sessionId);
						handedOff.close();
					}
				}, RELOAD_HANDOFF_TTL_MS);
				timer.unref?.();

				map.set(sessionId, {
					runtime: handedOff,
					cwd: handedOffCwd,
					envDir: handedOff.envDir,
					outputDir: handedOff.outputDir,
					defaultTimeout: getEffectiveDefaultTimeout(),
					fingerprint: getRuntimeFingerprint(),
					aliveCompactionSummary,
					timer,
				});
			} else {
				closeRuntime();
			}
			clearAppliedReplEnv();
		});
	};
}

export default createReplModeExtension();
