import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
	resolvePiNodeModules,
	stripSourceMapComment,
	VENDORED_FILES,
} from "../scripts/sync-pi-codemode.mjs";
import { createReplCodemodeSection } from "../src/loadout.ts";

// `src/vendor/pi-codemode/` holds a read-only copy of the zero-dependency subset of
// `@earendil-works/pi-codemode` (names, declarations, ranking, discovery). This test fails when
// a Pi upgrade changes upstream files so `node pi/scripts/sync-pi-codemode.mjs` can re-sync them.

const VENDOR_DIR = resolve(fileURLToPath(new URL("../src/vendor/pi-codemode", import.meta.url)));
const piNodeModules = resolvePiNodeModules();

test(
	"vendored pi-codemode files match installed @earendil-works/pi-codemode byte for byte",
	{ skip: !piNodeModules && "Pi install not found; set PI_NODE_MODULES" },
	() => {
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

test(
	"createReplCodemodeSection in mode='only' matches Pi 1.10 createCodemodeSection byte for byte",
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

		for (const budget of [0, 3000]) {
			const ours = createReplCodemodeSection(tools, pending, active, "only", budget);
			const theirs = createCodemodeSection(tools, pending, active, "only", budget);
			assert.equal(ours, theirs, `createReplCodemodeSection(only, budget=${budget}) drifted from Pi`);
		}
	},
);
