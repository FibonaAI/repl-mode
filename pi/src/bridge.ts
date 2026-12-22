import type { AgentTool, AgentToolCallOutcome } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";
import type {
	CodemodeToolDetails,
	ExecuteToolOptions,
	PendingNamespace,
	ToolInfo,
	ToolNamespace,
} from "@earendil-works/pi-coding-agent";
import { toCodemodeDeclaration } from "./loadout.ts";
import { renderToolSample } from "./vendor/pi-codemode/declarations.js";
import {
	discover,
	namedNamespaces,
	type DiscoveryCatalog,
	type DiscoveryGlobal,
	type DiscoveryNamespace,
	type DiscoveryTool,
} from "./vendor/pi-codemode/discovery.js";
import { bindModelGlobals, combineUsage, type CodemodeModelRuntime } from "./vendor/pi-codemode/model-globals.ts";
import { findToolNamed, pendingNamespaceOf, toCodemodeIdentifier } from "./vendor/pi-codemode/names.js";

export { toCodemodeIdentifier as toToolIdentifier, type DiscoveryGlobal };

const ARGS_PREVIEW_CHARS = 200;
const ERROR_PREVIEW_CHARS = 500;
const PENDING_WAIT_MS = 60_000;
const MISSING_TOOL_LIST = 10;

let nextCatalogId = 1;

export type ReplNestedCallRecord = CodemodeToolDetails["calls"][number];

export interface ReplToolEntry {
	readonly name: string;
	readonly description: string;
}

export interface ReplToolBridge {
	readonly catalogId: number;
	readonly models?: ReturnType<typeof createReplModelBridge>;
	readonly allTools: readonly ReplToolEntry[];
	readonly toolIdentifiers: readonly string[];
	readonly rawToolNames: readonly string[];
	readonly pendingNamespaces?: readonly string[];
	getToolCaller(property: string): ((args?: unknown) => Promise<unknown>) | undefined;
	discover(global: DiscoveryGlobal, args: readonly unknown[]): Promise<unknown>;
	cancelPending(): void;
	getCalls(): ReplNestedCallRecord[];
}

export interface ReplToolCatalog {
	readonly id: number;
	readonly callableTools: readonly AgentTool[];
	readonly metaByName: ReadonlyMap<string, ToolInfo>;
	readonly byIdentifier: ReadonlyMap<string, AgentTool>;
	readonly byRawName: ReadonlyMap<string, AgentTool>;
	readonly allTools: readonly ReplToolEntry[];
	readonly toolIdentifiers: readonly string[];
	readonly rawToolNames: readonly string[];
	readonly discoveryCatalog: DiscoveryCatalog;
}

export interface ReplToolCatalogCache {
	catalog?: ReplToolCatalog;
	fingerprint?: string;
}

export interface CreateReplToolBridgeOptions {
	toolCallId: string;
	modelRegistry?: CodemodeModelRuntime;
	modelDocsPath?: string;
	sessionId?: string;
	callableTools: readonly AgentTool[];
	toolMetadata: readonly ToolInfo[];
	catalog?: ReplToolCatalog;
	pendingNamespaces?: readonly PendingNamespace[];
	getCurrentCallableTools?: () => readonly AgentTool[];
	getCurrentToolMetadata?: () => readonly ToolInfo[];
	executeTool: (name: string, args: unknown, options?: ExecuteToolOptions) => Promise<AgentToolCallOutcome>;
	calls?: ReplNestedCallRecord[];
	signal?: AbortSignal;
	onCallsUpdate?: (calls: ReplNestedCallRecord[]) => void;
}

function truncateText(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const end = Math.max(0, maxChars - 3);
	const cut =
		/[\uD800-\uDBFF]/.test(text.charAt(end - 1)) && /[\uDC00-\uDFFF]/.test(text.charAt(end))
			? text.slice(0, end - 1)
			: text.slice(0, end);
	return `${cut}...`;
}

function previewJson(value: unknown, maxChars: number): string {
	if (value === undefined) return "";
	try {
		return truncateText(JSON.stringify(value) ?? "", maxChars);
	} catch {
		return "";
	}
}

function textOfOutcome(outcome: AgentToolCallOutcome): string {
	return (outcome.result.content ?? [])
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

/**
 * Convert a nested Pi tool outcome to a JS value (exact Pi codemode semantics):
 * - Tools declaring `outputSchema` (including all MCP tools) resolve to `structuredContent`,
 *   including `isError` MCP results so scripts can inspect `{ content, structuredContent, isError }`.
 * - Other tools resolve to their joined text content, or reject with `Error` on failure.
 */
function outcomeToScriptValue(tool: AgentTool, outcome: AgentToolCallOutcome): unknown {
	const hasOutputSchema = Boolean((tool as AgentTool & { outputSchema?: unknown }).outputSchema);
	if (hasOutputSchema && outcome.result.structuredContent !== undefined) {
		return outcome.result.structuredContent;
	}
	const text = textOfOutcome(outcome);
	if (outcome.isError) {
		throw new Error(text || `Tool "${tool.name}" failed`);
	}
	return text;
}

function catalogFingerprint(
	callableTools: readonly AgentTool[],
	metaByName: ReadonlyMap<string, ToolInfo>,
): string | undefined {
	try {
		return JSON.stringify(
			callableTools.map((tool) => {
				const meta = metaByName.get(tool.name);
				return [
					tool.name,
					tool.description ?? "",
					tool.parameters,
					(tool as AgentTool & { outputSchema?: unknown }).outputSchema,
					meta?.namespace,
					meta?.promptGuidelines,
				];
			}),
		);
	} catch {
		return undefined;
	}
}

function toDiscoveryTool(tool: AgentTool, meta: ToolInfo | undefined): DiscoveryTool {
	return {
		...toCodemodeDeclaration(tool, meta?.promptGuidelines ?? []),
		namespace: meta?.namespace?.name,
	};
}

/** Create a reusable per-extension catalog cache so unchanged tool sets skip rebuilding & IPC resync. */
export function createReplToolCatalogCache(): ReplToolCatalogCache {
	return {};
}

export function buildReplToolCatalog(
	callableTools: readonly AgentTool[],
	toolMetadata: readonly ToolInfo[],
): ReplToolCatalog {
	const metaByName = new Map<string, ToolInfo>(toolMetadata.map((info) => [info.name, info]));
	const uniqueNamespaces = new Map<string, DiscoveryNamespace>();
	const byIdentifier = new Map<string, AgentTool>();
	const byRawName = new Map<string, AgentTool>();
	const allToolsList: ReplToolEntry[] = [];
	const toolIdentifiers: string[] = [];
	const discoveryTools: DiscoveryTool[] = [];

	for (const tool of callableTools) {
		const meta = metaByName.get(tool.name);
		if (meta?.namespace && !uniqueNamespaces.has(meta.namespace.name)) {
			uniqueNamespaces.set(meta.namespace.name, meta.namespace);
		}
		const jsName = toCodemodeIdentifier(tool.name);
		const declaration = toCodemodeDeclaration(tool, meta?.promptGuidelines ?? []);
		const sample = renderToolSample(declaration);
		if (!byRawName.has(tool.name)) {
			byRawName.set(tool.name, tool);
			discoveryTools.push({ ...declaration, namespace: meta?.namespace?.name });
		}
		if (!byIdentifier.has(jsName)) {
			byIdentifier.set(jsName, tool);
			toolIdentifiers.push(jsName);
			allToolsList.push(Object.freeze({ name: jsName, description: sample }));
		}
	}

	return {
		id: nextCatalogId++,
		callableTools: [...callableTools],
		metaByName,
		byIdentifier,
		byRawName,
		allTools: Object.freeze(allToolsList),
		toolIdentifiers: Object.freeze(toolIdentifiers),
		rawToolNames: Object.freeze([...byRawName.keys()]),
		discoveryCatalog: {
			tools: discoveryTools,
			namespaces: [...uniqueNamespaces.values()],
		},
	};
}

/** Return the cached catalog when callable tools and metadata are unchanged, otherwise rebuild. */
export function resolveReplToolCatalog(
	cache: ReplToolCatalogCache,
	callableTools: readonly AgentTool[],
	toolMetadata: readonly ToolInfo[],
): ReplToolCatalog {
	const metaByName = new Map<string, ToolInfo>(toolMetadata.map((info) => [info.name, info]));
	const fingerprint = catalogFingerprint(callableTools, metaByName);
	if (cache.catalog && fingerprint !== undefined && cache.fingerprint === fingerprint) {
		return cache.catalog;
	}
	const catalog = buildReplToolCatalog(callableTools, toolMetadata);
	cache.catalog = catalog;
	cache.fingerprint = fingerprint;
	return catalog;
}

async function waitForPendingEntries(entries: readonly PendingNamespace[], signal: AbortSignal): Promise<void> {
	if (entries.length === 0) return;
	if (signal.aborted) {
		throw signal.reason instanceof Error
			? signal.reason
			: new Error("Node REPL cell was cancelled while waiting for pending namespace.");
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	try {
		await new Promise<void>((resolveWait, rejectWait) => {
			let done = false;
			const finish = (err?: unknown) => {
				if (done) return;
				done = true;
				if (err !== undefined) rejectWait(err);
				else resolveWait();
			};
			onAbort = () =>
				finish(
					signal.reason instanceof Error
						? signal.reason
						: new Error("Node REPL cell was cancelled while waiting for pending namespace."),
				);
			signal.addEventListener("abort", onAbort, { once: true });
			timer = setTimeout(() => finish(), PENDING_WAIT_MS);
			timer.unref?.();
			Promise.allSettled(entries.map((entry) => entry.ready)).then(() => finish());
		});
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
	}
}

interface NestedCallRow {
	record: ReplNestedCallRecord;
	startedAt: number;
}

/** Track nested tool calls, publish live updates, and normalize outcomes/errors uniformly. */
function createNestedCallRecorder(options: {
	toolCallId: string;
	calls: ReplNestedCallRecord[];
	signal: AbortSignal;
	executeTool: (name: string, args: unknown, options?: ExecuteToolOptions) => Promise<AgentToolCallOutcome>;
	onCallsUpdate?: (calls: ReplNestedCallRecord[]) => void;
}) {
	const { toolCallId, calls, signal, executeTool, onCallsUpdate } = options;
	let nextCallSeq = 0;

	const publish = () => {
		onCallsUpdate?.(calls.map((call) => ({ ...call })));
	};

	const start = (name: string, args: unknown): NestedCallRow => {
		if (signal.aborted) {
			throw new Error("Node REPL cell was cancelled before tool call started.");
		}
		const record: ReplNestedCallRecord = {
			id: `${toolCallId}:nested:${++nextCallSeq}`,
			name,
			args: previewJson(args, ARGS_PREVIEW_CHARS),
			status: "running",
		};
		calls.push(record);
		publish();
		return { record, startedAt: performance.now() };
	};

	const finish = (
		{ record, startedAt }: NestedCallRow,
		status: ReplNestedCallRecord["status"],
		error?: string,
	): void => {
		record.durationMs = performance.now() - startedAt;
		record.status = status === "error" && signal.aborted ? "cancelled" : status;
		if (error) record.error = truncateText(error, ERROR_PREVIEW_CHARS);
		publish();
	};

	const fail = (row: NestedCallRow, error: unknown) =>
		finish(row, "error", error instanceof Error ? error.message : String(error));

	const run = async (row: NestedCallRow, tool: AgentTool, args: unknown): Promise<unknown> => {
		row.record.name = tool.name;
		try {
			const outcome = await executeTool(tool.name, args ?? {}, {
				signal,
				parentToolCallId: toolCallId,
			} as ExecuteToolOptions);
			row.record.id = outcome.toolCall?.id ?? row.record.id;
			if (outcome.isError) finish(row, "error", textOfOutcome(outcome) || `Tool "${tool.name}" failed`);
			else finish(row, "ok");
			return outcomeToScriptValue(tool, outcome);
		} catch (error) {
			fail(row, error);
			throw error;
		}
	};

	const cancelRunning = (): void => {
		for (const call of calls) {
			if (call.status === "running") call.status = "cancelled";
		}
	};

	const getCalls = (): ReplNestedCallRecord[] => calls.map((call) => ({ ...call }));

	return { start, publish, run, fail, cancelRunning, getCalls };
}

/** Adapt Pi's vendored `models.*` globals to per-cell IPC without exposing the rest of the registry. */
function createReplModelBridge(
	registry: CodemodeModelRuntime,
	{ toolCallId, sessionId, modelDocsPath }: CreateReplToolBridgeOptions,
	signal: AbortSignal,
	calls: ReplNestedCallRecord[],
	publish: () => void,
) {
	let usage: Usage | undefined;
	let generatedImages = 0;
	const createModelGlobals = bindModelGlobals(modelDocsPath ?? "docs/codemode.md", truncateText);
	const globals = createModelGlobals(
		{
			getModelsOfType: registry.getModelsOfType.bind(registry),
			getAvailableOfType: registry.getAvailableOfType.bind(registry),
			getModelOfType: registry.getModelOfType.bind(registry),
			// A queued call may leave Pi's limiter after its REPL cell has ended.
			classify(...args) {
				signal.throwIfAborted();
				return registry.classify(...args);
			},
			generateImages(...args) {
				signal.throwIfAborted();
				return registry.generateImages(...args);
			},
		},
		toolCallId,
		sessionId,
		calls,
		() => {
			if (!signal.aborted) publish();
		},
		// Immutable aggregation preserves aborted usage without mutating already-delivered snapshots.
		(next) => {
			usage = usage ? combineUsage(usage, next) : next;
		},
		(count) => {
			generatedImages += count;
		},
	);
	const methods = new Map(globals.map(({ name, execute }) => [name, execute]));
	return {
		call(name: string, args: unknown[]) {
			signal.throwIfAborted();
			const method = methods.get(`models.${name}`);
			if (!method) throw new TypeError(`models.${name} does not exist.`);
			return method(args, { signal });
		},
		get usage() {
			return usage;
		},
		get generatedImages() {
			return generatedImages;
		},
	};
}

/** Track pending namespaces (connecting MCP servers), await them on demand, and resolve newly arrived tools. */
function createPendingNamespaceTracker(
	pendingNamespaces: readonly PendingNamespace[],
	getLiveCallable: () => readonly AgentTool[],
	signal: AbortSignal,
) {
	const entries = [...pendingNamespaces];
	const names = Object.freeze(entries.map(({ namespace }) => namespace.name));
	const outcomes = new Map<PendingNamespace, { ok: true } | { ok: false; reason: string }>();

	for (const entry of entries) {
		entry.ready.then(
			() => outcomes.set(entry, { ok: true }),
			(error) =>
				outcomes.set(entry, {
					ok: false,
					reason: error instanceof Error ? error.message : String(error),
				}),
		);
	}

	const toolsUnder = (namespace: string): AgentTool[] =>
		getLiveCallable().filter((tool) => tool.name.startsWith(`${namespace}__`));

	const entriesNamed = (wanted: readonly string[]): PendingNamespace[] =>
		entries.filter(({ namespace }) => wanted.includes(namespace.name));

	const unavailableMessage = (name: string, entry: PendingNamespace): string => {
		const namespace = entry.namespace.name;
		const outcome = outcomes.get(entry);
		const why =
			outcome === undefined
				? `${namespace} is still connecting after a minute`
				: !outcome.ok
					? `${namespace} failed to connect: ${outcome.reason}`
					: undefined;
		if (why !== undefined) return `Tool "${name}" is not available: ${why}`;
		const tools = toolsUnder(namespace).map((tool) => tool.name);
		if (tools.length === 0) return `Tool "${name}" is not available: ${namespace} has no tools`;
		const listed = tools.slice(0, MISSING_TOOL_LIST).join(", ") + (tools.length > MISSING_TOOL_LIST ? ", ..." : "");
		return `Tool "${name}" is not available: ${namespace} has no such tool. Its tools: ${listed}`;
	};

	return {
		names,
		hasEntries: entries.length > 0,
		settledCount: () => outcomes.size,
		stillPending: (): ToolNamespace[] =>
			entries.filter((entry) => !outcomes.has(entry)).map(({ namespace }) => namespace),
		arrivedTools: (known: ReadonlySet<string>): AgentTool[] =>
			names.flatMap(toolsUnder).filter((tool) => !known.has(tool.name)),
		findEntry: (property: string): PendingNamespace | undefined => {
			const ns = pendingNamespaceOf(property, names);
			return ns ? entriesNamed([ns])[0] : undefined;
		},
		waitForNames: (wanted: readonly string[]) => waitForPendingEntries(entriesNamed(wanted), signal),
		resolveAfterWait: async (name: string, entry: PendingNamespace): Promise<AgentTool> => {
			await waitForPendingEntries([entry], signal);
			const tool = findToolNamed(toolsUnder(entry.namespace.name), name);
			if (!tool) throw new Error(unavailableMessage(name, entry));
			return tool;
		},
	};
}

/**
 * Build a per-cell bridge for calling Pi and MCP tools inside the Node.js REPL
 * via Pi's native `ctx.executeTool()` pipeline, with Pi 1.10 `api()` discovery
 * and `pendingNamespaces` on-demand waiting.
 */
export function createReplToolBridge(options: CreateReplToolBridgeOptions): ReplToolBridge {
	const { toolCallId, callableTools, toolMetadata, executeTool, signal, onCallsUpdate } = options;
	const catalog = options.catalog ?? buildReplToolCatalog(callableTools, toolMetadata);
	const { byIdentifier, byRawName, allTools, toolIdentifiers, rawToolNames } = catalog;
	const cellController = new AbortController();
	const combinedSignal = signal ? AbortSignal.any([signal, cellController.signal]) : cellController.signal;

	const getLiveCallable = (): readonly AgentTool[] => options.getCurrentCallableTools?.() ?? catalog.callableTools;
	const getLiveMetadata = (): readonly ToolInfo[] => options.getCurrentToolMetadata?.() ?? toolMetadata;

	const calls = options.calls ?? [];
	const recorder = createNestedCallRecorder({
		toolCallId,
		calls,
		signal: combinedSignal,
		executeTool,
		onCallsUpdate,
	});
	const pending = createPendingNamespaceTracker(options.pendingNamespaces ?? [], getLiveCallable, combinedSignal);

	let liveDiscovery: { settled: number; catalog: DiscoveryCatalog } | undefined;
	const currentDiscovery = (): DiscoveryCatalog => {
		const settled = pending.settledCount();
		if (liveDiscovery && liveDiscovery.settled === settled) return liveDiscovery.catalog;
		if (!pending.hasEntries) {
			liveDiscovery = { settled, catalog: catalog.discoveryCatalog };
			return liveDiscovery.catalog;
		}
		const known = new Set(catalog.callableTools.map((tool) => tool.name));
		const combinedTools = [...catalog.callableTools, ...pending.arrivedTools(known)];
		const liveMetaByName = new Map<string, ToolInfo>(getLiveMetadata().map((info) => [info.name, info]));
		const nsMap = new Map<string, DiscoveryNamespace>();
		const discTools: DiscoveryTool[] = [];
		for (const tool of combinedTools) {
			const meta = liveMetaByName.get(tool.name) ?? catalog.metaByName.get(tool.name);
			if (meta?.namespace && !nsMap.has(meta.namespace.name)) {
				nsMap.set(meta.namespace.name, meta.namespace);
			}
			discTools.push(toDiscoveryTool(tool, meta));
		}
		for (const namespace of pending.stillPending()) {
			const existing = nsMap.get(namespace.name);
			nsMap.set(namespace.name, { ...(existing ?? namespace), pending: true });
		}
		liveDiscovery = { settled, catalog: { tools: discTools, namespaces: [...nsMap.values()] } };
		return liveDiscovery.catalog;
	};

	const runDiscovery = async (global: DiscoveryGlobal, args: readonly unknown[]): Promise<unknown> => {
		const waitingNames = namedNamespaces(currentDiscovery(), global, args).flatMap((namespace) =>
			namespace.pending === true ? [namespace.name] : [],
		);
		if (waitingNames.length > 0) await pending.waitForNames(waitingNames);
		return discover(currentDiscovery(), global, args);
	};

	const callers = new Map<string, (args?: unknown) => Promise<unknown>>();
	const getOrCreateCaller = (tool: AgentTool) => {
		let fn = callers.get(tool.name);
		if (!fn) {
			fn = async (args: unknown = {}) => recorder.run(recorder.start(tool.name, args), tool, args);
			callers.set(tool.name, fn);
		}
		return fn;
	};

	const createPendingCaller = (name: string, entry: PendingNamespace) => async (args: unknown = {}) => {
		const row = recorder.start(name, args);
		let tool: AgentTool;
		try {
			tool = await pending.resolveAfterWait(name, entry);
		} catch (error) {
			recorder.fail(row, error);
			throw error;
		}
		return recorder.run(row, tool, args);
	};

	return {
		catalogId: catalog.id,
		models: options.modelRegistry
			? createReplModelBridge(options.modelRegistry, options, combinedSignal, calls, recorder.publish)
			: undefined,
		allTools,
		toolIdentifiers,
		rawToolNames,
		pendingNamespaces: pending.names,
		getToolCaller(property: string): ((args?: unknown) => Promise<unknown>) | undefined {
			const tool =
				byRawName.get(property) ??
				byIdentifier.get(property) ??
				findToolNamed(catalog.callableTools, property);
			if (tool) return getOrCreateCaller(tool);
			const entry = pending.findEntry(property);
			return entry ? createPendingCaller(property, entry) : undefined;
		},
		discover: runDiscovery,
		cancelPending(): void {
			if (!cellController.signal.aborted) cellController.abort();
			recorder.cancelRunning();
		},
		getCalls: recorder.getCalls,
	};
}
