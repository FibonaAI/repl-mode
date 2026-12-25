import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
	renderImageProcess,
	renderModelGlobals,
	resolvePiNodeModules,
	stripSourceMapComment,
	VENDORED_FILES,
} from "../scripts/sync-pi-codemode.mjs";
import { buildFreeformInputDescription } from "../src/freeform.ts";
import { MODEL_METHODS } from "../src/tools-proxy.mjs";
import { bindModelGlobals } from "../src/vendor/pi-codemode/model-globals.ts";
import {
	createReplCodemodeSection,
	getReplDirectCallError,
	getScriptReach,
	isExposedReplTool,
	prepareReplLoadout,
	TOOL_SEARCH_DIRECT_CALL_ERROR,
	TOOL_SEARCH_TOOL_NAME,
} from "../src/loadout.ts";

// `src/vendor/pi-codemode/` holds Pi’s discovery modules, model globals, and `processImage`. This test fails when
// a Pi upgrade changes upstream files so `node pi/scripts/sync-pi-codemode.mjs` can re-sync them.

const VENDOR_DIR = resolve(fileURLToPath(new URL("../src/vendor/pi-codemode", import.meta.url)));
const piNodeModules = resolvePiNodeModules();

test(
	"vendored discovery, model globals, and image-process match the installed Pi release",
	{ skip: !piNodeModules && "Pi install not found; set PI_NODE_MODULES" },
	() => {
		assert.equal(
			readFileSync(join(VENDOR_DIR, "model-globals.ts"), "utf8"),
			renderModelGlobals(piNodeModules),
			"Pi model globals drifted; run node pi/scripts/sync-pi-codemode.mjs",
		);
		assert.equal(
			readFileSync(join(VENDOR_DIR, "image-process.ts"), "utf8"),
			renderImageProcess(piNodeModules),
			"Pi image-process drifted; run node pi/scripts/sync-pi-codemode.mjs",
		);
		const upstreamDist = join(piNodeModules, "@earendil-works/pi-codemode/dist");
		for (const file of VENDORED_FILES) {
			const vendored = readFileSync(join(VENDOR_DIR, file), "utf8");
			const upstream = stripSourceMapComment(readFileSync(join(upstreamDist, file), "utf8"));
			assert.equal(
				vendored,
				upstream,
				`pi/src/vendor/pi-codemode/${file} drifted from installed @earendil-works/pi-codemode; run node pi/scripts/sync-pi-codemode.mjs`,
			);
		}
	},
);

test("tools-proxy MODEL_METHODS matches vendored Pi model globals", () => {
	const createModelGlobals = bindModelGlobals("docs/codemode.md", (text) => text);
	const stubRuntime = {
		getModelsOfType: () => [],
		getAvailableOfType: async () => [],
		getModelOfType: () => undefined,
		classify: async () => ({ stopReason: "stop", answers: {} }),
		generateImages: async () => ({ stopReason: "stop", output: [] }),
	};
	const upstreamNames = createModelGlobals(
		stubRuntime,
		"parity",
		undefined,
		[],
		() => {},
		() => {},
		() => {},
	).map(({ name }) => {
		assert.match(name, /^models\./);
		return name.slice("models.".length);
	});
	assert.deepEqual([...MODEL_METHODS].sort(), [...upstreamNames].sort());
});

test(
	"createReplCodemodeSection in mode='on' and mode='only' matches Pi 1.10 createCodemodeSection byte for byte",
	{ skip: !piNodeModules && "Pi install not found; set PI_NODE_MODULES" },
	async () => {
		const upstreamToolPath = join(
			piNodeModules,
			"@earendil-works/pi-coding-agent/dist/extensions/codemode/tool.js",
		);
		if (!existsSync(upstreamToolPath)) return;
		const [{ createCodemodeSection }, { createAllTools }] = await Promise.all([
			import(pathToFileURL(upstreamToolPath).href),
			import(pathToFileURL(join(piNodeModules, "@earendil-works/pi-coding-agent/dist/core/tools/index.js")).href),
		]);

		const builtins = Object.values(createAllTools(tmpdir())).map((tool) => ({
			...tool,
			exposure: "direct",
			promptGuidelines: [],
		}));
		const tools = [
			...builtins,
			{
				name: "helper_tool",
				description: "Standalone helper tool.",
				parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
				exposure: "codemode",
				promptGuidelines: ["Keep queries concise."],
			},
			{
				name: "mcp__vault__lookup",
				description: "Lookup a secret.",
				parameters: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
				exposure: "deferred",
				namespace: { name: "vault", description: "Secrets vault" },
				promptGuidelines: [],
			},
		];
		const pending = [
			{
				namespace: { name: "mcp__slow", aliases: ["slow"], description: "Slow MCP server" },
				ready: Promise.resolve(),
			},
		];
		const active = new Set(["read", "bash"]);

		for (const mode of ["on", "only"]) {
			for (const budget of [0, 3000]) {
				const ours = createReplCodemodeSection(tools, pending, active, mode, budget);
				const theirs = createCodemodeSection(tools, pending, active, mode, budget);
				assert.equal(ours, theirs, `createReplCodemodeSection(${mode}, budget=${budget}) drifted from Pi`);
			}
		}
	},
);

test("getScriptReach returns 'all' for discovery globals, identifier tokens for scripts, and [] for non-strings", () => {
	for (const globalName of ["api", "searchTools", "describeNamespace", "describeTool", "ALL_TOOLS"]) {
		assert.equal(getScriptReach(`await ${globalName}("vault")`), "all");
	}
	assert.deepEqual(getScriptReach('await tools.read({ path: "README.md" })'), [
		"await",
		"tools",
		"read",
		"path",
		"README",
		"md",
	]);
	assert.deepEqual(getScriptReach(undefined), []);
	assert.deepEqual(getScriptReach(null), []);
	assert.deepEqual(getScriptReach(42), []);
});

test("prepareReplLoadout falls back to embedding catalog in codemode.description when usePromptSection=false", () => {
	const readTool = {
		name: "read",
		description: "Read a file.",
		parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
		outputSchema: { type: "object", properties: { content: { type: "string" } }, required: ["content"] },
	};
	const customDirect = {
		name: "custom_note",
		description: "Save a note.",
		parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
	};
	const cmHelper = {
		name: "helper_tool",
		description: "Standalone helper.",
		parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
	};
	const deferredMcp = {
		name: "mcp__vault__lookup",
		description: "Lookup secret.",
		parameters: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
	};
	const toolSearchTool = {
		name: TOOL_SEARCH_TOOL_NAME,
		description: "Search for deferred tools.",
		parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
	};
	const codemodeTool = {
		name: "codemode",
		description: "placeholder",
		parameters: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
	};

	const exposures = new Map([
		["read", "direct"],
		["custom_note", "direct"],
		["helper_tool", "codemode"],
		["mcp__vault__lookup", "deferred"],
		[TOOL_SEARCH_TOOL_NAME, "model-only"],
		["codemode", "model-only"],
	]);
	const namespaces = new Map([
		["mcp__vault__lookup", { name: "vault", description: "Secrets vault" }],
	]);
	const guidelines = new Map([["helper_tool", ["Keep queries short."]]]);

	const loadout = {
		declared: [readTool, customDirect, toolSearchTool, codemodeTool],
		callable: [readTool, customDirect, cmHelper, deferredMcp, codemodeTool],
		getExposure: (name) => exposures.get(name) ?? "direct",
		getNamespace: (name) => namespaces.get(name),
		getPromptGuidelines: (name) => guidelines.get(name) ?? [],
	};

	// mode='on': keeps direct tools declared, annotates structured-output read, embeds non-direct catalog in description
	const onChanges = prepareReplLoadout(loadout, { mode: "on", usePromptSection: false, inlineBudget: 3000 });
	assert.deepEqual(onChanges.hiddenDeclarations, []);
	assert.match(onChanges.descriptions.read ?? "", /Codemode: `tools\.read\(args\)` resolves to/);
	assert.equal(onChanges.descriptions.custom_note, undefined);
	assert.match(onChanges.descriptions.codemode ?? "", /### `helper_tool`/);
	assert.match(onChanges.descriptions.codemode ?? "", /Keep queries short\./);
	assert.match(onChanges.descriptions.codemode ?? "", /- vault: Secrets vault/);
	assert.doesNotMatch(onChanges.descriptions.codemode ?? "", /### `read`/);
	assert.doesNotMatch(onChanges.descriptions.codemode ?? "", /mcp__vault__lookup/);

	assert.equal(onChanges.descriptions[TOOL_SEARCH_TOOL_NAME], undefined);
	assert.doesNotMatch(onChanges.descriptions.codemode ?? "", /tool_search/);

	// mode='only': hides direct declared tools and tool_search; inlines direct tools into fallback codemode.description
	const onlyChanges = prepareReplLoadout(loadout, {
		mode: "only",
		usePromptSection: false,
		inlineBudget: 0,
		freeform: true,
	});
	assert.deepEqual(onlyChanges.hiddenDeclarations?.sort(), ["custom_note", "read", TOOL_SEARCH_TOOL_NAME]);
	assert.ok((onlyChanges.descriptions.codemode ?? "").startsWith(buildFreeformInputDescription()));
	assert.match(onlyChanges.descriptions.codemode ?? "", /### `read`/);
	assert.match(onlyChanges.descriptions.codemode ?? "", /### `custom_note`/);
	assert.match(onlyChanges.descriptions.codemode ?? "", /Tools scripts can call: helper_tool/);
	assert.match(onlyChanges.descriptions.codemode ?? "", /- vault: Secrets vault/);
	assert.doesNotMatch(onlyChanges.descriptions.codemode ?? "", /tool_search/);

	// mode='pure': hides direct tools (including excluded read) and tool_search, omits read from fallback catalog
	const pureChanges = prepareReplLoadout(loadout, { mode: "pure", usePromptSection: false, inlineBudget: 0 });
	assert.deepEqual(pureChanges.hiddenDeclarations?.sort(), ["custom_note", "read", TOOL_SEARCH_TOOL_NAME]);
	assert.doesNotMatch(pureChanges.descriptions.codemode ?? "", /### `read`/);
	assert.match(pureChanges.descriptions.codemode ?? "", /### `custom_note`/);
	assert.match(pureChanges.descriptions.codemode ?? "", /- vault: Secrets vault/);
	assert.doesNotMatch(pureChanges.descriptions.codemode ?? "", /tool_search/);
});

test(
	"getReplDirectCallError matches Pi 1.11 codemode directCallError and respects pure-mode exclusions",
	{ skip: !piNodeModules && "Pi install not found; set PI_NODE_MODULES" },
	async () => {
		const upstreamToolPath = join(
			piNodeModules,
			"@earendil-works/pi-coding-agent/dist/extensions/codemode/tool.js",
		);
		const upstreamDirectCallError = existsSync(upstreamToolPath)
			? (await import(pathToFileURL(upstreamToolPath).href)).createCodemodeToolDefinition().directCallError
			: undefined;

		const readTool = { name: "read" };
		const bashTool = { name: "bash" };
		const cmHelper = { name: "helper_tool" };
		const deferredMcp = { name: "mcp__vault-prod__get-item" };
		const codemodeTool = { name: "codemode" };
		const loadout = {
			declared: [readTool, codemodeTool],
			callable: [readTool, bashTool, cmHelper, deferredMcp, codemodeTool],
		};

		const cases = ["helper_tool", "mcp__vault-prod__get-item", "read", "bash", "codemode", "unknown_tool"];
		if (upstreamDirectCallError) {
			for (const mode of ["on", "only"]) {
				for (const name of cases) {
					assert.equal(
						getReplDirectCallError(name, loadout, mode),
						upstreamDirectCallError(name, loadout),
						`getReplDirectCallError(${name}, ${mode}) drifted from Pi`,
					);
				}
			}
		}

		assert.equal(
			getReplDirectCallError("helper_tool", loadout, "pure"),
			"Tool helper_tool is not available as a direct tool call: call it from a codemode script, as `await tools.helper_tool(args)`",
		);
		assert.equal(
			getReplDirectCallError("mcp__vault-prod__get-item", loadout, "pure"),
			"Tool mcp__vault-prod__get-item is not available as a direct tool call: call it from a codemode script, as `await tools.mcp__vault_prod__get_item(args)`",
		);
		// Active declared tools, pure-excluded built-ins, codemode itself, and unknown tools return undefined
		assert.equal(getReplDirectCallError("read", loadout, "pure"), undefined);
		assert.equal(getReplDirectCallError("bash", loadout, "pure"), undefined);
		assert.equal(getReplDirectCallError("codemode", loadout, "pure"), undefined);
		assert.equal(getReplDirectCallError("unknown_tool", loadout, "pure"), undefined);

		// tool_search: unchanged in mode='on', redirected to await api(...) in only/pure (never tools.tool_search)
		assert.equal(getReplDirectCallError(TOOL_SEARCH_TOOL_NAME, loadout, "on"), undefined);
		for (const mode of ["only", "pure"]) {
			const msg = getReplDirectCallError(TOOL_SEARCH_TOOL_NAME, loadout, mode);
			assert.equal(msg, TOOL_SEARCH_DIRECT_CALL_ERROR);
			assert.match(msg, /await api(...)/);
			assert.doesNotMatch(msg, /tools.tool_search/);
		}
		for (const mode of ["on", "only", "pure"]) {
			assert.equal(isExposedReplTool(TOOL_SEARCH_TOOL_NAME, mode), false);
		}
	},
);
