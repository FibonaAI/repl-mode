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
