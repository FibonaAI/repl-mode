// Pi and OpenCode share the same REPL memory limit and soft-warning thresholds and validation.
import test from "node:test";
import assert from "node:assert/strict";
import * as pi from "../pi/src/repl-memory.ts";
import * as opencode from "../opencode/src/repl-memory.mjs";

const MIB = 1024 * 1024;

test("pi and opencode repl-memory defaults, thresholds, and validation stay aligned", () => {
	assert.equal(opencode.DEFAULT_MAX_MEMORY_MIB, pi.DEFAULT_MAX_MEMORY_MIB);
	assert.equal(pi.DEFAULT_MAX_MEMORY_MIB, 512);
	assert.equal(opencode.DEFAULT_MEMORY_WARNING_RATIO, pi.DEFAULT_MEMORY_WARNING_RATIO);
	assert.equal(pi.DEFAULT_MEMORY_WARNING_RATIO, 0.8);

	const ratioCases = [
		[undefined, 0.8],
		[null, null],
		[0, null],
		[0.5, 0.5],
		[0.75, 0.75],
		[1, 1],
	];
	for (const [input, expected] of ratioCases) {
		assert.equal(pi.resolveMemoryWarningRatio(input), expected, String(input));
		assert.equal(opencode.resolveMemoryWarningRatio(input), expected, String(input));
	}

	for (const bad of [-0.1, 1.01, Number.NaN, Number.POSITIVE_INFINITY, "0.8", false, {}]) {
		assert.throws(() => pi.resolveMemoryWarningRatio(bad), TypeError, `pi should reject ${String(bad)}`);
		assert.throws(() => opencode.resolveMemoryWarningRatio(bad), TypeError, `opencode should reject ${String(bad)}`);
	}

	const cases = [
		[undefined, 512, undefined, undefined, undefined],
		[Number.NaN, 512, undefined, undefined, undefined],
		[0, 512, undefined, undefined, undefined],
		[Math.floor(512 * MIB * 0.8), 512, undefined, undefined, undefined],
		[Math.ceil(512 * MIB * 0.8), 512, undefined, undefined, { rssMiB: 410, limitMiB: 512 }],
		[80 * MIB - 1, 100, undefined, undefined, undefined],
		[80 * MIB, 100, undefined, undefined, { rssMiB: 80, limitMiB: 100 }],
		[50 * MIB, 100, 0.5, undefined, { rssMiB: 50, limitMiB: 100 }],
		[50 * MIB - 1, 100, 0.5, undefined, undefined],
		[99 * MIB, 100, 1, undefined, undefined],
		[100 * MIB, 100, 1, undefined, { rssMiB: 100, limitMiB: 100 }],
		[90 * MIB, 100, null, undefined, undefined],
		[90 * MIB, 100, 0, undefined, undefined],
		[512 * MIB, 512, undefined, undefined, { rssMiB: 512, limitMiB: 512 }],
		[512 * MIB + 1, 512, undefined, "REPL memory limit exceeded (513 MiB RSS, limit 512 MiB)", undefined],
	];

	for (const [rssBytes, limitMiB, ratio, expectedLimit, expectedWarning] of cases) {
		const label = `rssBytes=${String(rssBytes)}, limitMiB=${limitMiB}, ratio=${String(ratio)}`;
		assert.equal(pi.memoryLimitReason(rssBytes, limitMiB), expectedLimit, label);
		assert.equal(opencode.memoryLimitReason(rssBytes, limitMiB), expectedLimit, label);
		assert.deepEqual(pi.checkMemoryWarning(rssBytes, limitMiB, ratio), expectedWarning, label);
		assert.deepEqual(opencode.checkMemoryWarning(rssBytes, limitMiB, ratio), expectedWarning, label);
	}
});
