// The Pi and OpenCode prompts describe the same environment; only runtime-specific wording may differ.
import test from "node:test";
import assert from "node:assert/strict";
import * as pi from "../pi/src/prompt.ts";
import * as opencode from "../opencode/src/prompt.mjs";

/** Map OpenCode wording onto Pi wording; every other character must match. */
function asPi(text) {
	return text
		.replaceAll("standard Bun and Node.js APIs", "standard Node.js APIs")
		.replaceAll("Bun runtime", "Node.js runtime")
		.replaceAll("Bun REPL", "Node.js REPL")
		.replaceAll('`"$REPL_ENV/bin/bun" add --cwd "$REPL_ENV" ...`', '`npm --prefix "$REPL_ENV" install ...`')
		.replaceAll("[opencode-repl-mode]", "[pi-repl-mode]");
}

test("tool intro lines match apart from the runtime name", () => {
	assert.deepEqual(opencode.REPL_TOOL_INTRO_BASE.map(asPi), [...pi.REPL_TOOL_INTRO_BASE]);
});

test("guidelines are mode-independent and match across package-install settings", () => {
	for (const allowPackageInstall of [false, true]) {
		assert.deepEqual(
			opencode.buildReplPromptGuidelines({ allowPackageInstall }).map(asPi),
			pi.buildReplPromptGuidelines({ allowPackageInstall }),
			`allowPackageInstall=${allowPackageInstall}`,
		);
	}
});

test("codemode descriptions keep the same structure with and without callable tools", () => {
	for (const hasCallableTools of [false, true]) {
		const oc = opencode.buildCodemodeDescription("", { hasCallableTools }).split("\n");
		const p = pi.buildCodemodeDescription("", { hasCallableTools }).split("\n");
		assert.equal(oc.length, p.length);
		assert.deepEqual(oc.map((line) => asPi(line).split(":")[0]), p.map((line) => line.split(":")[0]));
	}
});

test("reset and compaction notices match", () => {
	assert.equal(asPi(opencode.buildReplResetNotice("x")), pi.buildReplResetNotice("x"));
	assert.equal(asPi(opencode.REPL_COMPACTION_NOTICE), pi.REPL_COMPACTION_NOTICE);
});
