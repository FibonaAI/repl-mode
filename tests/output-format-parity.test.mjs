// Pi and OpenCode share identical output formatting logic (only indentation style differs).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as piFmt from "../pi/src/output-format.mjs";

const normalizeIndent = (src) => src.replace(/^\t+/gm, (tabs) => "  ".repeat(tabs.length));

test("pi and opencode output-format.mjs stay identical modulo indentation", () => {
	const piSrc = readFileSync(new URL("../pi/src/output-format.mjs", import.meta.url), "utf8");
	const ocSrc = readFileSync(new URL("../opencode/src/output-format.mjs", import.meta.url), "utf8");
	assert.equal(normalizeIndent(piSrc), ocSrc);
});

test("output-format edge cases: CRLF preservation, maxChars=0, headBudget bound, trailing newline", () => {
	// Pure CRLF is preserved verbatim; bare CR progress lines collapse while CRLF lines stay intact.
	assert.equal(piFmt.collapseCarriageReturns("a\r\nb\r\n"), "a\r\nb\r\n");
	assert.equal(piFmt.collapseCarriageReturns("step 1\rstep 2\r\nline2\r\n"), "step 2\r\nline2\r\n");

	// maxChars=0 reports exact omittedChars without off-by-one.
	const zero = piFmt.truncateMiddle("0123456789", 0);
	assert.equal(zero.truncated, true);
	assert.equal(zero.text, "[... 10 characters omitted ...]");

	// Head never exceeds floor(maxChars / 3).
	const exactHead = piFmt.truncateMiddle("abc\ndef\nghi\njkl\nmno", 12); // headBudget = 4, "abc\n" is 4 chars
	assert.equal(exactHead.truncated, true);
	assert.ok(exactHead.text.startsWith("abc\n[..."));

	// Single long trailing line ending with \n does not collapse tail to empty.
	const longTrailing = "h\n" + "x".repeat(200) + "TAIL_END\n";
	const res = piFmt.truncateMiddle(longTrailing, 60);
	assert.equal(res.truncated, true);
	assert.match(res.text, /TAIL_END/);

	// formatTimeoutSeconds cleans floating-point noise.
	assert.equal(piFmt.formatTimeoutSeconds(300), "300s");
	assert.equal(piFmt.formatTimeoutSeconds(0.1 + 0.2), "0.3s");
});

test("stripAnsi strips SGR/CSI/OSC escapes while preserving CRLF, tabs, and CR-collapse semantics", () => {
	assert.equal(piFmt.stripAnsi("\x1b[31mred\x1b[0m\t\x1b[38;2;1;2;3mrgb\x1b[0m\r\n"), "red\trgb\r\n");
	assert.equal(piFmt.stripAnsi("\x1b]8;;https://example.com\x07link\x1b]8;;\x07"), "link");
	// Stripping ANSI before collapsing bare CR prevents trailing reset escapes from blanking out the line.
	const progress = "Downloading 10%\r\x1b[2KDownloading 100%\r\x1b[0m";
	assert.equal(piFmt.collapseCarriageReturns(piFmt.stripAnsi(progress)), "Downloading 100%");
});

test("capLongLines caps ultra-long lines, preserves normal JSON/CRLF/surrogates, and aligns caret windows", () => {
	// Reasonable JSON lines under DEFAULT_MAX_LINE_CHARS are untouched.
	const normalJson = JSON.stringify({ items: Array.from({ length: 40 }, (_, i) => ({ id: i, name: `item-${i}` })) });
	assert.ok(normalJson.length > 500 && normalJson.length < piFmt.DEFAULT_MAX_LINE_CHARS);
	const unchanged = piFmt.capLongLines(normalJson);
	assert.equal(unchanged.truncated, false);
	assert.equal(unchanged.cappedLines, 0);
	assert.equal(unchanged.text, normalJson);

	// Ordinary ultra-long line keeps 1/3 head + 2/3 tail within limit and preserves CRLF line count.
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

	// Surrogate pairs are never split.
	const emojiLine = "😀".repeat(300);
	const cappedEmoji = piFmt.capLongLines(emojiLine, 100);
	assert.equal(cappedEmoji.truncated, true);
	assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(cappedEmoji.text));

	// Caret pointing into the middle of a minified bundle preserves the caret-adjacent region and realigns ^.
	const prefix = "var a=1;".repeat(400); // 3200 chars
	const token = "undefObj.boom()";
	const suffix = "var b=2;".repeat(400); // 3200 chars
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

	// Guttered caret diagnostics (e.g. esbuild / tsx) also realign accurately.
	const gutterLine = `1 | ${prefix}${token}${suffix}`;
	const gutterCaret = `  | ${" ".repeat(prefix.length)}^^^`;
	const cappedGutter = piFmt.capLongLines(`${gutterLine}\n${gutterCaret}`, 240);
	const gLines = cappedGutter.text.split("\n");
	assert.equal(gLines[1].indexOf("^^^"), gLines[0].indexOf(token));

	// Caret already inside the head window keeps head+tail and leaves caret untouched.
	const headCaretInput = `const bad = 1;${"x".repeat(500)}\n      ^^^\nSyntaxError`;
	const headCaretRes = piFmt.capLongLines(headCaretInput, 160);
	const hLines = headCaretRes.text.split("\n");
	assert.equal(hLines[1], "      ^^^");
	assert.equal(hLines[0].slice(6, 9), "bad");

	// Pathological lines of carets or non-caret markers are not misclassified as caret lines.
	const allCarets = `${"a".repeat(300)}\n${"^".repeat(300)}`;
	const cappedAllCarets = piFmt.capLongLines(allCarets, 120);
	assert.equal(cappedAllCarets.cappedLines, 2);
	assert.ok(cappedAllCarets.text.split("\n")[1].length <= 120);

	// maxLineChars=0 disables capping.
	assert.deepEqual(piFmt.capLongLines("x".repeat(10_000), 0), {
		text: "x".repeat(10_000),
		truncated: false,
		cappedLines: 0,
	});
});

test("formatOutputAndErrorView strips ANSI, caps long lines with raw spill, and avoids double spill notices", () => {
	// ANSI-only inflation that fits after stripping does not spill or mark truncated.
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

	// Long-line-only truncation under maxViewChars spills raw ANSI/uncapped text and adds one summary notice.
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

	// When budget truncation also runs, spill path appears in truncateMiddle notice without a duplicate long-line footer.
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
	// Pre-capped subprocess line (e.g. 4,000-10,000 chars) still spills raw stream and sets truncated=true.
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

	// Pre-truncated subprocess stream (>10,000 chars) spills raw stream and appends error truncated notice.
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

	// When output triggers budget truncation, spill file still gets the un-capped spillError.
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
