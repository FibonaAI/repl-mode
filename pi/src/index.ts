import { resolve } from "node:path";
import {
	getDocsPath,
	type ExtensionAPI,
	type ExtensionFactory,
	type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	createReplToolBridge,
	createReplToolCatalogCache,
	resolveReplToolCatalog,
	type ReplNestedCallRecord,
} from "./bridge.ts";
import {
	ALLOW_PACKAGE_INSTALL_FLAG,
	createReplConfig,
	DEFAULT_REPL_MODE,
	getDefaultReplEnvDir,
	getDefaultReplOutputDir,
	getDefaultReplOutputsRoot,
	REPL_DATA_DIR_NAME,
	REPL_MODE_FLAG,
	REPL_TOOL_PROTOCOL_FLAG,
	resolveSessionId,
	type ReplModeExtensionOptions,
	type ReplModeSettings,
} from "./config.ts";
import { readFreeformOptions, REPL_FREEFORM_SAMPLING } from "./freeform.ts";
import {
	getReplDirectCallError,
	getScriptReach,
	isExposedReplTool,
	prepareReplCodemodeSection,
	prepareReplLoadout,
	TOOL_SEARCH_DIRECT_CALL_ERROR,
	TOOL_SEARCH_TOOL_NAME,
} from "./loadout.ts";
import { NodeReplRuntime } from "./node-repl.ts";
import { createOutputDirLease, type OutputDirLease, scheduleOutputCleanup } from "./shared/output-cleanup.ts";
import {
	buildCodemodeDescription,
	buildModelReference,
	buildReplMemoryWarningNotice,
	buildReplPromptGuidelines,
	buildReplResetNotice,
	CODEMODE_TOOL_NAME,
	REPL_COMPACTION_MESSAGE_TYPE,
	REPL_COMPACTION_NOTICE,
	REPL_MEMORY_WARNING_MESSAGE_TYPE,
	REPL_PROMPT_SNIPPET,
	REPL_RESET_MESSAGE_TYPE,
} from "./prompt.ts";
import { formatCellDescription } from "./shared/output-format.ts";
import { CELL_DESCRIPTION_OPTIONS } from "./shared/prompt-core.ts";
import type { MemoryWarningInfo } from "./shared/repl-memory.ts";
import { replRenderers } from "./renderer.ts";
import { processImage, type ProcessImageOptions } from "./vendor/pi-codemode/image-process.ts";
import {
	branchNeedsReplResetNotice,
	canAdoptReloadHandoff,
	sessionStartReasonLabel,
	storeReloadHandoff,
	takeReloadHandoff,
	treeSwitchChangesReplState,
} from "./session-state.ts";

export {
	ALLOW_PACKAGE_INSTALL_FLAG,
	CODEMODE_TOOL_NAME,
	DEFAULT_REPL_MODE,
	getDefaultReplEnvDir,
	getDefaultReplOutputDir,
	getDefaultReplOutputsRoot,
	REPL_DATA_DIR_NAME,
	REPL_MODE_FLAG,
	REPL_TOOL_PROTOCOL_FLAG,
	type ReplModeExtensionOptions,
	type ReplModeSettings,
};

/**
 * Drop-in replacement for Pi's built-in QuickJS `codemode` extension (`builtin:codemode`).
 * Registers `codemode` directly via Pi's public `pi.registerTool()` API with `prepareLoadout`,
 * `reachesTools`, independent `replMode` settings / `--repl-mode` CLI flag, and TUI renderers
 * backed by a persistent, process-isolated standard Node.js REPL.
 */
export function createReplModeExtension(options: ReplModeExtensionOptions = {}): ExtensionFactory {
	return (pi: ExtensionAPI) => {
		const config = createReplConfig(pi, options);
		const toolCatalogCache = createReplToolCatalogCache();
		// Pi's model API is independent of the tools exposed by the loadout, even in pure mode.
		const modelDocsPath = resolve(getDocsPath(), "codemode.md");
		const modelReference = buildModelReference(modelDocsPath);

		let runtime: NodeReplRuntime | undefined;
		let runtimeCwd: string | undefined;
		let activeOutputDir: string | undefined;
		let outputLease: OutputDirLease | undefined;
		let idleExitNoticePending = false;
		let pendingResetReason: string | undefined = "new Pi process started";
		let pendingMemoryWarning: MemoryWarningInfo | undefined;
		let resetNoticeSentForCurrentState = false;
		let listedDirectTools: Set<string> | undefined;
		let supportsPromptSections: boolean | undefined;

		function releaseOutputLease(): void {
			outputLease?.release();
			outputLease = undefined;
		}

		function syncOutputLease(outputsRoot: string, preserveDirs: readonly string[], createIfMissing: boolean): void {
			const resolvedRoot = resolve(outputsRoot);
			if (outputLease && outputLease.rootDir !== resolvedRoot) {
				outputLease.release();
				outputLease = undefined;
			}
			if (!outputLease) outputLease = createOutputDirLease(resolvedRoot);
			outputLease.update(preserveDirs, { createIfMissing });
		}

		function triggerOutputsCleanup(outputDir?: string, createLeaseIfMissing = false): void {
			const outputsRoot = config.resolveManagedOutputsRoot();
			if (!outputsRoot) {
				releaseOutputLease();
				return;
			}
			const preserveDirs: string[] = [];
			if (outputDir) preserveDirs.push(outputDir);
			if (activeOutputDir) preserveDirs.push(activeOutputDir);
			if (runtime && !runtime.closed) preserveDirs.push(runtime.outputDir);
			if (preserveDirs.length === 0) return;
			syncOutputLease(outputsRoot, preserveDirs, createLeaseIfMissing);
			void scheduleOutputCleanup(outputsRoot, { preserveDirs });
		}

		function handleUnexpectedExit(reason: string): void {
			pendingResetReason = reason;
			pendingMemoryWarning = undefined;
			idleExitNoticePending = true;
			resetNoticeSentForCurrentState = false;
		}

		function closeRuntime(resetReason?: string): void {
			pendingMemoryWarning = undefined;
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
			const targetEnvDir = config.resolveActiveEnvDir();
			if (runtime && !runtime.closed && runtimeCwd === targetCwd && runtime.envDir === targetEnvDir) return runtime;
			const resetReason = runtime
				? runtimeCwd !== targetCwd
					? "working directory changed"
					: "REPL environment configuration changed"
				: undefined;
			closeRuntime(resetReason);
			runtimeCwd = targetCwd;
			const outputDir = config.resolveOutputDir(ctx);
			activeOutputDir = outputDir;
			runtime = new NodeReplRuntime({
				cwd: targetCwd,
				envDir: targetEnvDir,
				outputDir,
				defaultTimeout: config.getEffectiveDefaultTimeout(),
				maxMemoryMiB: config.getEffectiveMaxMemoryMiB(),
				memoryWarningRatio: config.getEffectiveMemoryWarningRatio(),
				maxViewChars: config.getEffectiveMaxViewChars(),
				maxLineChars: config.getEffectiveMaxLineChars(),
				onUnexpectedExit: handleUnexpectedExit,
				onOutputWritten: () => triggerOutputsCleanup(outputDir, true),
			});
			triggerOutputsCleanup(outputDir, true);
			return runtime;
		}

		pi.registerTool({
			name: CODEMODE_TOOL_NAME,
			label: CODEMODE_TOOL_NAME,
			exposure: "model-only",
			executionMode: "sequential",
			description: buildCodemodeDescription(modelReference, {
				maxViewChars: config.getSafeMaxViewChars(),
			}),
			promptSnippet: REPL_PROMPT_SNIPPET,
			get promptGuidelines() {
				return buildReplPromptGuidelines({
					allowPackageInstall: config.isPackageInstallAllowed(),
					maxMemoryMiB: config.getSafeMaxMemoryMiB(),
				});
			},
			get constrainedSampling() {
				return config.useFreeform() ? REPL_FREEFORM_SAMPLING : undefined;
			},
			get parameters() {
				const description = Type.String(CELL_DESCRIPTION_OPTIONS);
				return Type.Object(
					{
						code: Type.String({
							description: "JavaScript source to run in the persistent Node.js REPL.",
						}),
						// Pi's grammar protocol maps raw source to exactly one required string property.
						description: config.useFreeform() ? Type.Optional(description) : description,
						timeout: Type.Optional(
							Type.Number({
								exclusiveMinimum: 0,
								description: `Optional cell timeout in seconds (default ${config.getEffectiveDefaultTimeout()}).`,
							}),
						),
					},
					{ additionalProperties: false },
				);
			},
			prepareLoadout(loadout) {
				return prepareReplLoadout(loadout, {
					modelReference,
					freeform: config.useFreeform(),
					mode: config.getEffectiveMode(),
					inlineBudget: config.getEffectiveInlineBudget(),
					defaultTimeout: config.getEffectiveDefaultTimeout(),
					maxViewChars: config.getSafeMaxViewChars(),
					usePromptSection: supportsPromptSections !== false,
					listedDirectTools,
					pendingNamespaces: config.getPendingNamespaces(),
				});
			},
			directCallError(name, loadout) {
				return getReplDirectCallError(name, loadout, config.getEffectiveMode());
			},
			reachesTools(input) {
				return config.hasPendingNamespacesApi()
					? []
					: getScriptReach((input as { code?: unknown } | null | undefined)?.code);
			},
			async execute(toolCallId, params, signal, onUpdate, ctx) {
				// A child can die between two tool calls in the same agent turn, with no before_agent_start.
				if (idleExitNoticePending && pendingResetReason) {
					const reason = pendingResetReason;
					idleExitNoticePending = false;
					pendingResetReason = undefined;
					resetNoticeSentForCurrentState = true;
					return {
						content: [
							{
								type: "text",
								text: `${buildReplResetNotice(reason)} This cell was not executed; previous in-memory bindings were cleared.`,
							},
						],
						details: { calls: [], replReset: true, replResetReason: reason },
						isError: true,
					};
				}

				const rawParams = params as { code?: unknown; description?: unknown; timeout?: unknown } | null | undefined;
				const rawCode = rawParams?.code;
				if (typeof rawCode !== "string" || !rawCode.trim()) {
					return {
						content: [{ type: "text", text: "Expected non-empty JavaScript source in `code`." }],
						details: { calls: [] },
						isError: true,
					};
				}

				let rawTimeout = rawParams?.timeout;
				// A JSON fallback carries the description directly rather than in the source.
				if (config.useFreeform() && rawParams?.description === undefined) {
					try {
						const options = readFreeformOptions(rawCode);
						if (!options.source.trim()) throw new Error("@options must be followed by JavaScript source.");
						rawTimeout ??= options.timeout;
					} catch (error) {
						return {
							content: [{ type: "text", text: (error as Error).message }],
							details: { calls: [] },
							isError: true,
						};
					}
				} else if (!formatCellDescription(rawParams?.description)) {
					return {
						content: [{ type: "text", text: "Expected a non-empty string in `description`." }],
						details: { calls: [] },
						isError: true,
					};
				}
				if (rawTimeout !== undefined && (typeof rawTimeout !== "number" || !Number.isFinite(rawTimeout) || rawTimeout <= 0)) {
					return {
						content: [{ type: "text", text: "Expected `timeout` to be a finite positive number of seconds." }],
						details: { calls: [] },
						isError: true,
					};
				}
				const timeoutMs = Math.max(1, Math.round((rawTimeout ?? config.getEffectiveDefaultTimeout()) * 1000));
				const maxViewChars = config.getEffectiveMaxViewChars();
				const maxLineChars = config.getEffectiveMaxLineChars();
				const memoryWarningRatio = config.getEffectiveMemoryWarningRatio();

				const currentRuntime = ensureRuntime(ctx);
				const calls: ReplNestedCallRecord[] = [];
				const publish = (snapshot: ReplNestedCallRecord[]) => {
					onUpdate?.({ content: [], details: { calls: snapshot } });
				};
				publish([]);

				const activeMode = config.getEffectiveMode();
				const getCurrentCallableTools = () =>
					(ctx?.tools ?? []).filter((tool) => isExposedReplTool(tool.name, activeMode));
				const getCurrentToolMetadata = () =>
					ctx ? pi.getAllTools().filter((tool) => isExposedReplTool(tool.name, activeMode)) : [];
				const callableTools = getCurrentCallableTools();
				const toolMetadata = getCurrentToolMetadata();
				const toolBridge = ctx
					? createReplToolBridge({
							toolCallId,
							modelRegistry: ctx.modelRegistry,
							modelDocsPath,
							sessionId: ctx.sessionManager.getSessionId(),
							callableTools,
							toolMetadata,
							catalog: resolveReplToolCatalog(toolCatalogCache, callableTools, toolMetadata),
							pendingNamespaces: config.getPendingNamespaces(),
							getCurrentCallableTools,
							getCurrentToolMetadata,
							executeTool: (name, args, execOpts) => ctx.executeTool(name, args, execOpts),
							calls,
							signal,
							onCallsUpdate: onUpdate ? publish : undefined,
						})
					: undefined;

				const imageSettings = pi.getSettings().images;
				const resizeOptions = (
					ctx?.model as { inputLimits?: { images?: { resize?: ProcessImageOptions["resizeOptions"] } } } | undefined
				)?.inputLimits?.images?.resize;

				const result = await currentRuntime.execute(rawCode, {
					id: toolCallId,
					timeoutMs,
					maxViewChars,
					maxLineChars,
					memoryWarningRatio,
					signal,
					toolBridge,
					calls,
					imageOptions: {
						autoResizeImages: imageSettings?.autoResize ?? true,
						...(resizeOptions ? { resizeOptions } : {}),
						processImage,
					},
				});

				if (result.details?.replReset) {
					pendingResetReason = undefined;
					pendingMemoryWarning = undefined;
					resetNoticeSentForCurrentState = true;
				} else if (!result.details?.busy && currentRuntime.hasExecuted) {
					pendingResetReason = undefined;
					resetNoticeSentForCurrentState = false;
					pendingMemoryWarning = result.details?.memoryWarning;
				} else if (!result.details?.busy) {
					pendingResetReason = undefined;
					resetNoticeSentForCurrentState = true;
					pendingMemoryWarning = undefined;
				}

				return result;
			},
			...replRenderers,
		});

		pi.on("turn_end", () => {
			if (!pendingMemoryWarning) return;
			const warning = pendingMemoryWarning;
			pendingMemoryWarning = undefined;
			if (!runtime || runtime.closed || !runtime.hasExecuted) return;
			pi.sendMessage(
				{
					customType: REPL_MEMORY_WARNING_MESSAGE_TYPE,
					content: buildReplMemoryWarningNotice(warning.rssMiB, warning.limitMiB),
					display: true,
					details: warning,
				},
				{ triggerTurn: false },
			);
		});

		pi.on("session_start", (event, ctx) => {
			pendingMemoryWarning = undefined;
			const envDir = config.resolveActiveEnvDir();
			const sessionId = resolveSessionId(ctx);
			const targetCwd = resolve(ctx.cwd || process.cwd());
			const outputDir = config.resolveOutputDir(ctx);
			activeOutputDir = outputDir;
			triggerOutputsCleanup(outputDir);
			config.warnInvalidModeFlag(ctx);

			const handoff = takeReloadHandoff(sessionId);
			if (handoff) {
				let effectiveMaxMemoryMiB: number | undefined;
				try {
					effectiveMaxMemoryMiB = config.getEffectiveMaxMemoryMiB();
				} catch {
					effectiveMaxMemoryMiB = undefined;
				}
				const adoptable = canAdoptReloadHandoff(handoff, {
					reason: event.reason,
					cwd: targetCwd,
					envDir,
					outputDir,
					defaultTimeout: config.getEffectiveDefaultTimeout(),
					maxMemoryMiB: effectiveMaxMemoryMiB,
				});
				if (adoptable) {
					runtime = handoff.runtime;
					runtimeCwd = targetCwd;
					runtime.setOnUnexpectedExit(handleUnexpectedExit);
					runtime.setOnOutputWritten(() => triggerOutputsCleanup(outputDir, true));
					triggerOutputsCleanup(outputDir, true);
					handoff.outputLease?.release();
					pendingResetReason = undefined;
					resetNoticeSentForCurrentState = false;
					return;
				}
				handoff.outputLease?.release();
				handoff.runtime.close();
			}

			if (!runtime || !runtime.hasExecuted) {
				pendingResetReason = sessionStartReasonLabel(event.reason);
				resetNoticeSentForCurrentState = false;
			}
		});

		// `hiddenDeclarations` keeps `tool_search` in `agent.state.tools` (so it survives deactivation,
		// `/tree`, and resume); block direct calls in `only` / `pure` so a stray call cannot bypass
		// hiding and activate deferred tools as top-level declarations.
		pi.on("tool_call", (event) => {
			if (event.parentToolCallId || event.toolName !== TOOL_SEARCH_TOOL_NAME) return;
			const mode = config.getEffectiveMode();
			if (mode !== "only" && mode !== "pure") return;
			if (!pi.getActiveTools().includes(CODEMODE_TOOL_NAME)) return;
			return {
				block: true,
				reason: TOOL_SEARCH_DIRECT_CALL_ERROR,
			};
		});

		pi.on("before_agent_start", (event, ctx) => {
			pendingMemoryWarning = undefined;
			const active = new Set(pi.getActiveTools());
			const sections = (event as { systemPromptOptions?: { sections?: Record<string, string> } } | undefined)
				?.systemPromptOptions?.sections;
			if (sections && typeof sections === "object") {
				supportsPromptSections = true;
				if (active.has(CODEMODE_TOOL_NAME)) {
					const prepared = prepareReplCodemodeSection(
						pi.getAllTools(),
						config.getPendingNamespaces(),
						active,
						config.getEffectiveMode(),
						config.getEffectiveInlineBudget(),
					);
					listedDirectTools = prepared.listedDirectTools;
					if (prepared.section) sections[CODEMODE_TOOL_NAME] = prepared.section;
					else delete sections[CODEMODE_TOOL_NAME];
				} else {
					listedDirectTools = undefined;
					delete sections[CODEMODE_TOOL_NAME];
				}
			} else {
				supportsPromptSections = false;
			}

			if (!active.has(CODEMODE_TOOL_NAME)) return;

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
				pi.sendMessage(
					{
						customType: REPL_COMPACTION_MESSAGE_TYPE,
						content: REPL_COMPACTION_NOTICE,
						display: true,
					},
					{ triggerTurn: false },
				);
			}
		});

		pi.on("session_tree", (event, ctx) => {
			if (event.newLeafId === event.oldLeafId) return;
			pendingMemoryWarning = undefined;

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
			pendingMemoryWarning = undefined;
			const sessionId = resolveSessionId(ctx);
			const staleHandoff = takeReloadHandoff(sessionId);
			staleHandoff?.outputLease?.release();
			staleHandoff?.runtime.close();

			if (
				event.reason === "reload" &&
				runtime &&
				!runtime.closed &&
				runtime.hasExecuted &&
				!runtime.isRunning
			) {
				const handedOff = runtime;
				const handedOffCwd = runtimeCwd ?? resolve(ctx.cwd || process.cwd());
				const handedOffLease = outputLease;
				runtime = undefined;
				runtimeCwd = undefined;
				outputLease = undefined;
				handedOff.setOnUnexpectedExit(undefined);
				handedOff.setOnOutputWritten(undefined);

				storeReloadHandoff(sessionId, {
					runtime: handedOff,
					cwd: handedOffCwd,
					defaultTimeout: config.getEffectiveDefaultTimeout(),
					outputLease: handedOffLease,
				});
			} else {
				closeRuntime();
				releaseOutputLease();
			}
			config.clearAppliedReplEnv();
		});
	};
}

export default createReplModeExtension();
