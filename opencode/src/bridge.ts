import { formatCallPath, renderCodeModeSection, renderToolSignature } from "./declarations.ts";
import { comparableName } from "./tools-proxy.ts";

// Default optional inline budget for unpinned codemode-only tools (matches Pi 1.10 & OpenCode 2.6).
// Hidden direct tools (in only/pure) and pinned tools are always force-inlined regardless of budget.
export const DEFAULT_INLINE_BUDGET = 0;

// Built-in OpenCode tools enforce their own fine-grained resource permissions inside execute().
const BUILTIN_SELF_ASSERT_TOOLS = new Set([
  "read",
  "edit",
  "patch",
  "write",
  "shell",
  "grep",
  "glob",
  "webfetch",
  "websearch",
  "subagent",
  "skill",
  "question",
  "cancel",
  "generate_image",
  "generate_video",
  "classify",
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
      (typeof value.type === "string" ||
        typeof value.properties === "object" ||
        Array.isArray(value.anyOf) ||
        Array.isArray(value.oneOf)),
  );
}

/**
 * Synchronously convert an OpenCode v2 tool's schema (plain JSON Schema or Effect Schema)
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

function readCodemodeOptions(tool) {
  const raw = tool?.options?.codemode;
  const obj = raw && typeof raw === "object" ? raw : null;
  return {
    codemodeOnly: Boolean(raw),
    pinned: Boolean(obj?.pinned || tool?.options?.pinned),
    description:
      typeof obj?.description === "string" && obj.description.trim()
        ? obj.description
        : String(tool?.description || ""),
    input: obj?.input ?? tool?.input,
    output: obj?.output ?? tool?.output,
  };
}

function computeDotPath(id, name, namespace) {
  if (!namespace) return undefined;
  let leaf = String(name || "").trim();
  if (!leaf || leaf === id) {
    const underscorePrefix = `${namespace.replace(/\./g, "_")}_`;
    const dotPrefix = `${namespace}.`;
    if (id.startsWith(underscorePrefix) && id.length > underscorePrefix.length) {
      leaf = id.slice(underscorePrefix.length);
    } else if (id.startsWith(dotPrefix) && id.length > dotPrefix.length) {
      leaf = id.slice(dotPrefix.length);
    } else {
      leaf = leaf || id;
    }
  }
  return `${namespace}.${leaf}`;
}

function resultToScriptValue(result) {
  if (result == null) return "";
  if (typeof result === "string") return result;
  if (result.output !== undefined) return result.output;
  if (typeof result.content === "string") return result.content;
  if (Array.isArray(result.content)) {
    const texts = [];
    for (const part of result.content) {
      if (part && typeof part === "object" && part.type === "text" && typeof part.text === "string") {
        texts.push(part.text);
      }
    }
    if (texts.length > 0) return texts.join("\n");
    return result.content;
  }
  return result;
}

function collectFileAttachments(result, attachments) {
  if (!Array.isArray(attachments) || !Array.isArray(result?.content)) return;
  for (const part of result.content) {
    if (part && typeof part === "object" && part.type === "file" && typeof part.uri === "string") {
      attachments.push(part);
    }
  }
}

function extractInputParameterNames(schema) {
  if (!schema || typeof schema !== "object") return [];
  let target = schema;
  if (typeof target.$ref === "string") {
    const match = /^#\/(?:\$defs|definitions)\/(.+)$/.exec(target.$ref);
    const defs = target.$defs || target.definitions;
    if (match && defs && typeof defs[match[1]] === "object") {
      target = defs[match[1]];
    }
  }
  if (!target?.properties || typeof target.properties !== "object") return [];
  return Object.keys(target.properties);
}

function normalizeNamespaceDescriptionsMap(source) {
  if (!source) return undefined;
  if (source instanceof Map) return source.size > 0 ? source : undefined;
  if (typeof source === "object") {
    const entries = Object.entries(source).filter(([, v]) => typeof v === "string" && v.trim());
    return entries.length > 0 ? new Map(entries) : undefined;
  }
  return undefined;
}

function collectNamespaceDescriptions(namespace, nsMap) {
  if (!namespace || !nsMap || nsMap.size === 0) return [];
  const parts = String(namespace).split(".").filter(Boolean);
  const out = [];
  let prefix = "";
  for (const part of parts) {
    prefix = prefix ? `${prefix}.${part}` : part;
    const desc = nsMap.get(prefix);
    if (typeof desc === "string" && desc.trim()) out.push(desc.trim());
  }
  return out;
}

/**
 * Build a searchable, callable catalog of bridged OpenCode tools synchronously
 * (safe for OpenCode's synchronous `ctx.tool.transform` callback).
 */
export function buildReplToolCatalogSync(
  rawTools: any[],
  { inlineBudget = DEFAULT_INLINE_BUDGET, mode = "pure", namespaceDescriptions }: { inlineBudget?: number; mode?: string; namespaceDescriptions?: unknown } = {},
) {
  const nsDescMap = normalizeNamespaceDescriptionsMap(namespaceDescriptions);
  const entries = [];
  const byIdentifier = new Map();
  const byRawId = new Map();
  const byDotPath = new Map();
  const byComparable = new Map();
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

  const registerComparable = (key, entry) => {
    const c = comparableName(key);
    if (!c) return;
    if (!byComparable.has(c)) byComparable.set(c, entry);
    else if (byComparable.get(c) !== entry) byComparable.set(c, null);
  };

  for (const { tool, id } of validTools) {
    let jsName = toToolIdentifier(id);
    if (usedIdentifiers.has(jsName) || (jsName !== id && exactReserved.has(jsName))) {
      let suffix = 2;
      while (usedIdentifiers.has(`${jsName}_${suffix}`) || exactReserved.has(`${jsName}_${suffix}`)) suffix += 1;
      jsName = `${jsName}_${suffix}`;
    }
    usedIdentifiers.add(jsName);

    const cm = readCodemodeOptions(tool);
    const namespace =
      typeof tool.options?.namespace === "string" && tool.options.namespace.trim()
        ? tool.options.namespace.trim()
        : undefined;
    const permission =
      typeof tool.options?.permission === "string" && tool.options.permission.trim()
        ? tool.options.permission.trim()
        : undefined;
    const rawName = String(tool.name || id);
    const dotPath = computeDotPath(id, rawName, namespace);
    const inputSchema = extractToolInputSchemaSync(cm.input);
    const outputSchema = extractToolInputSchemaSync(cm.output);

    const entry = {
      id,
      name: rawName,
      jsName,
      namespace,
      dotPath,
      callPath: "",
      permission,
      codemodeOnly: cm.codemodeOnly,
      pinned: cm.pinned,
      description: cm.description,
      inputSchema,
      outputSchema,
      parameters: extractInputParameterNames(inputSchema),
      signature: "",
      isDirectTopLevel: Boolean(tool.isDirectTopLevel),
      execute: tool.execute,
    };
    entry.callPath = formatCallPath(entry);
    entry.signature = renderToolSignature(entry);

    entries.push(entry);
    byIdentifier.set(jsName, entry);
    byRawId.set(id, entry);
    if (dotPath && !byDotPath.has(dotPath)) byDotPath.set(dotPath, entry);
    registerComparable(id, entry);
    registerComparable(jsName, entry);
    if (dotPath) registerComparable(dotPath, entry);

    if (namespace) {
      const list = namespaces.get(namespace) ?? [];
      list.push(entry);
      namespaces.set(namespace, list);
    }
  }

  const toolIdentifiers = entries.map((e) => e.jsName);
  const buildChildEntries = (activeNsMap) =>
    entries.map((e) => {
      const nsDescs = collectNamespaceDescriptions(e.namespace, activeNsMap);
      return Object.freeze({
        id: e.id,
        name: e.jsName,
        path: e.callPath,
        ...(e.dotPath ? { dotPath: e.dotPath } : {}),
        ...(e.namespace ? { namespace: e.namespace } : {}),
        description: e.description,
        signature: e.signature,
        ...(e.parameters.length > 0 ? { parameters: e.parameters } : {}),
        ...(nsDescs.length > 0 ? { namespaceDescriptions: nsDescs } : {}),
      });
    });
  const childEntries = buildChildEntries(nsDescMap);

  const catalog = {
    entries,
    byIdentifier,
    byRawId,
    byDotPath,
    byComparable,
    namespaces,
    toolIdentifiers,
    childEntries,
    buildChildEntries,
    mode,
    inlineBudget,
    renderCodeModeSection(namespaceDescriptions) {
      return renderCodeModeSection(catalog, {
        mode,
        inlineBudget,
        namespaceDescriptions,
      });
    },
  };

  return catalog;
}

function isBuiltInSelfAssertingTool(entry) {
  if (BUILTIN_SELF_ASSERT_TOOLS.has(entry.id)) return true;
  if (entry.id.startsWith("opencode_")) return true;
  if (entry.namespace === "opencode" || entry.namespace?.startsWith("opencode.")) return true;
  return false;
}

/**
 * Create a per-cell bridge binding `tools.*` to the active OpenCode tool context,
 * returning structured `result.output`, forwarding media attachments, enforcing
 * plugin permissions, and cancelling in-flight calls when the cell ends.
 */
export function createReplToolBridge(
  catalog: any,
  toolCtx: any,
  {
    signal,
    calls,
    attachments,
    permissionAssert,
    listMcpServers,
    namespaceDescriptions,
  }: {
    signal?: AbortSignal;
    calls?: any[];
    attachments?: any[];
    permissionAssert?: (...args: any[]) => Promise<unknown>;
    listMcpServers?: () => Promise<any>;
    namespaceDescriptions?: unknown;
  } = {},
) {
  const nsDescMap = normalizeNamespaceDescriptionsMap(namespaceDescriptions);
  const childEntries =
    nsDescMap && typeof catalog.buildChildEntries === "function"
      ? catalog.buildChildEntries(nsDescMap)
      : catalog.childEntries;
  const activeControllers = new Set<AbortController>();
  let mcpNamespacePromise;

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
    const key = String(name || "").trim();
    if (!key) return undefined;
    return (
      catalog.byRawId.get(key) ??
      catalog.byIdentifier.get(key) ??
      catalog.byDotPath.get(key) ??
      catalog.byIdentifier.get(toToolIdentifier(key)) ??
      catalog.byComparable.get(comparableName(key)) ??
      undefined
    );
  }

  async function getMcpNamespaces() {
    if (!mcpNamespacePromise) {
      mcpNamespacePromise = (async () => {
        const names = new Set();
        if (typeof listMcpServers !== "function") return names;
        try {
          const res = await listMcpServers();
          const list = Array.isArray(res?.data) ? res.data : Array.isArray(res) ? res : [];
          for (const item of list) {
            if (typeof item?.name === "string" && item.name) names.add(item.name);
          }
        } catch {
          /* Best effort: if listing fails, fall back to asserting permission. */
        }
        return names;
      })();
    }
    return mcpNamespacePromise;
  }

  async function assertPluginPermission(entry, callController) {
    if (typeof permissionAssert !== "function" || !toolCtx?.sessionID) return;
    if (isBuiltInSelfAssertingTool(entry)) return;
    if (entry.namespace) {
      const mcpNames = await getMcpNamespaces();
      if (signal?.aborted || callController.signal.aborted) {
        throw new Error(`Tool "${entry.id}" cancelled because the REPL cell ended.`);
      }
      if (mcpNames.has(entry.namespace)) return;
    }
    await permissionAssert({
      sessionID: toolCtx.sessionID,
      ...(toolCtx.agent ? { agent: toolCtx.agent } : {}),
      action: entry.permission ?? entry.id,
      resources: ["*"],
      ...(toolCtx.messageID && toolCtx.id
        ? { source: { type: "tool", messageID: toolCtx.messageID, id: toolCtx.id } }
        : {}),
    });
  }

  return {
    toolIdentifiers: catalog.toolIdentifiers,
    childEntries,
    cancelAll,

    async callTool(name, rawArgs) {
      const entry = resolveEntry(name);
      if (!entry) {
        throw new Error(`Unknown tool "${name}". Call search(...) to find available tools.`);
      }
      if (signal?.aborted) {
        throw new Error(`Tool "${entry.id}" cancelled because the REPL cell ended.`);
      }
      const args =
        rawArgs !== undefined && rawArgs !== null && typeof rawArgs === "object" && !Array.isArray(rawArgs)
          ? rawArgs
          : {};
      const callController = new AbortController();
      activeControllers.add(callController);
      const startedAt = Date.now();
      let isError = false;
      try {
        await assertPluginPermission(entry, callController);
        if (signal?.aborted || callController.signal.aborted) {
          throw new Error(`Tool "${entry.id}" cancelled because the REPL cell ended.`);
        }
        const nestedCtx = toolCtx
          ? {
              ...toolCtx,
              codemode: true,
              signal: callController.signal,
            }
          : { codemode: true, signal: callController.signal };
        const result = await entry.execute(args, nestedCtx);
        collectFileAttachments(result, attachments);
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
  };
}
