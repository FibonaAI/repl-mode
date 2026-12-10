import type { AgentTool, AgentToolCallOutcome } from "@earendil-works/pi-agent-core";
import type { ExecuteToolOptions, ToolInfo, ToolNamespace } from "@earendil-works/pi-coding-agent";
import { assignToolAccessKeys, renderToolSection, toToolIdentifier } from "./loadout.ts";

export { toToolIdentifier };

const ARGS_PREVIEW_CHARS = 200;
const ERROR_PREVIEW_CHARS = 500;
const DEFAULT_SEARCH_LIMIT = 8;
const MAX_SEARCH_CACHE_ENTRIES = 64;

let nextCatalogId = 1;

export interface ReplNestedCallRecord {
	id: string;
	name: string;
	args: string;
	status: "running" | "ok" | "error" | "cancelled";
	durationMs?: number;
	error?: string;
}

export interface ReplToolEntry {
	readonly name: string;
	readonly description: string;
}

export interface ReplNamespaceInfo {
	name: string;
	description?: string;
	instructions?: string;
	tools: string[];
}

export interface ReplToolBridge {
	readonly catalogId: number;
	readonly allTools: readonly ReplToolEntry[];
	readonly toolIdentifiers: readonly string[];
	readonly rawToolNames: readonly string[];
	getToolCaller(property: string): ((args?: unknown) => Promise<unknown>) | undefined;
	searchTools(query: string, options?: { limit?: number; namespace?: string }): Promise<ReplToolEntry[]>;
	describeTool(name: string): Promise<string | undefined>;
	describeNamespace(name: string): Promise<ReplNamespaceInfo | undefined>;
	cancelPending(): void;
	getCalls(): ReplNestedCallRecord[];
}

export interface ReplToolCatalog {
	readonly id: number;
	readonly callableTools: readonly AgentTool[];
	readonly metaByName: ReadonlyMap<string, ToolInfo>;
	readonly namespaces: ReadonlyMap<string, ToolNamespace>;
	readonly samples: ReadonlyMap<string, string>;
	readonly accessKeys: ReadonlyMap<string, string>;
	readonly byIdentifier: ReadonlyMap<string, AgentTool>;
	readonly byRawName: ReadonlyMap<string, AgentTool>;
	readonly allTools: readonly ReplToolEntry[];
	readonly toolIdentifiers: readonly string[];
	readonly rawToolNames: readonly string[];
	readonly searchDocs: ReadonlyArray<{
		name: string;
		namespace?: ToolNamespace;
		tokens: readonly string[];
	}>;
	readonly searchCache: Map<string, readonly string[]>;
}

export interface ReplToolCatalogCache {
	catalog?: ReplToolCatalog;
	signatures?: ReadonlyArray<{
		name: string;
		description: string | undefined;
		parameters: unknown;
		outputSchema: unknown;
		namespace: ToolNamespace | undefined;
		promptGuidelines: readonly string[] | undefined;
	}>;
}

export interface CreateReplToolBridgeOptions {
	toolCallId: string;
	callableTools: readonly AgentTool[];
	toolMetadata: readonly ToolInfo[];
	catalog?: ReplToolCatalog;
	executeTool: (name: string, args: unknown, options?: ExecuteToolOptions) => Promise<AgentToolCallOutcome>;
	calls?: ReplNestedCallRecord[];
	signal?: AbortSignal;
	onCallsUpdate?: (calls: ReplNestedCallRecord[]) => void;
}

const BM25_K1 = 1.2;
const BM25_B = 0.75;

function tokenizeSearchText(text: string): string[] {
	const expanded = text
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/[_\-./:]+/g, " ")
		.toLowerCase();
	return expanded.match(/[\p{L}\p{N}]+/gu) ?? [];
}

function collectSchemaTokens(schema: unknown, out: string[], depth = 0): void {
	if (depth > 3 || typeof schema !== "object" || schema === null || Array.isArray(schema)) return;
	const obj = schema as Record<string, unknown>;
	if (typeof obj.description === "string") out.push(...tokenizeSearchText(obj.description));
	if (typeof obj.properties === "object" && obj.properties !== null && !Array.isArray(obj.properties)) {
		for (const [key, value] of Object.entries(obj.properties as Record<string, unknown>)) {
			out.push(...tokenizeSearchText(key));
			collectSchemaTokens(value, out, depth + 1);
		}
	}
	if (obj.items) collectSchemaTokens(obj.items, out, depth + 1);
}

function rankToolsBm25(
	docs: ReadonlyArray<{ name: string; tokens: readonly string[] }>,
	query: string,
	limit: number,
): string[] {
	const queryTokens = [...new Set(tokenizeSearchText(query))];
	if (queryTokens.length === 0 || docs.length === 0) return [];

	const docCount = docs.length;
	const df = new Map<string, number>();
	let totalLen = 0;

	const termFreqs = docs.map((doc) => {
		totalLen += doc.tokens.length;
		const tf = new Map<string, number>();
		for (const tok of doc.tokens) {
			tf.set(tok, (tf.get(tok) ?? 0) + 1);
		}
		for (const tok of tf.keys()) {
			df.set(tok, (df.get(tok) ?? 0) + 1);
		}
		return tf;
	});

	const avgDocLen = Math.max(1, totalLen / docCount);
	const scored: Array<{ name: string; score: number }> = [];

	for (let i = 0; i < docs.length; i++) {
		const doc = docs[i];
		const tf = termFreqs[i];
		const docLen = Math.max(1, doc.tokens.length);
		let score = 0;

		for (const q of queryTokens) {
			const exact = tf.get(q) ?? 0;
			if (exact > 0) {
				const n = df.get(q) ?? 0;
				const idf = Math.log(1 + (docCount - n + 0.5) / (n + 0.5));
				score += idf * ((exact * (BM25_K1 + 1)) / (exact + BM25_K1 * (1 - BM25_B + BM25_B * (docLen / avgDocLen))));
				continue;
			}
			// Lightweight prefix/substring fallback for partial identifiers (e.g. "screen" matching "screenshot").
			for (const tok of tf.keys()) {
				if (tok.startsWith(q) || (q.length >= 4 && tok.includes(q))) {
					score += 0.35;
					break;
				}
			}
		}

		if (score > 0) scored.push({ name: doc.name, score });
	}

	scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
	return scored.slice(0, limit).map((item) => item.name);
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

function matchesNamespace(namespace: ToolNamespace, query: string): boolean {
	const queryId = toToolIdentifier(query);
	return [namespace.name, ...(namespace.aliases ?? [])].some(
		(candidate) => candidate === query || toToolIdentifier(candidate) === queryId,
	);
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

function sameStringList(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
	if (a === b) return true;
	if (!a || !b || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function sameNamespace(a: ToolNamespace | undefined, b: ToolNamespace | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return (
		a.name === b.name &&
		a.description === b.description &&
		a.instructions === b.instructions &&
		sameStringList(a.aliases, b.aliases)
	);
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
	const accessKeys = assignToolAccessKeys(callableTools);
	const namespaces = new Map<string, ToolNamespace>();
	const samples = new Map<string, string>();
	const byIdentifier = new Map<string, AgentTool>();
	const byRawName = new Map<string, AgentTool>();
	const allToolsList: ReplToolEntry[] = [];
	const toolIdentifiers: string[] = [];
	const searchDocs: Array<{ name: string; namespace?: ToolNamespace; tokens: readonly string[] }> = [];

	for (const tool of callableTools) {
		const meta = metaByName.get(tool.name);
		if (meta?.namespace) namespaces.set(tool.name, meta.namespace);
		const accessKey = accessKeys.get(tool.name) ?? toToolIdentifier(tool.name);
		const sample = renderToolSection(tool, meta?.promptGuidelines ?? [], accessKey);
		samples.set(tool.name, sample);
		if (!byRawName.has(tool.name)) {
			byRawName.set(tool.name, tool);
			toolIdentifiers.push(accessKey);
			allToolsList.push(Object.freeze({ name: accessKey, description: sample }));
		}
		if (!byIdentifier.has(accessKey)) {
			byIdentifier.set(accessKey, tool);
		}
		const nameTokens = tokenizeSearchText(tool.name);
		const docTokens: string[] = [
			...nameTokens,
			...nameTokens,
			...tokenizeSearchText(tool.description ?? ""),
		];
		if (meta?.namespace) {
			docTokens.push(
				...tokenizeSearchText(meta.namespace.name),
				...tokenizeSearchText(meta.namespace.description ?? ""),
				...(meta.namespace.aliases ?? []).flatMap(tokenizeSearchText),
			);
		}
		collectSchemaTokens(tool.parameters, docTokens);
		searchDocs.push({
			name: tool.name,
			namespace: meta?.namespace,
			tokens: docTokens,
		});
	}

	return {
		id: nextCatalogId++,
		callableTools: [...callableTools],
		metaByName,
		namespaces,
		samples,
		accessKeys,
		byIdentifier,
		byRawName,
		allTools: Object.freeze(allToolsList),
		toolIdentifiers: Object.freeze(toolIdentifiers),
		rawToolNames: Object.freeze([...byRawName.keys()]),
		searchDocs,
		searchCache: new Map(),
	};
}

/** Return the cached catalog when callable tools and metadata are unchanged, otherwise rebuild. */
export function resolveReplToolCatalog(
	cache: ReplToolCatalogCache,
	callableTools: readonly AgentTool[],
	toolMetadata: readonly ToolInfo[],
): ReplToolCatalog {
	const metaByName = new Map<string, ToolInfo>(toolMetadata.map((info) => [info.name, info]));
	const prevSigs = cache.signatures;
	if (cache.catalog && prevSigs && prevSigs.length === callableTools.length) {
		let unchanged = true;
		for (let i = 0; i < callableTools.length; i++) {
			const tool = callableTools[i];
			const prev = prevSigs[i];
			const meta = metaByName.get(tool.name);
			const outSchema = (tool as AgentTool & { outputSchema?: unknown }).outputSchema;
			if (
				tool.name !== prev.name ||
				tool.description !== prev.description ||
				tool.parameters !== prev.parameters ||
				outSchema !== prev.outputSchema ||
				!sameNamespace(meta?.namespace, prev.namespace) ||
				!sameStringList(meta?.promptGuidelines, prev.promptGuidelines)
			) {
				unchanged = false;
				break;
			}
		}
		if (unchanged) return cache.catalog;
	}

	const catalog = buildReplToolCatalog(callableTools, toolMetadata);
	cache.catalog = catalog;
	cache.signatures = callableTools.map((tool) => {
		const meta = metaByName.get(tool.name);
		return {
			name: tool.name,
			description: tool.description,
			parameters: tool.parameters,
			outputSchema: (tool as AgentTool & { outputSchema?: unknown }).outputSchema,
			namespace: meta?.namespace,
			promptGuidelines: meta?.promptGuidelines ? [...meta.promptGuidelines] : undefined,
		};
	});
	return catalog;
}

/**
 * Build a per-cell bridge for calling Pi and MCP tools inside the Node.js REPL
 * via Pi's native `ctx.executeTool()` pipeline.
 */
export function createReplToolBridge(options: CreateReplToolBridgeOptions): ReplToolBridge {
	const { toolCallId, callableTools, toolMetadata, executeTool, signal, onCallsUpdate } = options;
	const catalog = options.catalog ?? buildReplToolCatalog(callableTools, toolMetadata);
	const { namespaces, samples, accessKeys, byIdentifier, byRawName, allTools, toolIdentifiers, rawToolNames } = catalog;
	const calls: ReplNestedCallRecord[] = options.calls ?? [];
	const cellController = new AbortController();
	const combinedSignal = signal
		? AbortSignal.any([signal, cellController.signal])
		: cellController.signal;

	const publish = () => {
		onCallsUpdate?.(calls.map((call) => ({ ...call })));
	};

	const entryFor = (rawName: string): ReplToolEntry => {
		const tool = byRawName.get(rawName) ?? byIdentifier.get(rawName);
		const accessKey = (tool ? accessKeys.get(tool.name) : undefined) ?? toToolIdentifier(tool?.name ?? rawName);
		return {
			name: accessKey,
			description: (tool ? samples.get(tool.name) : undefined) ?? "",
		};
	};

	const callers = new Map<string, (args?: unknown) => Promise<unknown>>();
	let nextCallSeq = 0;

	const getOrCreateCaller = (tool: AgentTool) => {
		let fn = callers.get(tool.name);
		if (!fn) {
			fn = async (args: unknown = {}) => {
				if (combinedSignal.aborted) {
					throw new Error("Node REPL cell was cancelled before tool call started.");
				}
				const startedAt = performance.now();
				const record: ReplNestedCallRecord = {
					id: `${toolCallId}:nested:${++nextCallSeq}`,
					name: tool.name,
					args: previewJson(args, ARGS_PREVIEW_CHARS),
					status: "running",
				};
				calls.push(record);
				publish();
				try {
					const outcome = await executeTool(tool.name, args ?? {}, {
						signal: combinedSignal,
						parentToolCallId: toolCallId,
					});
					record.id = outcome.toolCall?.id ?? record.id;
					record.durationMs = performance.now() - startedAt;
					if (outcome.isError) {
						record.status = combinedSignal.aborted ? "cancelled" : "error";
						record.error = truncateText(
							textOfOutcome(outcome) || `Tool "${tool.name}" failed`,
							ERROR_PREVIEW_CHARS,
						);
					} else {
						record.status = "ok";
					}
					publish();
					return outcomeToScriptValue(tool, outcome);
				} catch (error) {
					record.durationMs = performance.now() - startedAt;
					record.status = combinedSignal.aborted ? "cancelled" : "error";
					record.error = truncateText(
						error instanceof Error ? error.message : String(error),
						ERROR_PREVIEW_CHARS,
					);
					publish();
					throw error;
				}
			};
			callers.set(tool.name, fn);
		}
		return fn;
	};

	return {
		catalogId: catalog.id,
		allTools,
		toolIdentifiers,
		rawToolNames,
		getToolCaller(property: string): ((args?: unknown) => Promise<unknown>) | undefined {
			const tool = byRawName.get(property) ?? byIdentifier.get(property);
			return tool ? getOrCreateCaller(tool) : undefined;
		},
		async searchTools(
			query: string,
			searchOptions?: { limit?: number; namespace?: string },
		): Promise<ReplToolEntry[]> {
			if (typeof query !== "string") {
				throw new Error("searchTools() expects a query string");
			}
			const limit = searchOptions?.limit ?? DEFAULT_SEARCH_LIMIT;
			if (typeof limit !== "number" || !Number.isInteger(limit) || limit <= 0) {
				throw new Error("searchTools() limit must be a positive integer");
			}
			const namespace = searchOptions?.namespace;
			if (namespace !== undefined && namespace !== null && typeof namespace !== "string") {
				throw new Error("searchTools() namespace must be a string");
			}
			const trimmedQuery = query.trim();
			if (!trimmedQuery) return [];

			const cacheKey = `${namespace ?? ""}\0${limit}\0${trimmedQuery}`;
			const cached = catalog.searchCache.get(cacheKey);
			if (cached) return cached.map(entryFor);

			const candidates = namespace
				? catalog.searchDocs.filter((doc) => Boolean(doc.namespace && matchesNamespace(doc.namespace, namespace)))
				: catalog.searchDocs;
			if (candidates.length === 0) return [];

			const matchedNames = rankToolsBm25(candidates, trimmedQuery, limit);
			if (catalog.searchCache.size >= MAX_SEARCH_CACHE_ENTRIES) {
				const oldestKey = catalog.searchCache.keys().next().value;
				if (oldestKey !== undefined) catalog.searchCache.delete(oldestKey);
			}
			catalog.searchCache.set(cacheKey, matchedNames);
			return matchedNames.map(entryFor);
		},
		async describeTool(name: string): Promise<string | undefined> {
			if (typeof name !== "string") {
				throw new Error("describeTool() expects a tool name");
			}
			const tool = byRawName.get(name) ?? byIdentifier.get(name);
			return tool ? samples.get(tool.name) : undefined;
		},
		async describeNamespace(name: string): Promise<ReplNamespaceInfo | undefined> {
			if (typeof name !== "string") {
				throw new Error("describeNamespace() expects a namespace name");
			}
			let namespace: ToolNamespace | undefined;
			const tools: string[] = [];
			for (const tool of catalog.callableTools) {
				const ns = namespaces.get(tool.name);
				if (!ns || !matchesNamespace(ns, name)) continue;
				namespace ??= ns;
				tools.push(accessKeys.get(tool.name) ?? toToolIdentifier(tool.name));
			}
			if (!namespace) return undefined;
			return {
				name: namespace.name,
				...(namespace.description ? { description: namespace.description } : {}),
				...(namespace.instructions ? { instructions: namespace.instructions } : {}),
				tools,
			};
		},
		cancelPending(): void {
			if (!cellController.signal.aborted) {
				cellController.abort();
			}
			for (const call of calls) {
				if (call.status === "running") call.status = "cancelled";
			}
		},
		getCalls(): ReplNestedCallRecord[] {
			return calls.map((call) => ({ ...call }));
		},
	};
}
