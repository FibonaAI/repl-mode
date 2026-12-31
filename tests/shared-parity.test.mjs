// Cross-package parity & unit tests for shared Pi and OpenCode (.ts) modules.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { getSharedTargets, listExtraSharedTargets, listSharedModules } from "../scripts/sync-shared.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as piFmt from "../pi/src/shared/output-format.ts";
import * as ocFmt from "../opencode/src/shared/output-format.ts";
import * as piCleanup from "../pi/src/shared/output-cleanup.ts";
import * as ocCleanup from "../opencode/src/shared/output-cleanup.ts";
import * as piMem from "../pi/src/shared/repl-memory.ts";
import * as ocMem from "../opencode/src/shared/repl-memory.ts";
import { finalizeCapturedImages as piFinalizeImages } from "../pi/src/images.ts";
import { finalizeCapturedImages as ocFinalizeImages } from "../opencode/src/images.ts";

const MIB = 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const PNG_1X1_BYTES = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
	"base64",
);

function makeSessionDir(root, name, { sizeBytes = 100, ageMs = 0, now = Date.now(), fileName = "spill.txt" } = {}) {
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	if (sizeBytes > 0) writeFileSync(join(dir, fileName), Buffer.alloc(sizeBytes, 0x61));
	const stamp = new Date(now - ageMs);
	utimesSync(dir, stamp, stamp);
	return dir;
}

test("pi and opencode generated shared .ts modules match shared/ single source of truth", () => {
	const modules = listSharedModules();
	assert.deepEqual(modules, ["output-cleanup", "output-format", "prompt-core", "repl-child-helpers", "repl-memory", "repl-process"]);
	assert.deepEqual(listExtraSharedTargets(modules), [], "generated src/shared/ dirs should not contain stale files");
	for (const name of modules) {
		for (const target of getSharedTargets(name)) {
			assert.equal(
				readFileSync(target.absPath, "utf8"),
				target.expected,
				`${target.relPath} drifted from shared/${name}.ts; run npm run sync:shared`,
			);
		}
	}
});

test("shared output-format edge cases: CRLF, maxChars=0, headBudget, trailing newline, resolvers, and formatCellTextView", (t) => {
	const base = mkdtempSync(join(tmpdir(), "repl-fmt-parity-"));
	t.after(() => rmSync(base, { recursive: true, force: true }));

	for (const [pkg, fmt] of [["pi", piFmt], ["opencode", ocFmt]]) {
		assert.equal(fmt.collapseCarriageReturns("a\r\nb\r\n"), "a\r\nb\r\n", pkg);
		assert.equal(fmt.collapseCarriageReturns("step 1\rstep 2\r\nline2\r\n"), "step 2\r\nline2\r\n", pkg);

		const zero = fmt.truncateMiddle("0123456789", 0);
		assert.equal(zero.truncated, true, pkg);
		assert.equal(zero.text, "[... 10 characters omitted ...]", pkg);

		const exactHead = fmt.truncateMiddle("abc\ndef\nghi\njkl\nmno", 12);
		assert.equal(exactHead.truncated, true, pkg);
		assert.ok(exactHead.text.startsWith("abc\n[..."), pkg);

		const longTrailing = "h\n" + "x".repeat(200) + "TAIL_END\n";
		const res = fmt.truncateMiddle(longTrailing, 60);
		assert.equal(res.truncated, true, pkg);
		assert.match(res.text, /TAIL_END/, pkg);

		assert.equal(fmt.formatTimeoutSeconds(300), "300s", pkg);
		assert.equal(fmt.formatTimeoutSeconds(0.1 + 0.2), "0.3s", pkg);

		assert.equal(fmt.resolveMaxViewChars(undefined), fmt.DEFAULT_MAX_VIEW_CHARS, pkg);
		assert.throws(() => fmt.resolveMaxViewChars(0, "custom.maxViewChars"), /custom\.maxViewChars must be a positive integer/);
		assert.equal(fmt.resolveMaxLineChars(undefined), fmt.DEFAULT_MAX_LINE_CHARS, pkg);
		assert.equal(fmt.resolveMaxLineChars(0), 0, pkg);
		assert.throws(() => fmt.resolveMaxLineChars(-1, "custom.maxLineChars"), /custom\.maxLineChars must be a non-negative integer/);

		const outDir = join(base, pkg);
		const view = fmt.formatCellTextView("a".repeat(200), "e".repeat(200), outDir, 100, fmt.DEFAULT_MAX_LINE_CHARS, undefined, `${pkg}-`);
		assert.equal(view.truncated, true, pkg);
		assert.ok(view.fullOutputPath?.includes(`${pkg}-`), pkg);
		assert.equal(readFileSync(view.fullOutputPath, "utf8"), `${"a".repeat(200)}\n${"e".repeat(200)}`, pkg);
	}
});

test("stripAnsi strips SGR/CSI/OSC escapes while preserving CRLF, tabs, and CR-collapse semantics", () => {
	assert.equal(piFmt.stripAnsi("\x1b[31mred\x1b[0m\t\x1b[38;2;1;2;3mrgb\x1b[0m\r\n"), "red\trgb\r\n");
	assert.equal(piFmt.stripAnsi("\x1b]8;;https://example.com\x07link\x1b]8;;\x07"), "link");
	const progress = "Downloading 10%\r\x1b[2KDownloading 100%\r\x1b[0m";
	assert.equal(piFmt.collapseCarriageReturns(piFmt.stripAnsi(progress)), "Downloading 100%");
});

test("capLongLines caps ultra-long lines, preserves normal JSON/CRLF/surrogates, and aligns caret windows", () => {
	const normalJson = JSON.stringify({ items: Array.from({ length: 40 }, (_, i) => ({ id: i, name: `item-${i}` })) });
	assert.ok(normalJson.length > 500 && normalJson.length < piFmt.DEFAULT_MAX_LINE_CHARS);
	const unchanged = piFmt.capLongLines(normalJson);
	assert.equal(unchanged.truncated, false);
	assert.equal(unchanged.cappedLines, 0);
	assert.equal(unchanged.text, normalJson);

	const longMiddle = `head-line\r\nSTART:${"x".repeat(5000)}:END\r\ntail-line`;
	const capped = piFmt.capLongLines(longMiddle, 200);
	assert.equal(capped.truncated, true);
	assert.equal(capped.cappedLines, 1);
	const cappedParts = capped.text.split("\r\n");
	assert.equal(cappedParts.length, 3);
	assert.equal(cappedParts[0], "head-line");
	assert.equal(cappedParts[2], "tail-line");
	assert.ok(cappedParts[1].length <= 200, `expected <= 200, got ${cappedParts[1].length}`);
	assert.match(cappedParts[1], /^START:.*\[\.\.\. \d+ characters omitted \.\.\.\].*:END$/);

	const emojiLine = "😀".repeat(300);
	const cappedEmoji = piFmt.capLongLines(emojiLine, 100);
	assert.equal(cappedEmoji.truncated, true);
	assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(cappedEmoji.text));

	const prefix = "var a=1;".repeat(400);
	const token = "undefObj.boom()";
	const suffix = "var b=2;".repeat(400);
	const bundleErr = `bundle.mjs:1\n${prefix}${token}${suffix}\n${" ".repeat(prefix.length)}^~~~~\nReferenceError: undefObj is not defined`;
	const cappedCaret = piFmt.capLongLines(bundleErr, 240);
	assert.equal(cappedCaret.truncated, true);
	assert.equal(cappedCaret.cappedLines, 1);
	const caretLines = cappedCaret.text.split("\n");
	assert.equal(caretLines.length, 4);
	assert.ok(caretLines[1].length <= 240, `expected <= 240, got ${caretLines[1].length}`);
	const tokenIdx = caretLines[1].indexOf(token);
	const caretIdx = caretLines[2].indexOf("^~~~~");
	assert.ok(tokenIdx > 0, "expected offending token in caret window");
	assert.equal(caretIdx, tokenIdx, "expected realigned caret directly under offending token");

	const gutterLine = `1 | ${prefix}${token}${suffix}`;
	const gutterCaret = `  | ${" ".repeat(prefix.length)}^^^`;
	const cappedGutter = piFmt.capLongLines(`${gutterLine}\n${gutterCaret}`, 240);
	const gLines = cappedGutter.text.split("\n");
	assert.equal(gLines[1].indexOf("^^^"), gLines[0].indexOf(token));

	const headCaretInput = `const bad = 1;${"x".repeat(500)}\n      ^^^\nSyntaxError`;
	const headCaretRes = piFmt.capLongLines(headCaretInput, 160);
	const hLines = headCaretRes.text.split("\n");
	assert.equal(hLines[1], "      ^^^");
	assert.equal(hLines[0].slice(6, 9), "bad");

	const allCarets = `${"a".repeat(300)}\n${"^".repeat(300)}`;
	const cappedAllCarets = piFmt.capLongLines(allCarets, 120);
	assert.equal(cappedAllCarets.cappedLines, 2);
	assert.ok(cappedAllCarets.text.split("\n")[1].length <= 120);

	assert.deepEqual(piFmt.capLongLines("x".repeat(10_000), 0), {
		text: "x".repeat(10_000),
		truncated: false,
		cappedLines: 0,
	});
});

test("formatOutputAndErrorView strips ANSI, caps long lines with raw spill, and avoids double spill notices", () => {
	let spillCalls = 0;
	const cleanOnly = piFmt.formatOutputAndErrorView(
		"\x1b[31m".repeat(100) + "ok" + "\x1b[0m".repeat(100),
		"\x1b[33mwarn\x1b[0m",
		50,
		() => {
			spillCalls += 1;
			return { fullOutputPath: "/tmp/spill.txt", spillSuffix: ". Full output saved to: /tmp/spill.txt" };
		},
	);
	assert.equal(spillCalls, 0);
	assert.equal(cleanOnly.truncated, false);
	assert.equal(cleanOnly.outputText, "ok");
	assert.equal(cleanOnly.errorText, "warn");

	const spilledPayloads = [];
	const rawLongErr = `\x1b[31mbundle.mjs:1\x1b[0m\n${"a".repeat(6000)}\nTypeError: boom`;
	const longLineOnly = piFmt.formatOutputAndErrorView(
		"",
		rawLongErr,
		50_000,
		(raw) => {
			spilledPayloads.push(raw);
			return { fullOutputPath: "/tmp/long.txt", spillSuffix: ". Full output saved to: /tmp/long.txt" };
		},
	);
	assert.equal(longLineOnly.truncated, true);
	assert.equal(longLineOnly.fullOutputPath, "/tmp/long.txt");
	assert.equal(spilledPayloads.length, 1);
	assert.equal(spilledPayloads[0], rawLongErr);
	assert.doesNotMatch(longLineOnly.errorText, /\x1b/);
	assert.match(longLineOnly.errorText, /\[Long lines truncated: 1 line exceeded 4000 characters\. Full output saved to: \/tmp\/long\.txt\]/);

	const rawBoth = `${"a".repeat(6000)}\n${Array.from({ length: 100 }, (_, i) => `line-${i}-${"b".repeat(80)}`).join("\n")}`;
	const bothTrunc = piFmt.formatOutputAndErrorView(
		rawBoth,
		"",
		5000,
		() => ({ fullOutputPath: "/tmp/both.txt", spillSuffix: ". Full output saved to: /tmp/both.txt" }),
	);
	assert.equal(bothTrunc.truncated, true);
	assert.match(bothTrunc.outputText, /Output truncated:.*Full output saved to: \/tmp\/both\.txt/);
	assert.doesNotMatch(bothTrunc.outputText, /Long lines truncated:/);
});

test("formatOutputAndErrorView preserves pre-truncated subprocess raw streams and propagates truncation state", () => {
	const spilled = [];
	const preCapped = piFmt.formatOutputAndErrorView(
		"",
		"Error: failed\nstdout:\nHEAD [... 2000 characters omitted ...] TAIL",
		50_000,
		(raw) => {
			spilled.push(raw);
			return { fullOutputPath: "/tmp/sub-cap.txt", spillSuffix: ". Full output saved to: /tmp/sub-cap.txt" };
		},
		4_000,
		{
			spillError: "Error: failed\nstdout:\n\x1b[31mHEAD_FULL_MID_TAIL\x1b[0m",
			preCappedErrorLines: 1,
		},
	);
	assert.equal(preCapped.truncated, true);
	assert.equal(preCapped.fullOutputPath, "/tmp/sub-cap.txt");
	assert.equal(spilled[0], "Error: failed\nstdout:\n\x1b[31mHEAD_FULL_MID_TAIL\x1b[0m");
	assert.match(preCapped.errorText, /\[Long lines truncated: 1 line exceeded 4000 characters\. Full output saved to: \/tmp\/sub-cap\.txt\]/);

	const spilledStream = [];
	const preStream = piFmt.formatOutputAndErrorView(
		"",
		"Error: failed\nstdout:\nL1\n[... 5000 characters omitted ...]\nL200",
		50_000,
		(raw) => {
			spilledStream.push(raw);
			return { fullOutputPath: "/tmp/sub-stream.txt", spillSuffix: ". Full output saved to: /tmp/sub-stream.txt" };
		},
		4_000,
		{
			spillError: "Error: failed\nstdout:\nL1\nFULL_MIDDLE\nL200",
			preTruncatedError: true,
		},
	);
	assert.equal(preStream.truncated, true);
	assert.equal(preStream.fullOutputPath, "/tmp/sub-stream.txt");
	assert.equal(spilledStream[0], "Error: failed\nstdout:\nL1\nFULL_MIDDLE\nL200");
	assert.match(preStream.errorText, /\[Error truncated\. Full output saved to: \/tmp\/sub-stream\.txt\]/);

	const spilledBoth = [];
	const both = piFmt.formatOutputAndErrorView(
		"OUT_" + "x".repeat(500),
		"Error: failed\nstdout:\nSHORT_VIEW",
		200,
		(raw) => {
			spilledBoth.push(raw);
			return { fullOutputPath: "/tmp/sub-both.txt", spillSuffix: ". Full output saved to: /tmp/sub-both.txt" };
		},
		4_000,
		{
			spillError: "Error: failed\nstdout:\nFULL_UNTRUNCATED_STREAM",
			preCappedErrorLines: 1,
		},
	);
	assert.equal(both.truncated, true);
	assert.match(spilledBoth[0], /FULL_UNTRUNCATED_STREAM/);
	assert.doesNotMatch(both.errorText, /Long lines truncated:/);
});

test("pi and opencode repl-memory defaults, thresholds, and validation stay aligned", () => {
	assert.equal(ocMem.DEFAULT_MAX_MEMORY_MIB, piMem.DEFAULT_MAX_MEMORY_MIB);
	assert.equal(piMem.DEFAULT_MAX_MEMORY_MIB, 512);
	assert.equal(ocMem.DEFAULT_MEMORY_WARNING_RATIO, piMem.DEFAULT_MEMORY_WARNING_RATIO);
	assert.equal(piMem.DEFAULT_MEMORY_WARNING_RATIO, 0.8);

	for (const [pkg, mem] of [["pi", piMem], ["opencode", ocMem]]) {
		assert.equal(mem.resolveMaxMemoryMiB(undefined), 512, pkg);
		assert.equal(mem.resolveMaxMemoryMiB(null), 512, pkg);
		assert.equal(mem.resolveMaxMemoryMiB(256), 256, pkg);
		assert.throws(() => mem.resolveMaxMemoryMiB(0, "pkg.maxMemoryMiB"), /pkg\.maxMemoryMiB must be a positive integer in MiB/);
		assert.throws(() => mem.resolveMaxMemoryMiB(1.5), TypeError);
	}

	const ratioCases = [
		[undefined, 0.8],
		[null, null],
		[0, null],
		[0.5, 0.5],
		[0.75, 0.75],
		[1, 1],
	];
	for (const [input, expected] of ratioCases) {
		assert.equal(piMem.resolveMemoryWarningRatio(input), expected, String(input));
		assert.equal(ocMem.resolveMemoryWarningRatio(input), expected, String(input));
	}

	for (const bad of [-0.1, 1.01, Number.NaN, Number.POSITIVE_INFINITY, "0.8", false, {}]) {
		assert.throws(() => piMem.resolveMemoryWarningRatio(bad, "replMode.memoryWarningRatio"), /replMode\.memoryWarningRatio must be a number/);
		assert.throws(() => ocMem.resolveMemoryWarningRatio(bad, "opencode-repl-mode memoryWarningRatio"), /opencode-repl-mode memoryWarningRatio must be a number/);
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
		assert.equal(piMem.memoryLimitReason(rssBytes, limitMiB), expectedLimit, label);
		assert.equal(ocMem.memoryLimitReason(rssBytes, limitMiB), expectedLimit, label);
		assert.deepEqual(piMem.createMemoryWarningTracker(limitMiB)(rssBytes, ratio), expectedWarning, label);
		assert.deepEqual(ocMem.createMemoryWarningTracker(limitMiB)(rssBytes, ratio), expectedWarning, label);
	}
});

test("shared repl-memory warns once per level until RSS drops below 75%", () => {
	for (const mem of [piMem, ocMem]) {
		const check = mem.createMemoryWarningTracker(100);
		assert.deepEqual(check(80 * MIB), { rssMiB: 80, limitMiB: 100 });
		assert.equal(check(95 * MIB - 1), undefined, "do not escalate on rounded MiB");
		assert.deepEqual(check(95 * MIB), { rssMiB: 95, limitMiB: 100 });
		for (const sample of [100 * MIB, 90 * MIB, 75 * MIB, undefined, NaN, 80 * MIB, 95 * MIB]) {
			assert.equal(check(sample), undefined, String(sample));
		}
		assert.equal(check(75 * MIB - 1), undefined);
		assert.equal(check(80 * MIB)?.rssMiB, 80);
		assert.equal(check(96 * MIB)?.rssMiB, 96);

		// A first sample already above 95% consumes both levels, including on a new child.
		const fresh = mem.createMemoryWarningTracker(512);
		const notices = [503, 488, 489, 489, 428].map(mib => fresh(mib * MIB)).filter(Boolean);
		assert.deepEqual(notices, [{ rssMiB: 503, limitMiB: 512 }]);
	}
});

test("shared repl-memory honors custom thresholds and re-arms on configuration changes", () => {
	for (const mem of [piMem, ocMem]) {
		const check = mem.createMemoryWarningTracker(100);
		assert.equal(check(95 * MIB, 0.98), undefined);
		assert.equal(check(98 * MIB, 0.98)?.rssMiB, 98);
		assert.equal(check(99 * MIB, 0.98), undefined);
		assert.equal(check(60 * MIB, 0.5)?.rssMiB, 60);
		assert.equal(check(60 * MIB, 0.5), undefined);
		assert.equal(check(49 * MIB, 0.5), undefined);
		assert.equal(check(60 * MIB, 0.5)?.rssMiB, 60);
		assert.equal(check(99 * MIB, null), undefined);
		assert.equal(check(60 * MIB, 0.5)?.rssMiB, 60);
	}
});

test("shared output-cleanup: TTL expiry, size-cap LRU, active session + saved image preservation, symlinks, resilience, and throttling", async (t) => {
	const base = mkdtempSync(join(tmpdir(), "repl-cleanup-parity-"));
	const lockedDirs = [];
	t.after(() => {
		for (const d of lockedDirs) {
			try {
				chmodSync(d, 0o700);
			} catch {
				/* ignore */
			}
		}
		rmSync(base, { recursive: true, force: true });
	});

	for (const [pkg, cleanup] of [["pi", piCleanup], ["opencode", ocCleanup]]) {
		assert.equal(cleanup.DEFAULT_OUTPUT_TTL_MS, 7 * DAY_MS, pkg);
		assert.equal(cleanup.DEFAULT_OUTPUT_MAX_BYTES, 100 * 1024 * 1024, pkg);
		const now = 2_000_000_000_000;

		// 1. TTL expiry
		const ttlRoot = join(base, pkg, "ttl");
		const expired = makeSessionDir(ttlRoot, "sess-expired", { sizeBytes: 512, ageMs: 8 * DAY_MS, now });
		const fresh = makeSessionDir(ttlRoot, "sess-fresh", { sizeBytes: 256, ageMs: 6 * DAY_MS, now });
		const ttlRes = await cleanup.cleanupOutputDirs(ttlRoot, { now });
		assert.equal(ttlRes.errors, 0, pkg);
		assert.equal(ttlRes.deletedDirs, 1, pkg);
		assert.equal(ttlRes.deletedBytes, 512, pkg);
		assert.equal(ttlRes.remainingBytes, 256, pkg);
		assert.equal(existsSync(expired), false, pkg);
		assert.equal(existsSync(fresh), true, pkg);

		// 2. Size-cap LRU eviction (oldest mtime first)
		const lruRoot = join(base, pkg, "lru");
		const oldest = makeSessionDir(lruRoot, "sess-1", { sizeBytes: 400, ageMs: 5 * DAY_MS, now });
		const older = makeSessionDir(lruRoot, "sess-2", { sizeBytes: 400, ageMs: 3 * DAY_MS, now });
		const newer = makeSessionDir(lruRoot, "sess-3", { sizeBytes: 400, ageMs: 1 * DAY_MS, now });
		const newest = makeSessionDir(lruRoot, "sess-4", { sizeBytes: 400, ageMs: 1000, now });
		const lruRes = await cleanup.cleanupOutputDirs(lruRoot, { ttlMs: 7 * DAY_MS, maxBytes: 900, now });
		assert.equal(lruRes.deletedDirs, 2, pkg);
		assert.equal(lruRes.remainingBytes, 800, pkg);
		assert.equal(existsSync(oldest), false, pkg);
		assert.equal(existsSync(older), false, pkg);
		assert.equal(existsSync(newer), true, pkg);
		assert.equal(existsSync(newest), true, pkg);

		// 3. Active session(s) + saved images + symlinked preserveDirs + prefix-similar sibling + loose files/symlinks
		const activeBase = join(base, pkg, "active-case");
		const outputsRoot = join(activeBase, "outputs");
		const aliasRoot = join(activeBase, "outputs-alias");
		const externalKeep = join(activeBase, "external-keep");
		mkdirSync(outputsRoot, { recursive: true });
		mkdirSync(externalKeep, { recursive: true });
		writeFileSync(join(externalKeep, "important.txt"), "do-not-delete");
		symlinkSync(outputsRoot, aliasRoot);
		const looseFile = join(outputsRoot, ".DS_Store");
		writeFileSync(looseFile, "meta");
		const symSession = join(outputsRoot, "symlinked-session");
		symlinkSync(externalKeep, symSession);

		const activeDir = join(outputsRoot, "sess-active");
		mkdirSync(activeDir, { recursive: true });
		const savedImagePath =
			pkg === "pi"
				? (await piFinalizeImages([{ bytes: PNG_1X1_BYTES, mimeType: "image/png" }], { outputDir: activeDir })).savedImages[0]
				: ocFinalizeImages([{ bytes: PNG_1X1_BYTES, mimeType: "image/png" }], { outputDir: activeDir }).savedPaths[0];
		assert.ok(savedImagePath && existsSync(savedImagePath), pkg);
		writeFileSync(join(activeDir, "spill.txt"), Buffer.alloc(1000, 0x78));
		utimesSync(activeDir, new Date(now - 30 * DAY_MS), new Date(now - 30 * DAY_MS));

		const prefixSibling = makeSessionDir(outputsRoot, "sess-active-old", { sizeBytes: 300, ageMs: 10 * DAY_MS, now });
		const nestedSibling = join(outputsRoot, "sess-nested");
		mkdirSync(join(nestedSibling, "sub"), { recursive: true });
		writeFileSync(join(nestedSibling, "sub", "data.txt"), Buffer.alloc(400, 0x79));
		symlinkSync(externalKeep, join(nestedSibling, "ext-link"));
		utimesSync(nestedSibling, new Date(now - 2 * DAY_MS), new Date(now - 2 * DAY_MS));

		const activeRes = await cleanup.cleanupOutputDirs(outputsRoot, {
			preserveDirs: [join(aliasRoot, "sess-active")],
			ttlMs: 7 * DAY_MS,
			maxBytes: 500,
			now,
		});
		assert.equal(activeRes.errors, 0, pkg);
		assert.equal(activeRes.scannedDirs, 3, pkg);
		assert.equal(activeRes.deletedDirs, 2, pkg);
		assert.equal(existsSync(prefixSibling), false, pkg);
		assert.equal(existsSync(nestedSibling), false, pkg);
		assert.equal(existsSync(activeDir), true, pkg);
		assert.equal(existsSync(savedImagePath), true, pkg);
		assert.equal(existsSync(looseFile), true, pkg);
		assert.equal(existsSync(symSession), true, pkg);
		assert.equal(existsSync(join(externalKeep, "important.txt")), true, pkg);

		// 4. Resilience: missing root, non-dir root, locked dir, single-flight + throttling
		const missing = await cleanup.cleanupOutputDirs(join(base, pkg, "missing"));
		assert.deepEqual(missing, { scannedDirs: 0, deletedDirs: 0, deletedBytes: 0, remainingBytes: 0, errors: 0 }, pkg);

		const fileRoot = join(base, pkg, "file-as-root");
		writeFileSync(fileRoot, "x");
		assert.equal((await cleanup.cleanupOutputDirs(fileRoot)).errors, 1, pkg);

		const permRoot = join(base, pkg, "perm");
		const deletable = makeSessionDir(permRoot, "deletable", { sizeBytes: 200, ageMs: 10 * DAY_MS, now });
		const locked = makeSessionDir(permRoot, "locked", { sizeBytes: 200, ageMs: 10 * DAY_MS, now });
		if (process.platform !== "win32" && process.getuid?.() !== 0) {
			chmodSync(locked, 0o500);
			lockedDirs.push(locked);
			const permRes = await cleanup.cleanupOutputDirs(permRoot, { ttlMs: 7 * DAY_MS, now });
			assert.equal(existsSync(deletable), false, pkg);
			assert.equal(existsSync(locked), true, pkg);
			assert.equal(permRes.deletedDirs, 1, pkg);
			assert.ok(permRes.errors >= 1, pkg);
			chmodSync(locked, 0o700);
		}

		const throttleRoot = join(base, pkg, "throttle");
		mkdirSync(throttleRoot, { recursive: true });
		cleanup.resetOutputCleanupThrottle(throttleRoot);
		const t1 = makeSessionDir(throttleRoot, "s1", { sizeBytes: 100, ageMs: 10 * DAY_MS, now });
		const p1 = cleanup.scheduleOutputCleanup(throttleRoot, { ttlMs: 7 * DAY_MS, minIntervalMs: 60_000, now });
		const p2 = cleanup.scheduleOutputCleanup(throttleRoot, { ttlMs: 7 * DAY_MS, minIntervalMs: 60_000, now });
		assert.equal(p1, p2, pkg);
		assert.equal((await p1).deletedDirs, 1, pkg);
		assert.equal(existsSync(t1), false, pkg);

		const t2 = makeSessionDir(throttleRoot, "s2", { sizeBytes: 100, ageMs: 10 * DAY_MS, now });
		assert.equal(await cleanup.scheduleOutputCleanup(throttleRoot, { ttlMs: 7 * DAY_MS, minIntervalMs: 60_000, now: now + 1000 }), undefined, pkg);
		assert.equal(existsSync(t2), true, pkg);
		assert.equal((await cleanup.scheduleOutputCleanup(throttleRoot, { ttlMs: 7 * DAY_MS, minIntervalMs: 60_000, now: now + 60_001 })).deletedDirs, 1, pkg);
		assert.equal(existsSync(t2), false, pkg);
	}
});

test("shared output-cleanup: cross-process active leases protect live siblings and prune dead process leases", async (t) => {
	const base = mkdtempSync(join(tmpdir(), "repl-cleanup-lease-"));
	t.after(() => rmSync(base, { recursive: true, force: true }));

	for (const [pkg, cleanup] of [["pi", piCleanup], ["opencode", ocCleanup]]) {
		const root = join(base, pkg, "outputs");
		const now = Date.now();
		const otherProcDir = makeSessionDir(root, "sess-other-proc", { sizeBytes: 4000, ageMs: 10 * DAY_MS, now });
		const staleDir = makeSessionDir(root, "sess-stale", { sizeBytes: 2000, ageMs: 10 * DAY_MS, now });

		// Spawn a real live helper process that claims otherProcDir via a lease file.
		const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
		t.after(() => {
			try { holder.kill("SIGKILL"); } catch {}
		});
		assert.ok(holder.pid && cleanup.isPidAlive(holder.pid), pkg);

		const leasesDir = join(root, cleanup.ACTIVE_LEASES_DIR_NAME);
		mkdirSync(leasesDir, { recursive: true });
		const liveLeaseFile = join(leasesDir, `${holder.pid}-1.json`);
		writeFileSync(liveLeaseFile, JSON.stringify({ pid: holder.pid, dirs: [otherProcDir] }));

		// Even with ttlMs exceeded and maxBytes smaller than otherProcDir, the live lease must protect it.
		const resLive = await cleanup.cleanupOutputDirs(root, { ttlMs: 7 * DAY_MS, maxBytes: 1000, now });
		assert.equal(resLive.errors, 0, pkg);
		assert.equal(resLive.scannedDirs, 2, `${pkg}: .active dir must not be counted as a session dir`);
		assert.equal(resLive.deletedDirs, 1, pkg);
		assert.equal(existsSync(staleDir), false, pkg);
		assert.equal(existsSync(otherProcDir), true, `${pkg}: live process lease must protect directory`);
		assert.equal(existsSync(liveLeaseFile), true, pkg);

		// Simulate SIGKILL crash leaving the lease file behind.
		await new Promise((resolveExit) => {
			holder.once("exit", resolveExit);
			holder.kill("SIGKILL");
		});
		assert.equal(cleanup.isPidAlive(holder.pid), false, pkg);

		// Next cleanup must prune the now-unowned directory and remove the orphaned lease file.
		const resAfterCrash = await cleanup.cleanupOutputDirs(root, { ttlMs: 7 * DAY_MS, maxBytes: 1000, now });
		assert.equal(resAfterCrash.errors, 0, pkg);
		assert.equal(resAfterCrash.deletedDirs, 1, pkg);
		assert.equal(existsSync(otherProcDir), false, pkg);
		assert.equal(existsSync(liveLeaseFile), false, `${pkg}: orphaned lease file must be cleaned up`);

		// createOutputDirLease: lazy when root missing (createIfMissing=false), creates when true, cleans up on release().
		const freshRoot = join(base, pkg, "fresh-outputs");
		const lease = cleanup.createOutputDirLease(freshRoot);
		t.after(() => lease.release());
		const freshSession = join(freshRoot, "sess-1");
		lease.update([freshSession], { createIfMissing: false });
		assert.equal(existsSync(freshRoot), false, `${pkg}: should not create missing root eagerly`);

		lease.update([freshSession], { createIfMissing: true });
		assert.equal(existsSync(lease.leasePath), true, pkg);
		const leaseData = JSON.parse(readFileSync(lease.leasePath, "utf8"));
		assert.equal(leaseData.pid, process.pid, pkg);
		assert.equal(leaseData.dirs.length, 1, pkg);

		// External custom directory must be ignored by lease.update().
		lease.update([join(base, pkg, "outside-custom-dir")], { createIfMissing: true });
		assert.equal(existsSync(lease.leasePath), false, pkg);

		lease.update([freshSession], { createIfMissing: true });
		assert.equal(existsSync(lease.leasePath), true, pkg);
		lease.release();
		assert.equal(existsSync(lease.leasePath), false, pkg);
		assert.equal(readdirSync(join(freshRoot, cleanup.ACTIVE_LEASES_DIR_NAME)).length, 0, pkg);
	}
});

test("shared output-cleanup: rejects symlinked output root and symlinked .active directory", async (t) => {
	const base = mkdtempSync(join(tmpdir(), "repl-cleanup-symroot-"));
	t.after(() => rmSync(base, { recursive: true, force: true }));

	for (const [pkg, cleanup] of [["pi", piCleanup], ["opencode", ocCleanup]]) {
		const now = Date.now();
		const externalTarget = join(base, pkg, "external-target");
		const externalOldSubdir = makeSessionDir(externalTarget, "old-important-dir", {
			sizeBytes: 4000,
			ageMs: 30 * DAY_MS,
			now,
		});
		const symlinkedOutputsRoot = join(base, pkg, "outputs");
		symlinkSync(externalTarget, symlinkedOutputsRoot);

		// Neither TTL nor size-cap cleanup may follow a symlinked outputs/ root.
		const res = await cleanup.cleanupOutputDirs(symlinkedOutputsRoot, {
			ttlMs: 7 * DAY_MS,
			maxBytes: 100,
			now,
		});
		assert.deepEqual(res, { scannedDirs: 0, deletedDirs: 0, deletedBytes: 0, remainingBytes: 0, errors: 0 }, pkg);
		assert.equal(existsSync(externalOldSubdir), true, `${pkg}: symlinked output root target must never be pruned`);

		// Leases must also refuse to write .active/ inside a symlinked outputs/ root.
		const lease = cleanup.createOutputDirLease(symlinkedOutputsRoot);
		t.after(() => lease.release());
		lease.update([join(symlinkedOutputsRoot, "sess-1")], { createIfMissing: true });
		assert.equal(existsSync(join(externalTarget, cleanup.ACTIVE_LEASES_DIR_NAME)), false, pkg);

		// Symlinked .active/ directory inside a real root must not be followed for lease writes or orphan deletion.
		const realRoot = join(base, pkg, "real-outputs");
		mkdirSync(realRoot, { recursive: true });
		const externalLeases = join(base, pkg, "external-leases");
		mkdirSync(externalLeases, { recursive: true });
		const externalLeaseFile = join(externalLeases, "999999-1.json");
		writeFileSync(externalLeaseFile, JSON.stringify({ pid: 999999, dirs: [join(realRoot, "sess-x")] }));
		symlinkSync(externalLeases, join(realRoot, cleanup.ACTIVE_LEASES_DIR_NAME));

		const realLease = cleanup.createOutputDirLease(realRoot);
		t.after(() => realLease.release());
		realLease.update([join(realRoot, "sess-new")], { createIfMissing: true });
		assert.equal(existsSync(realLease.leasePath), false, pkg);
		await cleanup.cleanupOutputDirs(realRoot, { ttlMs: 7 * DAY_MS, now });
		assert.equal(existsSync(externalLeaseFile), true, `${pkg}: symlinked .active dir must not be followed`);
	}
});
