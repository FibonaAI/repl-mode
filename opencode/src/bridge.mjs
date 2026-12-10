// Inline catalog budget in estimated tokens (~4 characters each), matching pi-repl-mode.
const DEFAULT_INLINE_BUDGET = 3_000;
const estimateTokens = (text) => Math.ceil(text.length / 4);
const SCHEMA_PREVIEW_CHARS = 500;
const DESCRIPTION_PREVIEW_CHARS = 240;

const PRIMARY_TOOL_ORDER = new Map([
  ["read", 0],
  ["edit", 1],
  ["patch", 2],
  ["write", 3],
  ["shell", 4],
  ["grep", 5],
  ["glob", 6],
  ["webfetch", 7],
  ["websearch", 8],
]);

let cachedEffectSchemaModule = null;
let effectSchemaLoaded = false;

export async function initEffectSchema() {
  if (effectSchemaLoaded) return cachedEffectSchemaModule;
  effectSchemaLoaded = true;
  try {
    const mod = await import("effect");
    cachedEffectSchemaModule = mod?.Schema ?? null;
  } catch {
    cachedEffectSchemaModule = null;
  }
  return cachedEffectSchemaModule;
}

export function toToolIdentifier(name) {
  const sanitized = String(name || "").replace(/[^A-Za-z0-9_$]/g, "_");
  if (!sanitized) return "_tool";
  return /^[0-9]/.test(sanitized) ? `_${sanitized}` : sanitized;
}

function isPlainJsonSchema(value) {
  return Boolean(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      (typeof value.type === "string" || typeof value.properties === "object" || Array.isArray(value.anyOf) || Array.isArray(value.oneOf)),
  );
}

/**
 * Synchronously convert an OpenCode v2 tool's `input` (plain JSON Schema or Effect Schema)
 * into a JSON Schema object. Call `await initEffectSchema()` once during plugin `setup(ctx)`.
 */
export function extractToolInputSchemaSync(input, schemaModule = cachedEffectSchemaModule) {
  if (!input) return undefined;
  if (isPlainJsonSchema(input)) return input;
  const Schema = schemaModule;
  if (!Schema) return undefined;
  try {
    if (typeof Schema.toJsonSchemaDocument === "function") {
      const doc = Schema.toJsonSchemaDocument(input);
      if (doc && typeof doc === "object" && doc.schema) {
        return doc.definitions && Object.keys(doc.definitions).length > 0
          ? { ...doc.schema, $defs: doc.definitions }
          : doc.schema;
      }
    }
    if (typeof Schema.JSONSchema?.make === "function") {
      return Schema.JSONSchema.make(input);
    }
  } catch {
    /* Ignore non-convertible schemas; tool remains callable with plain args. */
  }
  return undefined;
}

export async function extractToolInputSchema(input) {
  const Schema = await initEffectSchema();
  return extractToolInputSchemaSync(input, Schema);
}

function compactSchemaPreview(schema, maxChars = SCHEMA_PREVIEW_CHARS) {
  if (!schema || typeof schema !== "object") return "";
  try {
    const raw = JSON.stringify(schema);
    if (!raw) return "";
    return raw.length <= maxChars ? raw : `${raw.slice(0, maxChars - 3)}...`;
  } catch {
    return "";
  }
}

function firstLineSummary(text, maxChars = DESCRIPTION_PREVIEW_CHARS) {
  const clean = String(text || "").trim().replace(/\s+/g, " ");
  if (!clean) return "";
  return clean.length <= maxChars ? clean : `${clean.slice(0, maxChars - 3)}...`;
}

function formatCompactSignature(jsName, schema) {
  const props = schema && typeof schema.properties === "object" && schema.properties ? schema.properties : null;
  if (!props) return `await tools.${jsName}(args)`;
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const fields = Object.entries(props).map(([key, def]) => {
    const type =
      typeof def?.type === "string"
        ? def.type
        : Array.isArray(def?.enum)
          ? def.enum.map((v) => JSON.stringify(v)).join("|")
          : "any";
    return `${key}${required.has(key) ? "" : "?"}: ${type}`;
  });
  return `await tools.${jsName}({ ${fields.join(", ")} })`;
}

function renderToolDetail(entry) {
  const lines = [];
  const desc = String(entry.description || "").trim();
  if (desc) lines.push(desc);
  if (entry.namespace) lines.push(`Namespace: ${entry.namespace}`);
  lines.push(`Call: ${formatCompactSignature(entry.jsName, entry.inputSchema)}`);
  const schemaPreview = compactSchemaPreview(entry.inputSchema, 1600);
  if (schemaPreview) lines.push(`Parameters: ${schemaPreview}`);
  return lines.join("\n\n");
}

function tokenizeQuery(query) {
  return String(query || "")
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter(Boolean);
}

function scoreTool(entry, tokens, namespaceFilter) {
  if (namespaceFilter) {
    const ns = (entry.namespace || "").toLowerCase();
    const filter = namespaceFilter.toLowerCase();
    if (!ns || (ns !== filter && !ns.startsWith(`${filter}.`) && !ns.includes(filter))) {
      return 0;
    }
  }
  if (tokens.length === 0) return 1;
  const idLower = entry.id.toLowerCase();
  const jsLower = entry.jsName.toLowerCase();
  const nsLower = (entry.namespace || "").toLowerCase();
  const descLower = (entry.description || "").toLowerCase();
  let score = 0;
  for (const tok of tokens) {
    if (idLower === tok || jsLower === tok) score += 12;
    else if (idLower.includes(tok) || jsLower.includes(tok)) score += 6;
    else if (nsLower.includes(tok)) score += 4;
    else if (descLower.includes(tok)) score += 2;
  }
  return score;
}

function sortEntriesForInline(entries) {
  return [...entries].sort((a, b) => {
    const aPrimary = PRIMARY_TOOL_ORDER.has(a.id) ? PRIMARY_TOOL_ORDER.get(a.id) : 100;
    const bPrimary = PRIMARY_TOOL_ORDER.has(b.id) ? PRIMARY_TOOL_ORDER.get(b.id) : 100;
    if (aPrimary !== bPrimary) return aPrimary - bPrimary;
    const aInternal = a.id.startsWith("opencode_") || a.id.startsWith("generate_") ? 1 : 0;
    const bInternal = b.id.startsWith("opencode_") || b.id.startsWith("generate_") ? 1 : 0;
    if (aInternal !== bInternal) return aInternal - bInternal;
    return a.jsName.localeCompare(b.jsName);
  });
}

function resultToScriptValue(result) {
  if (result == null) return "";
  if (typeof result === "string") return result;
  if (typeof result.content === "string") return result.content;
  if (Array.isArray(result.content)) {
    const texts = [];
    for (const part of result.content) {
      if (part && typeof part === "object" && part.type === "text" && typeof part.text === "string") {
        texts.push(part.text);
      }
    }
    if (texts.length > 0) return texts.join("\n");
    if (result.output !== undefined) return result.output;
    return result.content;
  }
  if (result.output !== undefined) return result.output;
  return result;
}

/**
 * Build a searchable, callable catalog of bridged OpenCode tools synchronously
 * (safe for OpenCode's synchronous `ctx.tool.transform` callback).
 */
export function buildReplToolCatalogSync(rawTools, { inlineBudget = DEFAULT_INLINE_BUDGET, mode = "on" } = {}) {
  const entries = [];
  const byIdentifier = new Map();
  const byRawId = new Map();
  const namespaces = new Map();
  const usedIdentifiers = new Set();

  const validTools = [];
  for (const tool of rawTools) {
    if (!tool || typeof tool.execute !== "function") continue;
    const id = String(tool.id || tool.name || "").trim();
    if (!id) continue;
    validTools.push({ tool, id });
  }

  // Reserve exact valid JS identifiers first so normalized aliases (e.g. `foo-bar` -> `foo_bar`)
  // never shadow an actual `foo_bar` tool regardless of registration order.
  const exactReserved = new Set();
  for (const { id } of validTools) {
    if (toToolIdentifier(id) === id) exactReserved.add(id);
  }

  for (const { tool, id } of validTools) {
    let jsName = toToolIdentifier(id);
    if (usedIdentifiers.has(jsName) || (jsName !== id && exactReserved.has(jsName))) {
      let suffix = 2;
      while (usedIdentifiers.has(`${jsName}_${suffix}`) || exactReserved.has(`${jsName}_${suffix}`)) suffix += 1;
      jsName = `${jsName}_${suffix}`;
    }
    usedIdentifiers.add(jsName);

    const namespace = typeof tool.options?.namespace === "string" ? tool.options.namespace : undefined;
    const inputSchema = extractToolInputSchemaSync(tool.input);
    const entry = {
      id,
      name: String(tool.name || id),
      jsName,
      namespace,
      description: String(tool.description || ""),
      inputSchema,
      isDirectTopLevel: Boolean(tool.isDirectTopLevel),
      execute: tool.execute,
    };
    entry.detail = renderToolDetail(entry);

    entries.push(entry);
    byIdentifier.set(jsName, entry);
    byRawId.set(id, entry);
    if (namespace) {
      const list = namespaces.get(namespace) ?? [];
      list.push(entry);
      namespaces.set(namespace, list);
    }
  }

  const allToolsList = entries.map((e) =>
    Object.freeze({
      name: e.jsName,
      id: e.id,
      ...(e.namespace ? { namespace: e.namespace } : {}),
      description: firstLineSummary(e.description),
    }),
  );
  const toolIdentifiers = entries.map((e) => e.jsName);

  // Format concise inline catalog for `codemode`'s description.
  const sorted = sortEntriesForInline(entries);
  const lines = [];
  let usedTokens = 0;
  let omittedCount = 0;

  if (mode === "on") {
    const directNames = sorted.filter((e) => e.isDirectTopLevel).map((e) => e.jsName);
    const replOnly = sorted.filter((e) => !e.isDirectTopLevel);
    if (directNames.length > 0) {
      const directLine = `Direct tools also callable via \`tools.<name>(args)\`: ${directNames.join(", ")}.`;
      lines.push(directLine);
      usedTokens += estimateTokens(directLine);
    }
    for (const entry of replOnly) {
      const bullet = `- ${formatCompactSignature(entry.jsName, entry.inputSchema)} — ${firstLineSummary(entry.description, 160)}`;
      if (usedTokens + estimateTokens(bullet) <= inlineBudget) {
        lines.push(bullet);
        usedTokens += estimateTokens(bullet);
      } else {
        omittedCount += 1;
      }
    }
  } else {
    for (const entry of sorted) {
      const bullet = `- ${formatCompactSignature(entry.jsName, entry.inputSchema)} — ${firstLineSummary(entry.description, 160)}`;
      if (usedTokens + estimateTokens(bullet) <= inlineBudget) {
        lines.push(bullet);
        usedTokens += estimateTokens(bullet);
      } else {
        omittedCount += 1;
      }
    }
  }

  if (omittedCount > 0) {
    lines.push(
      `(${omittedCount} additional tool${omittedCount === 1 ? "" : "s"} available via \`ALL_TOOLS\`, \`await searchTools(query)\`, and \`await describeTool(name)\`.)`,
    );
  }

  const nestedCatalogSection = lines.length > 0 ? `Nested tools:\n${lines.join("\n")}` : "";

  return {
    entries,
    byIdentifier,
    byRawId,
    namespaces,
    allToolsList,
    toolIdentifiers,
    nestedCatalogSection,
  };
}

/**
 * Create a per-cell bridge binding `tools.*` and discovery helpers to the active
 * OpenCode tool context, ensuring in-flight nested calls abort when the cell ends.
 */
export function createReplToolBridge(catalog, toolCtx, { signal, calls } = {}) {
  const activeControllers = new Set();

  function cancelAll() {
    for (const ctrl of activeControllers) {
      try {
        ctrl.abort();
      } catch {
        /* ignore */
      }
    }
    activeControllers.clear();
  }

  if (signal) {
    if (signal.aborted) {
      cancelAll();
    } else {
      signal.addEventListener("abort", cancelAll, { once: true });
    }
  }

  function resolveEntry(name) {
    return catalog.byRawId.get(name) ?? catalog.byIdentifier.get(name);
  }

  return {
    toolIdentifiers: catalog.toolIdentifiers,
    allToolsList: catalog.allToolsList,
    cancelAll,

    async callTool(name, rawArgs) {
      const entry = resolveEntry(name);
      if (!entry) {
        throw new Error(`Unknown tool "${name}". Check ALL_TOOLS or await searchTools(query).`);
      }
      if (signal?.aborted) {
        throw new Error(`Tool "${entry.id}" cancelled because the REPL cell ended.`);
      }
      const args = rawArgs !== undefined && rawArgs !== null && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {};
      const callController = new AbortController();
      activeControllers.add(callController);
      const startedAt = Date.now();
      let isError = false;
      try {
        const nestedCtx = toolCtx
          ? {
              ...toolCtx,
              signal: callController.signal,
            }
          : { signal: callController.signal };
        const result = await entry.execute(args, nestedCtx);
        return resultToScriptValue(result);
      } catch (error) {
        isError = true;
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(message || `Tool "${entry.id}" failed`);
      } finally {
        activeControllers.delete(callController);
        if (Array.isArray(calls)) {
          calls.push({
            tool: entry.id,
            jsName: entry.jsName,
            durationMs: Date.now() - startedAt,
            isError,
          });
        }
      }
    },

    async searchTools(query, options = {}) {
      const tokens = tokenizeQuery(query);
      const limit = Number.isInteger(options?.limit) && options.limit > 0 ? options.limit : 10;
      const namespaceFilter = typeof options?.namespace === "string" ? options.namespace : undefined;
      const scored = [];
      for (const entry of catalog.entries) {
        const score = scoreTool(entry, tokens, namespaceFilter);
        if (score > 0) scored.push({ entry, score });
      }
      scored.sort((a, b) => b.score - a.score || a.entry.jsName.localeCompare(b.entry.jsName));
      return scored.slice(0, limit).map(({ entry }) => ({
        name: entry.jsName,
        id: entry.id,
        ...(entry.namespace ? { namespace: entry.namespace } : {}),
        signature: formatCompactSignature(entry.jsName, entry.inputSchema),
        description: firstLineSummary(entry.description),
      }));
    },

    async describeTool(name) {
      const entry = resolveEntry(name) ?? resolveEntry(toToolIdentifier(name));
      if (!entry) {
        return `Tool "${name}" not found. Use ALL_TOOLS or await searchTools(query).`;
      }
      return entry.detail;
    },

    async describeNamespace(name) {
      const target = String(name || "").trim();
      if (!target) {
        const available = [...catalog.namespaces.keys()].sort();
        return available.length > 0
          ? `Available namespaces: ${available.join(", ")}`
          : "No tool namespaces are registered.";
      }
      const matched = [];
      for (const [ns, entries] of catalog.namespaces.entries()) {
        if (ns === target || ns.startsWith(`${target}.`)) {
          matched.push(...entries);
        }
      }
      if (matched.length === 0) {
        const available = [...catalog.namespaces.keys()].sort();
        return `Namespace "${target}" not found.${available.length > 0 ? ` Available: ${available.join(", ")}` : ""}`;
      }
      return matched
        .sort((a, b) => a.jsName.localeCompare(b.jsName))
        .map((e) => `- ${formatCompactSignature(e.jsName, e.inputSchema)} — ${firstLineSummary(e.description, 160)}`)
        .join("\n");
    },
  };
}
