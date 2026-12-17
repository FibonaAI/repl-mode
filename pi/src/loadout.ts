import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ToolLoadout, ToolLoadoutChanges, ToolNamespace } from "@earendil-works/pi-coding-agent";
import { FREEFORM_INPUT_DESCRIPTION } from "./freeform.ts";
import { buildCodemodeDescription, CODEMODE_TOOL_NAME, type ReplMode } from "./prompt.ts";

export const DEFAULT_CODEMODE_INLINE_BUDGET = 3000;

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

const CHARS_PER_TOKEN = 4;
const DEFAULT_INPUT_SCHEMA_MAX_CHARS = 16_000;
const MAX_REF_EXPANSIONS = 32;
const MAX_TAG_CHARS = 80;
const SCHEMA_INDENT = "  ";
const LINE_TERMINATORS_RE = /[\r\n\u2028\u2029]/g;
const TAG_KEYWORDS = [
	"minimum",
	"exclusiveMinimum",
	"maximum",
	"exclusiveMaximum",
	"multipleOf",
	"minLength",
	"maxLength",
	"pattern",
	"format",
	"minItems",
	"maxItems",
] as const;
const LOWER_BOUNDS = new Set<string>(["minimum", "exclusiveMinimum", "minLength", "minItems"]);
const UPPER_BOUNDS = new Set<string>(["maximum", "exclusiveMaximum", "maxLength", "maxItems"]);
const JS_IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const DISCOVERY_GLOBALS_RE = /\b(searchTools|describeNamespace|describeTool|ALL_TOOLS)\b/;
const TEXT_OUTPUT_SCHEMA = { type: "string" } as const;

/** Normalize any Pi / MCP tool name into a valid JavaScript identifier (matching Pi codemode). */
export function toToolIdentifier(name: string): string {
	return name.replace(/[^A-Za-z0-9_$]/g, "_");
}

/**
 * Assign each callable tool a unique `tools` access key:
 * - Tools whose raw name is already a valid JS identifier keep it verbatim.
 * - Other tools take `toToolIdentifier(name)` unless that identifier is already taken
 *   by another tool, in which case they retain their raw name (`tools["..."]`).
 */
export function assignToolAccessKeys(tools: readonly AgentTool[]): Map<string, string> {
	const accessKeys = new Map<string, string>();
	const used = new Set<string>();

	for (const tool of tools) {
		if (JS_IDENTIFIER_RE.test(tool.name) && !used.has(tool.name)) {
			accessKeys.set(tool.name, tool.name);
			used.add(tool.name);
		}
	}

	for (const tool of tools) {
		if (accessKeys.has(tool.name)) continue;
		const candidate = toToolIdentifier(tool.name);
		if (JS_IDENTIFIER_RE.test(candidate) && !used.has(candidate)) {
			accessKeys.set(tool.name, candidate);
			used.add(candidate);
		} else {
			accessKeys.set(tool.name, tool.name);
			used.add(tool.name);
		}
	}

	return accessKeys;
}

interface SchemaWalkState {
	root: unknown;
	resolving: Set<string>;
	expansions: number;
	tags: boolean;
}

/**
 * Determine which tools a REPL script may reach (`ToolDefinition.reachesTools`):
 * returns `"all"` when the script uses any discovery global, otherwise identifier
 * tokens from the source.
 */
export function getScriptReach(code: unknown): "all" | string[] {
	if (typeof code !== "string") return [];
	return DISCOVERY_GLOBALS_RE.test(code) ? "all" : (code.match(/\w+/g) ?? []);
}

function resolveLocalRef(ref: string, root: unknown): unknown {
	if (ref !== "#" && !ref.startsWith("#/")) return undefined;
	let current: unknown = root;
	for (const segment of ref.slice(2).split("/").filter(Boolean)) {
		let decoded: string;
		try {
			decoded = decodeURIComponent(segment);
		} catch {
			return undefined;
		}
		const key = decoded.replaceAll("~1", "/").replaceAll("~0", "~");
		if (typeof current !== "object" || current === null || Array.isArray(current) || !(key in current)) {
			return undefined;
		}
		current = (current as Record<string, unknown>)[key];
	}
	return current;
}

function followRef(schema: unknown, root: unknown): unknown {
	const seen = new Set<unknown>();
	let current = schema;
	while (typeof current === "object" && current !== null && !Array.isArray(current) && !seen.has(current)) {
		const ref = (current as Record<string, unknown>).$ref;
		if (typeof ref !== "string") break;
		const target = resolveLocalRef(ref, root);
		if (target === undefined) break;
		seen.add(current);
		current = target;
	}
	return current;
}

function formatPropertyKey(name: string): string {
	return JS_IDENTIFIER_RE.test(name) ? name : JSON.stringify(name);
}

function dedupeUnion(types: string[]): string {
	const unique = [...new Set(types)];
	if (unique.includes("unknown")) return "unknown";
	return unique.length === 0 ? "never" : unique.join(" | ");
}

function descriptionOf(property: unknown): string {
	if (typeof property !== "object" || property === null || Array.isArray(property)) return "";
	const desc = (property as Record<string, unknown>).description;
	return typeof desc === "string" ? desc.trim() : "";
}

function constraintTags(schema: unknown): string {
	if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return "";
	const property = schema as Record<string, unknown>;
	const variants = Array.isArray(property.anyOf) ? property.anyOf : property.oneOf;
	const nonNull = Array.isArray(variants)
		? variants.filter((variant) => (variant as Record<string, unknown> | null | undefined)?.type !== "null")
		: [];
	const branch = nonNull.length === 1 ? nonNull[0] : undefined;
	const branches: Record<string, unknown>[] =
		typeof branch === "object" && branch !== null && !Array.isArray(branch)
			? [property, branch as Record<string, unknown>]
			: [property];

	const schemas: Record<string, unknown>[] = branches.map((entry) => ({
		...entry,
		...(entry.exclusiveMinimum === true ? { minimum: undefined, exclusiveMinimum: entry.minimum } : {}),
		...(entry.exclusiveMaximum === true ? { maximum: undefined, exclusiveMaximum: entry.maximum } : {}),
	}));

	const tags: string[] = [];
	const isInteger = (type: unknown) => type === "integer" || (Array.isArray(type) && type.includes("integer"));
	if (schemas.some((entry) => isInteger(entry.type))) tags.push("@integer");

	for (const keyword of TAG_KEYWORDS) {
		const values = schemas.map((entry) => entry[keyword]);
		if (LOWER_BOUNDS.has(keyword) || UPPER_BOUNDS.has(keyword)) {
			const numbers = values.filter((value): value is number => typeof value === "number");
			if (numbers.length === 0) continue;
			tags.push(`@${keyword} ${LOWER_BOUNDS.has(keyword) ? Math.max(...numbers) : Math.min(...numbers)}`);
			continue;
		}
		for (const value of new Set(values)) {
			if (typeof value === "number" || typeof value === "string") tags.push(`@${keyword} ${value}`);
		}
	}

	if (schemas.some((entry) => entry.uniqueItems === true)) tags.push("@uniqueItems");
	if (property.default !== undefined && property.default !== null) {
		const renderedDefault = JSON.stringify(property.default);
		if (renderedDefault !== undefined) tags.push(`@default ${renderedDefault}`);
	}
	if (property.deprecated === true) tags.push("@deprecated");

	return tags
		.filter((tag) => tag.length <= MAX_TAG_CHARS)
		.map((tag) => tag.replace(LINE_TERMINATORS_RE, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`))
		.join(" ");
}

function arrayTsType(obj: Record<string, unknown>, state: SchemaWalkState): string {
	if (obj.items !== undefined && !Array.isArray(obj.items)) {
		return `Array<${toTsType(obj.items, state)}>`;
	}
	const tuple = Array.isArray(obj.prefixItems) ? obj.prefixItems : Array.isArray(obj.items) ? obj.items : [];
	if (tuple.length > 0) return `[${tuple.map((item) => toTsType(item, state)).join(", ")}]`;
	return "unknown[]";
}

function objectTsType(obj: Record<string, unknown>, state: SchemaWalkState): string {
	const props =
		typeof obj.properties === "object" && obj.properties !== null && !Array.isArray(obj.properties)
			? (obj.properties as Record<string, unknown>)
			: {};
	const required = new Set(Array.isArray(obj.required) ? obj.required.filter((k): k is string => typeof k === "string") : []);
	const names = Object.keys(props).sort();
	const members = names.map((key) => `${formatPropertyKey(key)}${required.has(key) ? "" : "?"}: ${toTsType(props[key], state)};`);

	const additional = obj.additionalProperties;
	if (additional !== undefined && additional !== false) {
		const extraType = additional === true ? "unknown" : toTsType(additional, state);
		members.push(`[key: string]: ${extraType};`);
	} else if (additional === undefined && names.length === 0) {
		members.push("[key: string]: unknown;");
	}

	if (members.length === 0) return "{}";

	const comments = names.map((name) => {
		const lines = descriptionOf(props[name])
			.split(LINE_TERMINATORS_RE)
			.map((line) => line.trim())
			.filter(Boolean);
		const tags = state.tags ? constraintTags(props[name]) : "";
		return tags ? [...lines, tags] : lines;
	});

	if (!comments.some((comment) => comment.length > 0)) {
		return `{ ${members.join(" ")} }`;
	}

	const lines = ["{"];
	comments.forEach((comment, index) => {
		for (const line of comment) lines.push(`${SCHEMA_INDENT}// ${line}`);
		lines.push(`${SCHEMA_INDENT}${members[index].replaceAll("\n", `\n${SCHEMA_INDENT}`)}`);
	});
	for (const member of members.slice(names.length)) {
		lines.push(`${SCHEMA_INDENT}${member}`);
	}
	lines.push("}");
	return lines.join("\n");
}

function toTsType(schema: unknown, state: SchemaWalkState): string {
	if (schema === true) return "unknown";
	if (schema === false) return "never";
	if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return "unknown";

	const obj = schema as Record<string, unknown>;
	if (typeof obj.$ref === "string") {
		if (state.resolving.has(obj.$ref) || state.expansions >= MAX_REF_EXPANSIONS) return "unknown";
		const target = resolveLocalRef(obj.$ref, state.root);
		if (target === undefined) return "unknown";
		state.expansions++;
		state.resolving.add(obj.$ref);
		try {
			return toTsType(target, state);
		} finally {
			state.resolving.delete(obj.$ref);
		}
	}

	if ("const" in obj) return JSON.stringify(obj.const) ?? "unknown";
	if (Array.isArray(obj.enum) && obj.enum.length > 0) {
		return dedupeUnion(obj.enum.map((value) => JSON.stringify(value) ?? "unknown"));
	}

	const unionVariants = Array.isArray(obj.anyOf)
		? obj.anyOf
		: Array.isArray(obj.oneOf)
			? obj.oneOf
			: undefined;
	if (unionVariants && unionVariants.length > 0) {
		return dedupeUnion(unionVariants.map((variant) => toTsType(variant, state)));
	}

	if (Array.isArray(obj.allOf) && obj.allOf.length > 0) {
		const parts = obj.allOf.map((part) => toTsType(part, state)).filter((part) => part !== "unknown");
		return parts.length === 0
			? "unknown"
			: parts.map((part) => (part.includes(" | ") ? `(${part})` : part)).join(" & ");
	}

	const rawType = obj.type;
	if (Array.isArray(rawType)) {
		return dedupeUnion(rawType.map((entry) => toTsType({ ...obj, type: entry }, state)));
	}

	switch (rawType) {
		case "string":
			return "string";
		case "number":
		case "integer":
			return "number";
		case "boolean":
			return "boolean";
		case "null":
			return "null";
		case "array":
			return arrayTsType(obj, state);
		case "object":
			return objectTsType(obj, state);
		case undefined:
			if ("properties" in obj || "additionalProperties" in obj || "required" in obj) {
				return objectTsType(obj, state);
			}
			if ("items" in obj || "prefixItems" in obj) {
				return arrayTsType(obj, state);
			}
			return "unknown";
		default:
			return "unknown";
	}
}

function schemaToType(schema: unknown, maxChars?: number): string {
	if (schema === undefined) return "unknown";
	const render = (tags: boolean) => toTsType(schema, { root: schema, resolving: new Set(), expansions: 0, tags });
	const rendered = render(true);
	if (maxChars === undefined || rendered.length <= maxChars) return rendered;
	const untagged = render(false);
	return untagged.length <= maxChars ? untagged : "unknown";
}

function describeFields(schema: unknown, root: unknown, depth: number): string | undefined {
	const resolved = followRef(schema, root);
	if (typeof resolved !== "object" || resolved === null || Array.isArray(resolved)) return undefined;
	const obj = resolved as Record<string, unknown>;
	const props =
		typeof obj.properties === "object" && obj.properties !== null && !Array.isArray(obj.properties)
			? (obj.properties as Record<string, unknown>)
			: undefined;
	if ((obj.type !== "object" && !props) || !props) return undefined;
	const keys = Object.keys(props);
	if (keys.length === 0) return undefined;
	const required = new Set(Array.isArray(obj.required) ? obj.required.filter((k): k is string => typeof k === "string") : []);
	const fields = keys.map((name) => {
		const field = followRef(props[name], root);
		if (typeof field === "object" && field !== null && !Array.isArray(field) && "const" in field) {
			return `${name}: ${JSON.stringify((field as Record<string, unknown>).const)}`;
		}
		const nested = depth > 0 ? describeFields(field, root, depth - 1) : undefined;
		return `${name}${required.has(name) ? "" : "?"}${nested ? `: ${nested}` : ""}`;
	});
	return `{ ${fields.join(", ")} }`;
}

function describeUnionFields(schema: unknown, root: unknown): string | undefined {
	const resolved = followRef(schema, root);
	if (typeof resolved !== "object" || resolved === null || Array.isArray(resolved)) return undefined;
	const obj = resolved as Record<string, unknown>;
	const variants = Array.isArray(obj.anyOf) ? obj.anyOf : Array.isArray(obj.oneOf) ? obj.oneOf : undefined;
	if (!variants || variants.length === 0) return undefined;
	const described = variants.map((variant) => describeFields(variant, root, 0));
	return described.every((item): item is string => item !== undefined) ? described.join(" | ") : undefined;
}

function describeOutput(name: string, schema: unknown): string {
	const outputType = schemaToType(schema);
	if (outputType === "string") return "a string";
	const fields = schema === undefined ? undefined : (describeFields(schema, schema, 1) ?? describeUnionFields(schema, schema));
	if (fields) return `\`${fields}\``;
	if (!outputType.includes("\n") && outputType.length <= 120) return `\`${outputType}\``;
	return `a value; \`await describeTool(${JSON.stringify(name)})\` shows its type`;
}

function describeScriptCall(tool: AgentTool, accessKey?: string): string {
	const key = accessKey ?? toToolIdentifier(tool.name);
	const callExpr = JS_IDENTIFIER_RE.test(key) ? `tools.${key}(args)` : `tools[${JSON.stringify(key)}](args)`;
	const outputSchema = (tool as AgentTool & { outputSchema?: unknown }).outputSchema ?? TEXT_OUTPUT_SCHEMA;
	const baseDesc = (tool.description ?? "").trim();
	const suffix = `Codemode: \`${callExpr}\` resolves to ${describeOutput(tool.name, outputSchema)}.`;
	return baseDesc ? `${baseDesc}\n\n${suffix}` : suffix;
}

export function renderToolSection(
	tool: AgentTool,
	guidelines: readonly string[] = [],
	accessKey?: string,
): string {
	const key = accessKey ?? toToolIdentifier(tool.name);
	const heading = key === tool.name ? `### \`${key}\`` : `### \`${key}\` (\`${tool.name}\`)`;
	const baseDesc = (tool.description ?? "").trim();
	const bullets = guidelines.flatMap((line) => (line.trim() ? [`- ${line.trim()}`] : []));
	const descParts = [baseDesc, bullets.join("\n")].filter(Boolean);
	const inputType = schemaToType(tool.parameters, DEFAULT_INPUT_SCHEMA_MAX_CHARS);
	const outputSchema = (tool as AgentTool & { outputSchema?: unknown }).outputSchema ?? TEXT_OUTPUT_SCHEMA;
	const outputType = schemaToType(outputSchema);
	const memberName = formatPropertyKey(key);
	const declaration = `declare const tools: { ${memberName}(args: ${inputType}): Promise<${outputType}>; };`;
	const header = descParts.length > 0 ? `${heading}\n${descParts.join("\n\n")}` : heading;
	return `${header}\n\ncodemode tool declaration:\n\`\`\`ts\n${declaration}\n\`\`\``;
}

interface CatalogEntry {
	name: string;
	section: string;
	cost: number;
}

interface CatalogGroup {
	namespace?: ToolNamespace;
	entries: CatalogEntry[];
}

function selectCatalogWithinBudget(groups: readonly CatalogGroup[], budget: number | undefined): Set<string> {
	if (budget === undefined) {
		return new Set(groups.flatMap((group) => group.entries.map((entry) => entry.name)));
	}
	const queues = groups.map((group) => [...group.entries].sort((a, b) => a.cost - b.cost));
	const shown = new Set<string>();
	let remaining = budget;
	let active = queues.filter((queue) => queue.length > 0);
	while (active.length > 0) {
		active = active.filter((queue) => {
			const next = queue[0];
			if (!next || next.cost > remaining) return false;
			remaining -= next.cost;
			shown.add(next.name);
			queue.shift();
			return queue.length > 0;
		});
	}
	return shown;
}

function buildNestedCatalogSection(
	tools: readonly AgentTool[],
	options: {
		accessKeys: ReadonlyMap<string, string>;
		namespaces: ReadonlyMap<string, ToolNamespace>;
		guidelines: ReadonlyMap<string, readonly string[]>;
		deferred: ReadonlySet<string>;
		inlineBudget: number | undefined;
	},
): string {
	const nonDeferred = tools.filter((tool) => !options.deferred.has(tool.name));
	if (nonDeferred.length === 0) return "";

	const ungrouped: CatalogEntry[] = [];
	const byNamespace = new Map<string, CatalogGroup>();

	for (const tool of nonDeferred) {
		const section = renderToolSection(
			tool,
			options.guidelines.get(tool.name) ?? [],
			options.accessKeys.get(tool.name),
		);
		const entry: CatalogEntry = {
			name: tool.name,
			section,
			cost: Math.ceil(section.length / CHARS_PER_TOKEN),
		};
		const ns = options.namespaces.get(tool.name);
		if (!ns) {
			ungrouped.push(entry);
		} else {
			let group = byNamespace.get(ns.name);
			if (!group) {
				group = { namespace: ns, entries: [] };
				byNamespace.set(ns.name, group);
			}
			group.entries.push(entry);
		}
	}

	const groups: CatalogGroup[] = [
		...(ungrouped.length > 0 ? [{ entries: ungrouped }] : []),
		...[...byNamespace.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, group]) => group),
	];

	const shown = selectCatalogWithinBudget(groups, options.inlineBudget);
	const parts: string[] = [];

	for (const group of groups) {
		const visible = group.entries.filter((entry) => shown.has(entry.name));
		if (group.namespace) {
			const listing =
				visible.length === group.entries.length
					? ""
					: visible.length === 0
						? " (tools not listed)"
						: " (some tools not listed)";
			const desc = group.namespace.description?.trim();
			parts.push(`## ${group.namespace.name}${listing}${desc ? `\n${desc}` : ""}`);
		}
		for (const entry of visible) {
			parts.push(entry.section);
		}
	}

	return parts.length > 0 ? `Nested tools:\n\n${parts.join("\n\n")}` : "";
}

export interface PrepareReplLoadoutOptions {
	mode: ReplMode;
	freeform?: boolean;
	inlineBudget?: number;
}

/**
 * Native Pi `ToolDefinition.prepareLoadout` implementation for `pi-repl-mode`.
 * - `mode: "on"`: keeps direct tools declared (annotating how scripts call them) and lists non-direct tools in `codemode`.
 * - `mode: "only"`: lists all non-deferred callable tools in `codemode` and hides direct tool declarations.
 * - `mode: "pure"`: hides direct tool declarations and excludes Pi's built-in file/shell tools from `codemode`, keeping MCP & extension tools.
 */
export function prepareReplLoadout(loadout: ToolLoadout, options: PrepareReplLoadoutOptions): ToolLoadoutChanges {
	const mode = options.mode;
	const isDirect = (tool: AgentTool) => loadout.getExposure(tool.name) === "direct";
	const allCallable = loadout.callable.filter((tool) => tool.name !== CODEMODE_TOOL_NAME);
	const exposedCallable =
		mode === "pure"
			? allCallable.filter((tool) => !PURE_EXCLUDED_BUILTIN_TOOLS.has(tool.name))
			: allCallable;
	const exposedNames = new Set(exposedCallable.map((tool) => tool.name));
	const accessKeys = assignToolAccessKeys(exposedCallable);
	const descriptions: Record<string, string> = {};

	if (mode === "on") {
		for (const tool of loadout.declared) {
			if (exposedNames.has(tool.name)) {
				descriptions[tool.name] = describeScriptCall(tool, accessKeys.get(tool.name));
			}
		}
	}

	const listed =
		mode === "only" || mode === "pure"
			? exposedCallable
			: exposedCallable.filter((tool) => !isDirect(tool));
	const namespaces = new Map<string, ToolNamespace>();
	const guidelines = new Map<string, readonly string[]>();
	const deferred = new Set<string>();

	for (const tool of listed) {
		const ns = loadout.getNamespace(tool.name);
		if (ns) namespaces.set(tool.name, ns);
		guidelines.set(tool.name, loadout.getPromptGuidelines(tool.name));
		if (loadout.getExposure(tool.name) === "deferred") deferred.add(tool.name);
	}

	const nestedSection = buildNestedCatalogSection(listed, {
		accessKeys,
		namespaces,
		guidelines,
		deferred,
		inlineBudget: options.inlineBudget ?? DEFAULT_CODEMODE_INLINE_BUDGET,
	});
	descriptions[CODEMODE_TOOL_NAME] = buildCodemodeDescription(nestedSection, {
		hasCallableTools: exposedCallable.length > 0,
	});

	if (options.freeform) {
		descriptions[CODEMODE_TOOL_NAME] = `${FREEFORM_INPUT_DESCRIPTION}\n${descriptions[CODEMODE_TOOL_NAME]}`;
	}

	const declaredNames = new Set(loadout.declared.map((tool) => tool.name));
	return {
		descriptions,
		hiddenDeclarations:
			mode === "only" || mode === "pure"
				? allCallable.filter((tool) => isDirect(tool) && declaredNames.has(tool.name)).map((tool) => tool.name)
				: [],
	};
}
