// Child-side guarded `tools` / dot-namespace proxy and OpenCode 2.6-aligned synchronous `search(...)` global.

const DEFAULT_SEARCH_LIMIT = 10;

// BM25F parameters aligned with @opencode/codemode@2.6.3 (tool-runtime.js).
const FIELD_WEIGHTS = {
  name: 3,
  namespace: 2,
  description: 1,
  namespaceDescription: 0.4,
  parameters: 0.3,
};
const SEARCH_FIELDS = Object.keys(FIELD_WEIGHTS);
const BM25_K1 = 1.2;
const LENGTH_NORMALIZATION = 0.75;
/** score * (1 + BREVITY_BOOST / words in the tool name): "users" prefers `list_users` over `list_user_groups`. */
const BREVITY_BOOST = 0.5;
/** A query word of 4+ letters also matches longer words it starts with, at this weight: `term` -> `terminal`. */
const PREFIX_WEIGHT = 0.3;

const wordSegmenter =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "word" })
    : null;

const compareText = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

/**
 * Words split at case changes and non-alphanumerics: `listUserGroups` -> list, user, groups.
 * Non-ASCII text keeps its letters and is split by Intl.Segmenter so scripts without spaces
 * (e.g. CJK) and accented words still produce searchable terms.
 */
export function splitWords(text) {
  const lower = String(text || "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .normalize("NFC")
    .toLowerCase();
  if (/^[\x00-\x7f]*$/.test(lower)) {
    return lower.split(/[^a-z0-9]+/).filter((word) => word.length > 0);
  }
  if (!wordSegmenter) {
    return lower.split(/[^\p{L}\p{M}\p{N}]+/u).filter((word) => word.length > 0);
  }
  return Array.from(wordSegmenter.segment(lower))
    .filter((segment) => segment.isWordLike)
    .flatMap((segment) => segment.segment.split(/[^\p{L}\p{M}\p{N}]+/u))
    .filter((word) => word.length > 0);
}

/** Plural endings only, applied identically to indexed fields and queries. */
export function stemWord(word) {
  if (word.length > 4 && word.endsWith("ies")) return word.slice(0, -3) + "y";
  if (word.length > 4 && /(?:ss|sh|ch|x|z|us)es$/.test(word)) return word.slice(0, -2);
  if (word.length > 2 && word.endsWith("s") && !/(?:ss|us|is)$/.test(word)) return word.slice(0, -1);
  return word;
}

/** Searchable words of a text: its split words, plus each camelCase word whole (`CronJob` -> cron, job, cronjob). */
export function searchWords(text) {
  const raw = String(text || "");
  const camelWhole = (raw.match(/[A-Za-z0-9]*[a-z0-9][A-Z][A-Za-z0-9]*/g) ?? []).map((word) =>
    word.toLowerCase(),
  );
  return splitWords(raw).concat(camelWhole).map(stemWord);
}

function fieldWords(text, cache) {
  let words = cache.get(text);
  if (!words) {
    words = searchWords(text);
    cache.set(text, words);
  }
  return words;
}

function buildWordIndex(entries) {
  const cache = new Map();
  const flattenWords = (parts) => parts.flatMap((part) => fieldWords(part, cache));

  const fields = entries.map((entry) => {
    const segments = entry.canonicalPath.split(".");
    const leaf = segments.at(-1) ?? "";
    return {
      namespace: flattenWords(segments.slice(0, -1)),
      name: flattenWords([leaf]),
      description: flattenWords([entry.description]),
      parameters: flattenWords(entry.parameters),
      namespaceDescription: flattenWords(entry.namespaceDescriptions),
    };
  });

  const averageLength = Object.fromEntries(
    SEARCH_FIELDS.map((field) => [
      field,
      fields.reduce((sum, entry) => sum + entry[field].length, 0) / entries.length || 1,
    ]),
  );

  const building = new Map();
  const weights = new Map();

  fields.forEach((entry, position) => {
    weights.clear();
    for (const field of SEARCH_FIELDS) {
      const weight =
        FIELD_WEIGHTS[field] /
        (1 - LENGTH_NORMALIZATION + (LENGTH_NORMALIZATION * entry[field].length) / averageLength[field]);
      for (const word of entry[field]) {
        weights.set(word, (weights.get(word) ?? 0) + weight);
      }
    }
    for (const [word, weight] of weights) {
      let posting = building.get(word);
      if (!posting) {
        posting = { positions: [], weights: [] };
        building.set(word, posting);
      }
      posting.positions.push(position);
      posting.weights.push(weight);
    }
  });

  const postings = new Map(
    [...building].map(([word, posting]) => [
      word,
      {
        positions: Int32Array.from(posting.positions),
        weights: Float32Array.from(posting.weights),
      },
    ]),
  );

  return {
    postings,
    documents: entries.length,
    words: [...postings.keys()].sort(),
  };
}

/** Indexed words longer than a 4+ letter query word that start with it. */
function prefixMatches(wordIndex, term) {
  if (term.length < 4) return [];
  const list = wordIndex.words;
  let low = 0;
  let high = list.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (list[middle] < term) low = middle + 1;
    else high = middle;
  }
  const matches = [];
  for (let i = low; i < list.length && list[i].startsWith(term); i += 1) {
    if (list[i] !== term) matches.push([list[i], PREFIX_WEIGHT]);
  }
  return matches;
}

function rankEntries(state, scopedEntries, query) {
  const terms = searchWords(query);
  if (terms.length === 0) {
    return [...scopedEntries].sort((left, right) => compareText(left.canonicalPath, right.canonicalPath));
  }
  if (!state.wordIndex) {
    state.wordIndex = buildWordIndex(state.entries);
  }
  const wordIndex = state.wordIndex;
  const allowed =
    scopedEntries === state.entries ? undefined : new Set(scopedEntries.map((entry) => entry.position));
  const scores = new Map();

  for (const term of terms) {
    // Each tool counts a query word once, through its best-scoring match.
    const best = new Map();
    for (const [word, factor] of [[term, 1], ...prefixMatches(wordIndex, term)]) {
      const posting = wordIndex.postings.get(word);
      if (!posting) continue;
      const idf = Math.log(
        1 + (wordIndex.documents - posting.positions.length + 0.5) / (posting.positions.length + 0.5),
      );
      for (let i = 0; i < posting.positions.length; i += 1) {
        const position = posting.positions[i];
        if (allowed && !allowed.has(position)) continue;
        const weight = posting.weights[i];
        const score = (factor * idf * weight * (BM25_K1 + 1)) / (weight + BM25_K1);
        if (score > (best.get(position) ?? 0)) best.set(position, score);
      }
    }
    for (const [position, score] of best) {
      scores.set(position, (scores.get(position) ?? 0) + score);
    }
  }

  return [...scores]
    .map(([position, score]) => ({
      entry: state.entries[position],
      score: score * (1 + BREVITY_BOOST / Math.max(1, state.entries[position].nameLength)),
    }))
    .sort(
      (left, right) =>
        right.score - left.score || compareText(left.entry.canonicalPath, right.entry.canonicalPath),
    )
    .map(({ entry }) => entry);
}

export function comparableName(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

export function missingToolError(property, toolIdentifiers) {
  const identifiers = Array.isArray(toolIdentifiers) ? toolIdentifiers : [];
  const wanted = comparableName(property);
  const exact = identifiers.filter((name) => comparableName(name) === wanted);
  const close =
    exact.length > 0
      ? exact
      : identifiers.filter(
          (name) =>
            wanted.length > 0 &&
            (comparableName(name).includes(wanted) || wanted.includes(comparableName(name))),
        );
  let message = `tools.${String(property)} does not exist.`;
  if (close.length > 0) {
    message += ` Did you mean ${close.slice(0, 5).map((name) => `tools.${name}`).join(", ")}?`;
  } else if (identifiers.length === 0) {
    message += " No external or MCP tools are currently available in this session.";
  } else if (identifiers.length <= 20) {
    message += ` Available: ${identifiers.join(", ")}.`;
  }
  message += " Call search(...) to find tools and their exact paths.";
  return new TypeError(message);
}

function createNamespaceNode(nsPath) {
  return {
    nsPath,
    exact: new Map(), // segment -> { kind: "tool", callName } | { kind: "ns", node }
    loose: new Map(), // comparableName -> { kind: "tool", callName } | { kind: "ns", node } | null (ambiguous)
  };
}

function mergeBinding(existing, incoming) {
  if (existing === null || incoming === null) return null;
  if (existing === undefined) return incoming;
  if (incoming === undefined) return existing;
  const exTool = existing.kind === "tool" || existing.kind === "hybrid" ? existing.callName : undefined;
  const inTool = incoming.kind === "tool" || incoming.kind === "hybrid" ? incoming.callName : undefined;
  const exNode = existing.kind === "ns" || existing.kind === "hybrid" ? existing.node : undefined;
  const inNode = incoming.kind === "ns" || incoming.kind === "hybrid" ? incoming.node : undefined;

  if (exTool && inTool && exTool !== inTool) return null;
  if (exNode && inNode && exNode !== inNode) return null;

  const callName = exTool ?? inTool;
  const node = exNode ?? inNode;
  if (callName && node) return { kind: "hybrid", callName, node };
  if (callName) return { kind: "tool", callName };
  if (node) return { kind: "ns", node };
  return null;
}

function registerLoose(map, key, value) {
  if (!key) return;
  map.set(key, mergeBinding(map.get(key), value));
}

/**
 * Build the child-side lookup & BM25F search state for flat names, dot-namespaces, and loose matching.
 * Exact matches always win over loose matches, and ambiguous loose names are never guessed.
 */
export function buildCatalogState(toolIdentifiers, rawEntries) {
  const identifiers = Array.isArray(toolIdentifiers) ? [...toolIdentifiers] : [];
  const entries = (Array.isArray(rawEntries) ? rawEntries : [])
    .map((entry) => {
      const id = String(entry.id || entry.name || "");
      const name = String(entry.name || entry.id || "");
      const dotPath = typeof entry.dotPath === "string" && entry.dotPath ? entry.dotPath : undefined;
      const canonicalPath = dotPath || name || id;
      const leafName = canonicalPath.split(".").at(-1) ?? "";
      return {
        id,
        name,
        path: String(entry.path || (canonicalPath ? `tools.${canonicalPath}` : "")),
        dotPath,
        canonicalPath,
        namespace: typeof entry.namespace === "string" && entry.namespace ? entry.namespace : undefined,
        description: String(entry.description || ""),
        signature: String(entry.signature || ""),
        parameters: Array.isArray(entry.parameters) ? entry.parameters.map(String) : [],
        namespaceDescriptions: Array.isArray(entry.namespaceDescriptions)
          ? entry.namespaceDescriptions.map(String).filter(Boolean)
          : [],
        nameLength: splitWords(leafName).length,
        position: 0,
      };
    })
    .sort((left, right) => compareText(left.canonicalPath, right.canonicalPath));

  const byCanonicalPath = new Map();
  const byExpression = new Map();
  const root = createNamespaceNode("");
  const exactTools = new Map();
  const looseTools = new Map();

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    entry.position = i;
    if (entry.canonicalPath && !byCanonicalPath.has(entry.canonicalPath)) {
      byCanonicalPath.set(entry.canonicalPath, entry);
    }
    if (entry.path && !byExpression.has(entry.path)) {
      byExpression.set(entry.path, entry);
    }

    const callName = entry.id || entry.name;
    if (!callName) continue;

    if (entry.name) {
      exactTools.set(entry.name, callName);
      registerLoose(looseTools, comparableName(entry.name), { kind: "tool", callName });
    }
    if (entry.id) {
      exactTools.set(entry.id, callName);
      registerLoose(looseTools, comparableName(entry.id), { kind: "tool", callName });
    }

    if (entry.dotPath && entry.dotPath.includes(".")) {
      const segments = entry.dotPath.split(".").filter(Boolean);
      if (segments.length >= 2) {
        let cur = root;
        for (let j = 0; j < segments.length - 1; j += 1) {
          const seg = segments[j];
          const nextNsPath = cur.nsPath ? `${cur.nsPath}.${seg}` : seg;
          let existing = cur.exact.get(seg);
          let childNode = existing && (existing.kind === "ns" || existing.kind === "hybrid") ? existing.node : undefined;
          if (!childNode) {
            childNode = createNamespaceNode(nextNsPath);
            const nsRef = { kind: "ns", node: childNode };
            const merged = existing ? mergeBinding(existing, nsRef) : nsRef;
            if (merged) {
              cur.exact.set(seg, merged);
              registerLoose(cur.loose, comparableName(seg), nsRef);
            }
          }
          cur = childNode;
        }
        const leaf = segments[segments.length - 1];
        const toolRef = { kind: "tool", callName };
        const existingLeaf = cur.exact.get(leaf);
        if (!existingLeaf) {
          cur.exact.set(leaf, toolRef);
        } else if (existingLeaf.kind === "ns") {
          cur.exact.set(leaf, { kind: "hybrid", callName, node: existingLeaf.node });
        }
        registerLoose(cur.loose, comparableName(leaf), toolRef);
      }
    }
  }

  // Fallback for identifier-only callers without rich entry metadata.
  for (const ident of identifiers) {
    if (typeof ident !== "string" || !ident) continue;
    if (exactTools.has(ident)) continue;
    exactTools.set(ident, ident);
    registerLoose(looseTools, comparableName(ident), { kind: "tool", callName: ident });
  }

  return {
    toolIdentifiers: identifiers,
    entries,
    byCanonicalPath,
    byExpression,
    hasToolsPrefixPath: entries.some((entry) => entry.canonicalPath.startsWith("tools.")),
    wordIndex: undefined,
    exactTools,
    looseTools,
    root,
  };
}

/**
 * OpenCode 2.6-aligned synchronous catalog search:
 *   search(query?: string | { query?: string, namespace?: string, limit?: number, offset?: number })
 *   -> { items: Array<{ path, description, signature }>, remaining: number, next: { offset: number } | null }
 */
export function runCatalogSearch(state, input) {
  let query = "";
  let ns;
  let limit = DEFAULT_SEARCH_LIMIT;
  let offset = 0;

  if (typeof input === "string") {
    query = input;
  } else if (input && typeof input === "object" && !Array.isArray(input)) {
    if (typeof input.query === "string") query = input.query;
    if (typeof input.namespace === "string" && input.namespace.trim()) ns = input.namespace.trim();
    if (Number.isInteger(input.limit) && input.limit > 0) limit = input.limit;
    if (Number.isInteger(input.offset) && input.offset >= 0) offset = input.offset;
  }

  if (ns !== undefined && !state.hasToolsPrefixPath) {
    if (ns === "tools") ns = undefined;
    else if (ns.startsWith("tools.")) ns = ns.slice("tools.".length);
  }

  const inScope = (entry) =>
    ns === undefined || entry.canonicalPath === ns || entry.canonicalPath.startsWith(`${ns}.`);
  const scoped = ns === undefined ? state.entries : state.entries.filter(inScope);

  const trimmed = query.trim();
  const pathQuery = trimmed.startsWith("tools.") ? trimmed.slice("tools.".length) : trimmed;
  if (pathQuery !== "") {
    const exactCandidates = [state.byCanonicalPath.get(pathQuery), state.byExpression.get(trimmed)]
      .filter((entry) => entry !== undefined && inScope(entry))
      .sort((left, right) => left.position - right.position);
    const exact = exactCandidates[0];
    if (exact !== undefined) {
      return {
        items: [
          {
            path: exact.path,
            description: exact.description,
            signature: exact.signature,
          },
        ],
        remaining: 0,
        next: null,
      };
    }
  }

  const ranked = rankEntries(state, scoped, pathQuery);
  const page = ranked.slice(offset, offset + limit);
  const items = page.map((entry) => ({
    path: entry.path,
    description: entry.description,
    signature: entry.signature,
  }));
  const remaining = Math.max(0, ranked.length - offset - items.length);
  const next = remaining > 0 ? { offset: offset + items.length } : null;
  return { items, remaining, next };
}

function resolveInNode(node, prop) {
  if (node.exact.has(prop)) return node.exact.get(prop);
  const loose = node.loose.get(comparableName(prop));
  return loose || undefined;
}

function resolveRootMember(state, prop) {
  const exactTool = state.exactTools.has(prop) ? state.exactTools.get(prop) : undefined;
  const exactNsBinding = state.root.exact.get(prop);
  const exactNode =
    exactNsBinding && (exactNsBinding.kind === "ns" || exactNsBinding.kind === "hybrid")
      ? exactNsBinding.node
      : undefined;

  if (exactTool && exactNode) return { kind: "hybrid", callName: exactTool, node: exactNode };
  if (exactTool) return { kind: "tool", callName: exactTool };
  if (exactNsBinding) return exactNsBinding;

  const key = comparableName(prop);
  const looseTool = state.looseTools.get(key);
  const looseNs = state.root.loose.get(key);
  if (looseTool === null || looseNs === null) return undefined;
  if (looseTool && looseNs) {
    const merged = mergeBinding(looseTool, looseNs);
    if (merged) return merged;
  }
  if (looseTool) return looseTool;
  if (looseNs) return looseNs;
  return undefined;
}

/**
 * Define `tools` and OpenCode-native `search` globals on the REPL context.
 */
export function defineToolGlobals(context, { getCatalog, requireActiveBridge, invokeHost }) {
  function makeToolCaller(displayName, callName) {
    return (args) => {
      try {
        const active = requireActiveBridge(`tools.${displayName}`);
        return invokeHost(active, { kind: "tool", name: callName, args });
      } catch (err) {
        return Promise.reject(err);
      }
    };
  }

  function makeNamespaceProxy(node: any, displayPrefix: string, callName?: string) {
    const target = () => {};
    return new Proxy(target, {
      apply(_target, _thisArg, argList) {
        if (callName) {
          return makeToolCaller(displayPrefix, callName)(argList[0]);
        }
        return Promise.reject(
          new TypeError(
            `tools.${displayPrefix} is a namespace, not a tool. Call a tool inside it or inspect it with search({ namespace: ${JSON.stringify(node.nsPath)} }).`,
          ),
        );
      },
      get(_target, prop) {
        if (prop === "then" || typeof prop === "symbol") return undefined;
        const resolved = resolveInNode(node, prop);
        if (!resolved) {
          const members = [...node.exact.keys()];
          const hint = members.length > 0 ? ` Available in ${node.nsPath}: ${members.join(", ")}.` : "";
          return () =>
            Promise.reject(
              new TypeError(
                `tools.${displayPrefix}.${String(prop)} does not exist.${hint} Call search({ namespace: ${JSON.stringify(node.nsPath)} }).`,
              ),
            );
        }
        if (resolved.kind === "ns") {
          return makeNamespaceProxy(resolved.node, `${displayPrefix}.${prop}`);
        }
        if (resolved.kind === "hybrid") {
          return makeNamespaceProxy(resolved.node, `${displayPrefix}.${prop}`, resolved.callName);
        }
        return makeToolCaller(`${displayPrefix}.${prop}`, resolved.callName);
      },
      has(_target, prop) {
        return typeof prop === "string" && Boolean(resolveInNode(node, prop));
      },
      ownKeys() {
        return [...node.exact.keys()];
      },
      getOwnPropertyDescriptor(_target, prop) {
        if (typeof prop === "string" && node.exact.has(prop)) {
          return { configurable: true, enumerable: true, writable: false };
        }
        return undefined;
      },
    });
  }

  // Models often write `tools.search(...)` for bare `search(...)`; honor it unless a tool owns that path.
  function searchAlias(query) {
    try {
      requireActiveBridge("tools.search");
      return Promise.resolve(runCatalogSearch(getCatalog(), query));
    } catch (err) {
      return Promise.reject(err);
    }
  }

  const toolsProxy = new Proxy(Object.create(null), {
    get(_target, prop) {
      if (prop === "then" || typeof prop === "symbol") return undefined;
      const state = getCatalog();
      const resolved = resolveRootMember(state, prop);
      if (!resolved) {
        if (prop === "search") return searchAlias;
        return () => Promise.reject(missingToolError(prop, state.toolIdentifiers));
      }
      if (resolved.kind === "ns") {
        return makeNamespaceProxy(resolved.node, prop);
      }
      if (resolved.kind === "hybrid") {
        return makeNamespaceProxy(resolved.node, prop, resolved.callName);
      }
      return makeToolCaller(prop, resolved.callName);
    },
    has(_target, prop) {
      if (typeof prop !== "string") return false;
      return Boolean(resolveRootMember(getCatalog(), prop));
    },
    ownKeys() {
      return [...getCatalog().toolIdentifiers];
    },
    getOwnPropertyDescriptor(_target, prop) {
      const state = getCatalog();
      if (typeof prop === "string" && (state.exactTools.has(prop) || state.root.exact.has(prop))) {
        return { configurable: true, enumerable: true, writable: false };
      }
      return undefined;
    },
  });

  Object.defineProperties(context, {
    tools: { value: toolsProxy, enumerable: true, configurable: true },
    search: {
      value: (query) => {
        requireActiveBridge("search");
        return runCatalogSearch(getCatalog(), query);
      },
      enumerable: true,
      configurable: true,
    },
  });
}
