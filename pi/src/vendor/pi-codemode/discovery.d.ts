/**
 * Tool discovery for code mode hosts: what the model is told up front (the tool's description and the `codemode`
 * prompt section listing namespaces), and the answers of the discovery globals and of a host's tool search over one
 * catalog of tools and namespaces. `api(...)` is the one scripts are told about; `searchTools()`, `describeTool()`
 * and `describeNamespace()` keep answering for scripts written against them.
 *
 * `api()` answers in compact TypeScript: one line per type, parameter notes as `/* ... *\/` comments, the first
 * sentence of a description in lists and the whole description when a tool is asked for by name. A namespace too
 * large to show whole is shown as an index of its tool names.
 */
import type { CodemodeTool } from "./types.ts";
/** A tool in a {@link DiscoveryCatalog}: its declaration and the name of its namespace. */
export type DiscoveryTool = Pick<CodemodeTool, "name" | "description" | "inputSchema" | "outputSchema"> & {
    readonly namespace?: string;
};
/**
 * A namespace in a {@link DiscoveryCatalog}. `aliases` are other names scripts may look it up by. `pending`: its tools
 * may still arrive (an MCP server connecting), so a script may call them before they are listed
 * (`CodemodeExecuteOptions.pendingNamespaces`); while the catalog has none of them, it is listed as connecting.
 */
export type DiscoveryNamespace = {
    readonly name: string;
    readonly description?: string;
    readonly instructions?: string;
    readonly aliases?: readonly string[];
    readonly pending?: boolean;
};
/** What the discovery globals answer from: the tools a script can call and the namespaces they belong to. */
export type DiscoveryCatalog = {
    readonly tools: readonly DiscoveryTool[];
    readonly namespaces: readonly DiscoveryNamespace[];
};
/** The discovery globals {@link discover} answers, called with spread arguments. */
export declare const DISCOVERY_GLOBALS: readonly ["api", "searchTools", "describeTool", "describeNamespace"];
/** One of {@link DISCOVERY_GLOBALS}. */
export type DiscoveryGlobal = (typeof DISCOVERY_GLOBALS)[number];
/** Answer a call of discovery global `global` with the script's arguments `args`. Throws for invalid arguments. */
export declare function discover(catalog: DiscoveryCatalog, global: DiscoveryGlobal, args: readonly unknown[]): unknown;
/**
 * The code mode tool's description, the same for every conversation: the script environment and `api()`. Hosts
 * append their extras (the `models` API, a docs path) and list the tools in the `codemode` prompt section
 * ({@link codemodeSection}).
 */
export declare const CODEMODE_DESCRIPTION = "Run JavaScript in a sandbox: the input is the raw body of an async function (not JSON, no code fence). Tools are `await tools.<name>(args)`: the tools you are offered, and the tools and namespaces in the `codemode` section. Calls resolve to JSON values, or text for tools without an output type, and reject on failure, unless a tool with an output type resolves with a value reporting it (check its fields). Only what you `return` or `text()` comes back, so filter, join and count inside the script. The sandbox is plain JavaScript without Node or browser APIs (no `process`, `require`, `fs`, `fetch` or timers): reach files, commands and the network through tools.\nBefore first use, `return await api(...)` shows APIs: a namespace (signatures, or its tool names when it is large), tools by name (with their whole documentation), or `{ query: \"what you want to do\", namespace? }` to search. Ask for everything you need in one call; \"\u2026\" marks text cut short.\nAlso: `console.log()`, `image(dataUrlOrImageBlock)`, `exit()`, `store(key, value)`/`load(key)` across calls, an optional first line `// @options: {\"max_output_tokens\": 10000, \"timeout_ms\": 60000}`.";
/**
 * The `codemode` prompt section: the names of the catalog's tools without a namespace, then the catalog's namespaces
 * by name, one line each with its description. Declarations follow (tools without a namespace first, then each
 * namespace's under its line) as far as `budget` (estimated tokens) allows, and always for the tools in `inline`; a
 * tool shown with its declaration is not named. Hosts pick the tools and namespaces; `undefined` when there are none.
 */
export declare function codemodeSection(catalog: DiscoveryCatalog, budget: number, inline?: ReadonlySet<string>): string | undefined;
/**
 * The namespaces a discovery call names, for a host to wait for those still pending before it answers: a namespace or
 * a namespace's tool by name (`api("blender")`, `api("blender.render")`, `describeTool("mcp__blender__render")`), or
 * the namespace of a search within one. A search across namespaces names none: it answers from what is there, listing
 * the connecting namespaces it could not search.
 */
export declare function namedNamespaces(catalog: DiscoveryCatalog, global: DiscoveryGlobal, args: readonly unknown[]): DiscoveryNamespace[];
/**
 * What the tools the model is offered resolve to in scripts, in one line, for hosts whose tool declarations do not say
 * it: ``In scripts, the tools you are offered resolve to text, except: `tools.bash()` to `{ output, exit_code }`.``
 * Without it, models guess (a string, the page a direct call shows) and spend a script finding out. Tools that resolve
 * to their text are left out, so a host with text tools only pays nothing; tools whose results look the same (the
 * MCP tools of servers without output schemas) share one entry. `undefined` when every tool resolves to text.
 */
export declare function offeredToolsLine(tools: readonly Pick<CodemodeTool, "name" | "outputSchema">[]): string | undefined;
/**
 * The `limit` best matches for `query` among the catalog's tools, best first (BM25 over names, descriptions,
 * parameters and namespace text), among the tools of `within` when given. Within one namespace its text is left out:
 * every candidate shares it, so its words would match every tool instead of telling them apart. A host's own tool
 * search (`tool_search`) ranks with it, as `searchTools()` and `api()` do.
 */
export declare function searchCatalog(catalog: DiscoveryCatalog, query: string, limit: number, within?: readonly DiscoveryNamespace[]): DiscoveryTool[];
