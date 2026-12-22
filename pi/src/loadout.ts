import type { AgentTool } from "@earendil-works/pi-agent-core";
import type {
	PendingNamespace,
	ToolInfo,
	ToolLoadout,
	ToolLoadoutChanges,
} from "@earendil-works/pi-coding-agent";
import { buildFreeformInputDescription } from "./freeform.ts";
import { buildCodemodeDescription, CODEMODE_TOOL_NAME, type ReplMode } from "./prompt.ts";
import { describeToolOutput, toCodemodeIdentifier } from "./vendor/pi-codemode/declarations.js";
import {
	codemodeSection,
	type DiscoveryCatalog,
	type DiscoveryNamespace,
	type DiscoveryTool,
} from "./vendor/pi-codemode/discovery.js";
import type { CodemodeJsonSchema, CodemodeTool } from "./vendor/pi-codemode/types.js";

/**
 * Default estimated token budget for inlining non-direct `codemode` tool declarations in the
 * `<codemode>` prompt section (matches Pi 1.10 `codemode.inlineBudget: 0`). Active `direct`
 * tools hidden in `only` / `pure` are always inlined regardless of budget.
 */
export const DEFAULT_CODEMODE_INLINE_BUDGET = 0;

/** Pi built-in file/shell tools excluded in `mode: "pure"` (MCP and extension tools remain available). */
export const PURE_EXCLUDED_BUILTIN_TOOLS = new Set([
	"read",
	"bash",
	"powershell",
	"edit",
	"write",
	"grep",
	"find",
	"ls",
]);

const DISCOVERY_GLOBALS_RE = /\b(api|searchTools|describeNamespace|describeTool|ALL_TOOLS)\b/;
const TEXT_OUTPUT_SCHEMA: CodemodeJsonSchema = { type: "string" };

/** Single source of truth for whether a tool is callable from REPL scripts in the given mode. */
export function isExposedReplTool(name: string, mode: ReplMode): boolean {
	return name !== CODEMODE_TOOL_NAME && !(mode === "pure" && PURE_EXCLUDED_BUILTIN_TOOLS.has(name));
}

/**
 * Determine which tools a REPL script may reach (`ToolDefinition.reachesTools` fallback for Pi < 1.10
 * without `getPendingNamespaces`): returns `"all"` when the script uses any discovery global,
 * otherwise identifier tokens from the source.
 */
export function getScriptReach(code: unknown): "all" | string[] {
	if (typeof code !== "string") return [];
	return DISCOVERY_GLOBALS_RE.test(code) ? "all" : (code.match(/\w+/g) ?? []);
}

/**
 * Convert a Pi tool into a `CodemodeTool` declaration carrying its prompt guidelines
 * (matches Pi 1.10 `toCodemodeDeclaration`). Tools without `outputSchema` resolve to text.
 */
export function toCodemodeDeclaration(
	tool: {
		readonly name: string;
		readonly description?: string;
		readonly parameters?: unknown;
		readonly outputSchema?: unknown;
	},
	guidelines: readonly string[] = [],
): CodemodeTool {
	const baseDesc = (tool.description ?? "").trim();
	const bullets = guidelines.flatMap((guideline) => (guideline.trim() ? [`- ${guideline.trim()}`] : []));
	return {
		name: tool.name,
		description:
			bullets.length > 0
				? baseDesc
					? `${baseDesc}\n\n${bullets.join("\n")}`
					: bullets.join("\n")
				: (tool.description ?? ""),
		inputSchema: tool.parameters as CodemodeJsonSchema | undefined,
		outputSchema: (tool.outputSchema ?? TEXT_OUTPUT_SCHEMA) as CodemodeJsonSchema,
	};
}

function describeScriptCall(tool: AgentTool): string | undefined {
	const output = describeToolOutput(tool.name, toCodemodeDeclaration(tool).outputSchema);
	if (output === undefined) return undefined;
	const baseDesc = (tool.description ?? "").trim();
	const suffix = `Codemode: \`tools.${toCodemodeIdentifier(tool.name)}(args)\` resolves to ${output}.`;
	return baseDesc ? `${baseDesc}\n\n${suffix}` : suffix;
}

export interface ReplCodemodeSectionResult {
	section: string | undefined;
	/** Active exposed `direct` tools included in this section (used to align `hiddenDeclarations`). */
	listedDirectTools: Set<string>;
}

/**
 * Build the `<codemode>` system prompt section matching Pi 1.10 `createCodemodeSection()`,
 * together with the set of active exposed `direct` tools it covers:
 * - `on`: lists non-direct tools (`codemode` and `deferred` namespaces) and pending namespaces.
 * - `only`: also force-inlines active `direct` tools (whose declarations are hidden from requests).
 * - `pure`: same as `only` with Pi's built-in file/shell tools excluded.
 */
export function prepareReplCodemodeSection(
	tools: readonly ToolInfo[],
	pending: readonly PendingNamespace[],
	active: ReadonlySet<string>,
	mode: ReplMode,
	budget: number,
): ReplCodemodeSectionResult {
	const exposed = tools.filter((tool) => isExposedReplTool(tool.name, mode));
	const listedDirectTools = new Set(
		exposed
			.filter((tool) => tool.exposure === "direct" && active.has(tool.name))
			.map((tool) => tool.name),
	);
	const hidden = (tool: ToolInfo) => (mode === "only" || mode === "pure") && listedDirectTools.has(tool.name);
	const listed = exposed.filter(
		(tool) => tool.exposure === "codemode" || tool.exposure === "deferred" || hidden(tool),
	);
	const namespaces = new Map<string, DiscoveryNamespace>(
		listed.flatMap((tool) => (tool.namespace ? [[tool.namespace.name, tool.namespace]] : [])),
	);
	for (const { namespace } of pending) {
		namespaces.set(namespace.name, { ...(namespaces.get(namespace.name) ?? namespace), pending: true });
	}
	const catalog: DiscoveryCatalog = {
		tools: listed
			.filter((tool) => tool.exposure !== "deferred")
			.map((tool): DiscoveryTool => ({
				...toCodemodeDeclaration(tool, tool.promptGuidelines ?? []),
				namespace: tool.namespace?.name,
			})),
		namespaces: [...namespaces.values()],
	};
	const section = codemodeSection(catalog, budget, new Set(listed.filter(hidden).map((tool) => tool.name)));
	return { section, listedDirectTools };
}

/** Convenience wrapper returning only the rendered `<codemode>` section string. */
export function createReplCodemodeSection(
	tools: readonly ToolInfo[],
	pending: readonly PendingNamespace[],
	active: ReadonlySet<string>,
	mode: ReplMode,
	budget: number,
): string | undefined {
	return prepareReplCodemodeSection(tools, pending, active, mode, budget).section;
}

export interface PrepareReplLoadoutOptions {
	mode: ReplMode;
	modelReference?: string;
	freeform?: boolean;
	inlineBudget?: number;
	defaultTimeout?: number;
	maxViewChars?: number;
	/**
	 * When true (Pi 1.9+ with `systemPromptOptions.sections`), the catalog lives in the `<codemode>`
	 * system prompt section and `codemode.description` stays fixed. Set false to fall back to
	 * embedding the catalog inside `codemode.description` on older Pi versions.
	 */
	usePromptSection?: boolean;
	/** Active `direct` tools when the `<codemode>` section was last built (mirrors Pi 1.10 `getListedTools`). */
	listedDirectTools?: ReadonlySet<string>;
	/** Pending namespaces (e.g. connecting MCP servers) reachable from scripts. */
	pendingNamespaces?: readonly PendingNamespace[];
}

/**
 * Native Pi `ToolDefinition.prepareLoadout` implementation for `pi-repl-mode`:
 * - `mode: "on"`: keeps direct tools declared (annotating those with non-text `outputSchema` on how scripts call them).
 * - `mode: "only"`: hides active direct tool declarations; the `<codemode>` section lists them inline.
 * - `mode: "pure"`: hides active direct tool declarations and excludes Pi's built-in file/shell tools, keeping MCP & extension tools.
 */
export function prepareReplLoadout(loadout: ToolLoadout, options: PrepareReplLoadoutOptions): ToolLoadoutChanges {
	const mode = options.mode;
	const pending = options.pendingNamespaces ?? [];
	const isDirect = (tool: AgentTool) => loadout.getExposure(tool.name) === "direct";
	const allCallable = loadout.callable.filter((tool) => tool.name !== CODEMODE_TOOL_NAME);
	const exposedCallable = allCallable.filter((tool) => isExposedReplTool(tool.name, mode));
	const exposedNames = new Set(exposedCallable.map((tool) => tool.name));
	const declaredNames = new Set(loadout.declared.map((tool) => tool.name));
	const descriptions: Record<string, string> = {};

	if (mode === "on") {
		for (const tool of loadout.declared) {
			if (exposedNames.has(tool.name)) {
				const desc = describeScriptCall(tool);
				if (desc !== undefined) descriptions[tool.name] = desc;
			}
		}
	}

	let fallbackSection = "";
	if (options.usePromptSection === false) {
		const toolInfos: ToolInfo[] = exposedCallable.map((tool) => ({
			name: tool.name,
			description: tool.description,
			parameters: tool.parameters,
			outputSchema: (tool as AgentTool & { outputSchema?: unknown }).outputSchema,
			promptGuidelines: [...loadout.getPromptGuidelines(tool.name)],
			exposure: loadout.getExposure(tool.name),
			namespace: loadout.getNamespace(tool.name),
		})) as ToolInfo[];
		fallbackSection =
			createReplCodemodeSection(
				toolInfos,
				pending,
				declaredNames,
				mode,
				options.inlineBudget ?? DEFAULT_CODEMODE_INLINE_BUDGET,
			) ?? "";
	}

	const reference = [options.modelReference, fallbackSection].filter(Boolean).join("\n\n");
	descriptions[CODEMODE_TOOL_NAME] = buildCodemodeDescription(reference, {
		hasCallableTools: exposedCallable.length > 0 || pending.length > 0,
		maxViewChars: options.maxViewChars,
	});

	if (options.freeform) {
		descriptions[CODEMODE_TOOL_NAME] = `${buildFreeformInputDescription(options.defaultTimeout)}\n${descriptions[CODEMODE_TOOL_NAME]}`;
	}

	const listedDirect = options.listedDirectTools;
	return {
		descriptions,
		hiddenDeclarations:
			mode === "only" || mode === "pure"
				? allCallable
						.filter((tool) => {
							if (!isDirect(tool) || !declaredNames.has(tool.name)) return false;
							if (!isExposedReplTool(tool.name, mode)) return true;
							return listedDirect?.has(tool.name) ?? true;
						})
						.map((tool) => tool.name)
				: [],
	};
}

/**
 * Native Pi 1.11+ `ToolDefinition.directCallError` implementation for `pi-repl-mode`:
 * when the model directly calls a tool only reachable from REPL scripts (e.g. a `codemode`
 * tool or an unloaded `deferred` / MCP tool), guide it to `await tools.<id>(args)` in
 * `codemode` instead of returning a generic "Tool X not found".
 *
 * Leaves active `declared` tools alone (e.g. a tool activated mid-turn by `tool_search` in a
 * sequential batch) and excludes tools filtered out of REPL scripts by `isExposedReplTool`
 * (such as built-in file/shell tools in `mode: "pure"`).
 */
export function getReplDirectCallError(
	name: string,
	loadout: ToolLoadout,
	mode: ReplMode,
): string | undefined {
	if (loadout.declared.some((tool) => tool.name === name)) return undefined;
	if (!isExposedReplTool(name, mode)) return undefined;
	if (!loadout.callable.some((tool) => tool.name === name)) return undefined;
	return `Tool ${name} is not available as a direct tool call: call it from a ${CODEMODE_TOOL_NAME} script, as \`await tools.${toCodemodeIdentifier(name)}(args)\``;
}
