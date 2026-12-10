import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { renderToolSection } from "../src/loadout.ts";

// `src/loadout.ts` mirrors the schema rendering of `@earendil-works/pi-codemode/declarations`
// (Pi's built-in codemode catalog). Pi's extension loader does not alias `pi-codemode`, so the
// renderer is copied instead of imported; this test fails when a Pi upgrade changes the upstream
// rendering so the copy can be re-synced.

function resolvePiNodeModules() {
	const candidates = [];
	if (process.env.PI_NODE_MODULES?.trim()) candidates.push(resolve(process.env.PI_NODE_MODULES.trim()));
	const agentDir = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
	const versionFile = join(agentDir, "install", "current-version");
	if (existsSync(versionFile)) {
		const version = readFileSync(versionFile, "utf8").trim();
		if (version) candidates.push(join(agentDir, "install", "releases", version, "node_modules"));
	}
	return candidates.find((dir) =>
		existsSync(join(dir, "@earendil-works/pi-codemode/dist/declarations.js")) &&
		existsSync(join(dir, "@earendil-works/pi-coding-agent/dist/core/tools/index.js")),
	);
}

const SYNTHETIC_MCP_TOOL = {
	name: "mcp__demo__search",
	description: "Search demo records.",
	parameters: {
		type: "object",
		required: ["query"],
		properties: {
			query: { type: "string", description: "Search text\nsecond line", minLength: 1, maxLength: 200 },
			limit: { anyOf: [{ type: "integer", minimum: 1, maximum: 100 }, { type: "null" }], default: 20 },
			filter: { $ref: "#/$defs/Filter" },
			tags: { type: "array", items: { type: "string" }, uniqueItems: true, maxItems: 8 },
			mode: { enum: ["fast", "full"], deprecated: true },
		},
		$defs: {
			Filter: {
				type: "object",
				properties: { since: { type: "string", format: "date-time" }, score: { type: "number", exclusiveMinimum: 0 } },
			},
		},
	},
	outputSchema: {
		type: "object",
		required: ["results"],
		properties: { results: { type: "array", items: { type: "object", properties: { id: { type: "string" } } } } },
	},
};

const piNodeModules = resolvePiNodeModules();

test("nested catalog sections match Pi codemode renderToolSample", { skip: !piNodeModules && "Pi install not found; set PI_NODE_MODULES" }, async () => {
	const [{ renderToolSample }, { createAllTools }] = await Promise.all([
		import(pathToFileURL(join(piNodeModules, "@earendil-works/pi-codemode/dist/declarations.js")).href),
		import(pathToFileURL(join(piNodeModules, "@earendil-works/pi-coding-agent/dist/core/tools/index.js")).href),
	]);
	const tools = [...Object.values(createAllTools(tmpdir())), SYNTHETIC_MCP_TOOL];
	assert.ok(tools.length >= 8);
	for (const tool of tools) {
		const ours = renderToolSection(tool);
		const body = ours.slice(ours.indexOf("\n") + 1);
		const upstream = renderToolSample({
			name: tool.name,
			description: tool.description,
			inputSchema: tool.parameters,
			outputSchema: tool.outputSchema ?? { type: "string" },
		}).trim();
		assert.equal(body, upstream, `catalog section for ${tool.name} drifted from pi-codemode`);
	}
});
