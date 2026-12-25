// Renders OpenCode 2.6-native TypeScript tool signatures and `# Code Mode` catalog sections.

const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const estimateTokens = (text) => Math.ceil(text.length / 4);

export const SEARCH_SIGNATURE = [
  "- search(query: string | {",
  "  query?: string,",
  "  namespace?: string,",
  "  /** @integer @exclusiveMinimum 0 */",
  "  limit?: number,",
  "  /** @integer @minimum 0 */",
  "  offset?: number,",
  "}): {",
  "  items: Array<{",
  "      path: string,",
  "      description: string,",
  "      signature: string,",
  "    }>,",
  "  /** @integer @minimum 0 */",
  "  remaining: number,",
  "  next: {",
  "      /** @integer @minimum 0 */",
  "      offset: number,",
  "    } | null,",
  "}",
].join("\n");

export function formatMemberAccess(base, segment) {
  return IDENT_RE.test(segment) ? `${base}.${segment}` : `${base}[${JSON.stringify(segment)}]`;
}

export function formatCallPath(entry) {
  const pathStr = entry.dotPath || entry.id || entry.jsName;
  if (entry.dotPath) {
    return entry.dotPath.split(".").reduce((acc, seg) => formatMemberAccess(acc, seg), "tools");
  }
  return formatMemberAccess("tools", pathStr);
}

function resolveRef(schema, defs, seen = new Set()) {
  let cur = schema;
  while (cur && typeof cur === "object" && typeof cur.$ref === "string" && defs) {
    const match = cur.$ref.match(/^#\/(?:\$defs|definitions)\/(.+)$/);
    if (!match || seen.has(cur.$ref)) break;
    seen.add(cur.$ref);
    const target = defs[match[1]];
    if (!target || typeof target !== "object") break;
    cur = target;
  }
  return cur;
}

function collectConstraintTags(schema) {
  const tags = [];
  if (!schema || typeof schema !== "object") return tags;
  if (schema.type === "integer") tags.push("@integer");
  if (typeof schema.minimum === "number" && schema.minimum !== Number.MIN_SAFE_INTEGER) tags.push(`@minimum ${schema.minimum}`);
  if (typeof schema.exclusiveMinimum === "number" && schema.exclusiveMinimum !== Number.MIN_SAFE_INTEGER) tags.push(`@exclusiveMinimum ${schema.exclusiveMinimum}`);
  if (typeof schema.maximum === "number" && schema.maximum !== Number.MAX_SAFE_INTEGER) tags.push(`@maximum ${schema.maximum}`);
  if (typeof schema.exclusiveMaximum === "number" && schema.exclusiveMaximum !== Number.MAX_SAFE_INTEGER) tags.push(`@exclusiveMaximum ${schema.exclusiveMaximum}`);
  if (typeof schema.minLength === "number") tags.push(`@minLength ${schema.minLength}`);
  if (typeof schema.maxLength === "number") tags.push(`@maxLength ${schema.maxLength}`);
  if (typeof schema.minItems === "number") tags.push(`@minItems ${schema.minItems}`);
  if (typeof schema.maxItems === "number") tags.push(`@maxItems ${schema.maxItems}`);
  if (typeof schema.pattern === "string" && schema.pattern) tags.push(`@pattern ${schema.pattern}`);
  if (typeof schema.format === "string" && schema.format) tags.push(`@format ${schema.format}`);
  return tags;
}

function formatDocComment(schema, indent, defs) {
  const resolved = resolveRef(schema, defs);
  if (!resolved || typeof resolved !== "object") return [];
  const rawDesc = typeof schema?.description === "string" && schema.description.trim()
    ? schema.description.trim()
    : typeof resolved.description === "string" && resolved.description.trim()
      ? resolved.description.trim()
      : "";
  const tags = collectConstraintTags(resolved);
  const itemTags =
    resolved.type === "array" && resolved.items && typeof resolved.items === "object"
      ? collectConstraintTags(resolveRef(resolved.items, defs))
      : [];

  if (!rawDesc && tags.length === 0 && itemTags.length === 0) return [];

  const descLines = rawDesc ? rawDesc.split(/\r?\n/).map((l) => l.trimEnd()) : [];
  const tagLine = tags.join(" ");
  const itemLine = itemTags.length > 0 ? `Each item: ${itemTags.join(" ")}` : "";

  if (descLines.length === 0 && itemLine === "") {
    return [`${indent}/** ${tagLine} */`];
  }
  if (descLines.length === 1 && !itemLine) {
    const combined = tagLine ? `${descLines[0]} ${tagLine}` : descLines[0];
    if (combined.length <= 100 && !combined.includes("*/")) {
      return [`${indent}/** ${combined} */`];
    }
  }

  const bodyLines = [...descLines];
  if (tagLine) bodyLines.push(tagLine);
  if (itemLine) bodyLines.push(itemLine);
  const sanitized = bodyLines.map((l) => l.replaceAll("*/", "*\\/"));
  return [
    `${indent}/**`,
    ...sanitized.map((l) => (l ? `${indent} * ${l}` : `${indent} *`)).filter(Boolean),
    `${indent} */`,
  ];
}

function formatPropertyKey(key) {
  return IDENT_RE.test(key) ? key : JSON.stringify(key);
}

/**
 * Render a JSON Schema node as a readable TypeScript type string matching OpenCode 2.6 formatting.
 */
export function renderType(rawSchema, indent = "", defs = undefined, depth = 0, seen = new Set()) {
  if (!rawSchema || typeof rawSchema !== "object") return "unknown";
  if (typeof rawSchema.$ref === "string") {
    if (seen.has(rawSchema.$ref)) return "unknown";
    const resolved = resolveRef(rawSchema, defs);
    if (resolved !== rawSchema) {
      const nextSeen = new Set(seen);
      nextSeen.add(rawSchema.$ref);
      return renderType(resolved, indent, defs, depth, nextSeen);
    }
  }
  const schema = rawSchema;
  if (depth > 6) return "unknown";

  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return schema.enum.map((v) => JSON.stringify(v)).join(" | ");
  }

  const union = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : Array.isArray(schema.oneOf)
      ? schema.oneOf
      : null;
  if (union && union.length > 0) {
    const rendered = union.map((variant) => renderType(variant, `${indent}  `, defs, depth + 1, seen));
    return [...new Set(rendered)].join(" | ");
  }

  if (Array.isArray(schema.type)) {
    return schema.type.map((t) => (t === "integer" ? "number" : t)).join(" | ");
  }

  if (schema.type === "array") {
    const itemType = schema.items ? renderType(schema.items, `${indent}  `, defs, depth + 1, seen) : "unknown";
    return `Array<${itemType}>`;
  }

  if (
    schema.type === "object" ||
    (schema.properties && typeof schema.properties === "object") ||
    (schema.additionalProperties && typeof schema.additionalProperties === "object")
  ) {
    const props =
      schema.properties && typeof schema.properties === "object" ? Object.entries(schema.properties) : [];
    const req = new Set(Array.isArray(schema.required) ? schema.required : []);
    const innerIndent = `${indent}  `;
    const lines = [];

    for (const [key, propSchema] of props) {
      lines.push(...formatDocComment(propSchema, innerIndent, defs));
      const propType = renderType(propSchema, innerIndent, defs, depth + 1, seen);
      lines.push(`${innerIndent}${formatPropertyKey(key)}${req.has(key) ? "" : "?"}: ${propType},`);
    }

    if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
      const valType = renderType(schema.additionalProperties, innerIndent, defs, depth + 1, seen);
      lines.push(`${innerIndent}[key: string]: ${valType},`);
    }

    if (lines.length === 0) return "{}";
    return `{\n${lines.join("\n")}\n${indent}}`;
  }

  if (schema.type === "integer") return "number";
  if (schema.type === "null") return "null";
  if (typeof schema.type === "string") return schema.type;
  return "unknown";
}

/**
 * Render an OpenCode 2.6-style full TypeScript tool signature with JSDoc comments and Promise<Output>.
 */
export function renderToolSignature(entry, baseIndent = "") {
  const callPath = entry.callPath ?? formatCallPath(entry);
  const inputDefs = entry.inputSchema?.$defs ?? entry.inputSchema?.definitions;
  const outputDefs = entry.outputSchema?.$defs ?? entry.outputSchema?.definitions;
  const inputRoot = resolveRef(entry.inputSchema, inputDefs);
  const outputType = entry.outputSchema
    ? renderType(entry.outputSchema, baseIndent, outputDefs, 0)
    : "unknown";

  const hasProps =
    inputRoot &&
    typeof inputRoot === "object" &&
    ((inputRoot.properties && typeof inputRoot.properties === "object" && Object.keys(inputRoot.properties).length > 0) ||
      (inputRoot.additionalProperties && typeof inputRoot.additionalProperties === "object"));

  const isEmptySchema =
    !inputRoot ||
    (typeof inputRoot === "object" &&
      !hasProps &&
      (inputRoot.type === "object" ||
        inputRoot.type === "undefined" ||
        (!inputRoot.type &&
          !Array.isArray(inputRoot.anyOf) &&
          !Array.isArray(inputRoot.oneOf) &&
          !Array.isArray(inputRoot.enum) &&
          inputRoot.const === undefined)));

  if (isEmptySchema) {
    return `${callPath}(): Promise<${outputType}>`;
  }
  const inputType = renderType(inputRoot, baseIndent, inputDefs, 0);
  return `${callPath}(${inputType}): Promise<${outputType}>`;
}

function formatTrailingComment(description, indent) {
  const clean = String(description || "").trim();
  if (!clean) return "";
  const lines = clean.split(/\r?\n/);
  return lines
    .map((line, idx) => {
      const trimmed = line.trimEnd();
      if (idx === 0) return trimmed ? ` // ${trimmed}` : "";
      return trimmed ? `\n${indent}  // ${trimmed}` : `\n${indent}  //`;
    })
    .join("");
}

function firstLineSummary(text, maxChars = 220) {
  const firstLine = String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  if (!firstLine) return "";
  return firstLine.length <= maxChars ? firstLine : `${firstLine.slice(0, maxChars - 3)}...`;
}

export function rootNamespaceOf(namespace) {
  if (!namespace || typeof namespace !== "string") return undefined;
  const dot = namespace.indexOf(".");
  return dot === -1 ? namespace : namespace.slice(0, dot);
}

/**
 * Render the OpenCode 2.6-aligned `# Code Mode` system prompt section.
 *
 * Visibility rules:
 * - `on`: direct tools stay top-level (and are also callable via `tools.<name>(args)`); `# Code Mode`
 *   lists non-direct tools (pinned standalone tools inlined, unpinned under `Other tools`, namespaces under
 *   `## Namespaces` with pinned tools indented).
 * - `only` / `pure`: hidden direct tools and `pinned` tools are ALWAYS force-inlined with full TS
 *   signatures, JSDoc comments, and `Promise<Output>` regardless of `inlineBudget`. Remaining unpinned
 *   tools stay discoverable via `search(...)` (or inlined if `inlineBudget > 0` allows).
 */
export function renderCodeModeSection(
  catalog,
  { mode = "pure", inlineBudget = 0, namespaceDescriptions = new Map() } = {},
) {
  const entries = catalog?.entries ?? [];
  if (entries.length === 0) return "";

  const nonDirect = entries.filter((e) => !e.isDirectTopLevel);
  const directTopLevel = entries.filter((e) => e.isDirectTopLevel);

  if (nonDirect.length === 0 && directTopLevel.length === 0) return "";

  const isForceInlined = (entry) => {
    if (entry.isDirectTopLevel) return false;
    if (entry.pinned) return true;
    // Active direct tools folded into codemode in only/pure are always force-inlined.
    return !entry.codemodeOnly;
  };

  let remainingBudget = Math.max(0, Number(inlineBudget) || 0);
  const inlinedIds = new Set();

  for (const entry of nonDirect) {
    if (isForceInlined(entry)) {
      inlinedIds.add(entry.id);
    }
  }

  // Optional opt-in budget for unpinned codemode-only tools (default 0).
  if (remainingBudget > 0) {
    for (const entry of nonDirect) {
      if (inlinedIds.has(entry.id)) continue;
      const line = `- ${entry.signature}${formatTrailingComment(entry.description, "")}`;
      const cost = estimateTokens(line);
      if (cost <= remainingBudget) {
        inlinedIds.add(entry.id);
        remainingBudget -= cost;
      }
    }
  }

  const standalone = nonDirect.filter((e) => !e.namespace);
  const namespaced = nonDirect.filter((e) => Boolean(e.namespace));

  const standaloneInlined = standalone
    .filter((e) => inlinedIds.has(e.id))
    .sort((a, b) => a.callPath.localeCompare(b.callPath));
  const standaloneOther = standalone
    .filter((e) => !inlinedIds.has(e.id))
    .sort((a, b) => a.callPath.localeCompare(b.callPath));

  const byRootNs = new Map();
  for (const entry of namespaced) {
    const rootNs = rootNamespaceOf(entry.namespace);
    if (!rootNs) continue;
    let group = byRootNs.get(rootNs);
    if (!group) {
      group = { name: rootNs, inlined: [], total: 0 };
      byRootNs.set(rootNs, group);
    }
    group.total += 1;
    if (inlinedIds.has(entry.id)) group.inlined.push(entry);
  }

  const lines = ["# Code Mode", ""];

  if (directTopLevel.length > 0) {
    const directNames = directTopLevel.map((e) => e.jsName).sort().join(", ");
    lines.push(
      "The tools and namespaces below, and `search`, cannot be called directly: they only work as JavaScript inside `codemode`. Your direct tools (" +
        directNames +
        ") remain normal tool calls and are also callable via `tools.<name>(args)` inside `codemode`.",
    );
  } else {
    lines.push(
      "The tools and namespaces below, and `search`, work as JavaScript inside `codemode`.",
    );
  }

  lines.push("");
  lines.push(
    "Tools with signatures below are ready to call on `tools` with `await`. For any other tool (standalone tools without signatures, or tools in a namespace) call `search(...)` first and use the exact `path` and `signature` it returns, for example `await tools.github.get_issue({ ... })`. Search before saying you can't do something. Never guess names or arguments.",
  );
  lines.push("");
  lines.push(SEARCH_SIGNATURE);

  if (standaloneInlined.length > 0 || standaloneOther.length > 0) {
    lines.push("");
    lines.push("## Tools");
    lines.push("");
    for (const entry of standaloneInlined) {
      lines.push(`- ${entry.signature}${formatTrailingComment(entry.description, "")}`);
    }
    if (standaloneOther.length > 0) {
      lines.push("Other tools (look up the signature with `search(...)` before calling):");
      for (const entry of standaloneOther) {
        const summary = firstLineSummary(entry.description);
        lines.push(summary ? `- ${entry.callPath} // ${summary}` : `- ${entry.callPath}`);
      }
    }
  }

  if (byRootNs.size > 0) {
    lines.push("");
    lines.push("## Namespaces");
    lines.push("");
    lines.push("A namespace is not a tool. Call `search({ namespace })` to find its tools.");
    for (const rootNs of [...byRootNs.keys()].sort()) {
      const group = byRootNs.get(rootNs);
      group.inlined.sort((a, b) => a.callPath.localeCompare(b.callPath));
      const hasMore = group.inlined.length < group.total;
      const desc = namespaceDescriptions.get(rootNs) || "";
      let header = `- ${rootNs}`;
      if (desc) {
        header += ` // ${desc}`;
        if (hasMore && group.inlined.length > 0) header += " (more: search)";
      } else if (hasMore && group.inlined.length > 0) {
        header += " (more: search)";
      }
      lines.push(header);
      for (const entry of group.inlined) {
        const indentedSig = renderToolSignature(entry, "  ");
        lines.push(`  - ${indentedSig}${formatTrailingComment(entry.description, "  ")}`);
      }
    }
  }

  return lines.join("\n");
}
