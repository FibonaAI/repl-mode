import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	DEFAULT_CELL_TIMEOUT_SECONDS,
	DEFAULT_MAX_LINE_CHARS,
	DEFAULT_MAX_VIEW_CHARS,
	NodeReplRuntime,
	resolveMaxLineChars,
	resolveMaxViewChars,
} from "../src/node-repl.ts";
import { DEFAULT_MAX_MEMORY_MIB } from "../src/shared/repl-memory.ts";
import { buildCodemodeDescription, buildReplPromptGuidelines } from "../src/prompt.ts";

const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRX0AAAAASUVORK5CYII=";
const TINY_PNG_BYTES = Buffer.from(TINY_PNG_BASE64, "base64");

function createRuntime(t, options = {}) {
	const root = mkdtempSync(join(tmpdir(), "pi-repl-mode-test-"));
	const cwd = join(root, "workspace");
	const outputDir = join(root, "output");
	mkdirSync(cwd, { recursive: true });
	const runtime = new NodeReplRuntime({ cwd, outputDir, ...options });
	t.after(() => {
		runtime.close();
		rmSync(root, { force: true, recursive: true });
	});
	return { root, cwd, outputDir, runtime };
}

async function within(promise, ms, message) {
	let timer;
	try {
		return await Promise.race([
			promise,
			new Promise((_, reject) => {
				timer = setTimeout(() => reject(new Error(message)), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

function resultText(result) {
	return result.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

function isPidAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error?.code !== "ESRCH";
	}
}

test("RSS limit resets a blocked REPL even if output was truncated", async t => {
	const { runtime } = createRuntime(t, { maxMemoryMiB: 128, maxViewChars: 64 });
	await runtime.execute("var beforeReset = 1");
	const pid = runtime.childPid;
	const result = await runtime.execute('console.log("x".repeat(512)); var bytes = Buffer.alloc(160 * 1024 ** 2, 7); for (;;) {}', { timeoutMs: 12000 });
	assert.match(result.details.replResetReason, /memory limit exceeded.*limit 128 MiB/);
	assert.match(resultText(result), /fresh Node.js REPL/);
	assert.equal(result.details.timedOut, false);
	assert.equal(resultText(await runtime.execute("console.log(typeof beforeReset)")), "undefined");
	assert.notEqual(runtime.childPid, pid);
});

test("idle memory allocation triggers a reset without a running cell", async t => {
	const exited = Promise.withResolvers();
	const { runtime } = createRuntime(t, { maxMemoryMiB: 128, onUnexpectedExit: exited.resolve });
	await runtime.execute('var retained; setTimeout(() => retained = Buffer.alloc(160 * 1024 ** 2, 9), 120)');
	const reason = await within(exited.promise, 12000, "idle memory monitor did not fire");
	assert.match(reason, /memory limit exceeded/);
	assert.equal(resultText(await runtime.execute("console.log(typeof retained)")), "undefined");
});

test("soft memory warning reports elevated RSS once without mutating output or resetting", async (t) => {
	const { runtime: probe } = createRuntime(t, { maxMemoryMiB: 1 << 20 });
	const probeRes = await probe.execute("console.log(process.memoryUsage.rss())");
	const idleMiB = Math.ceil(Number(resultText(probeRes)) / 1024 ** 2);
	probe.close();

	const limit = idleMiB + 200;
	const targetMiB = Math.floor(limit * 0.9);
	const allocMiB = Math.max(1, targetMiB - idleMiB);

	const { runtime } = createRuntime(t, { maxMemoryMiB: limit, maxViewChars: 120 });
	const baseline = await runtime.execute('var kept = "alive"; console.log("ok")');
	assert.equal(baseline.isError, undefined);
	assert.equal(baseline.details.memoryWarning, undefined);
	assert.equal(resultText(baseline), "ok");
	const pid = runtime.childPid;

	// Crossing >=80% reports details.memoryWarning without marking an error, mutating output, or resetting state.
	const high = await runtime.execute(`var slab = Buffer.alloc(${allocMiB} * 1024 ** 2, 1); console.log("warm", slab[0])`);
	assert.equal(high.isError, undefined);
	assert.equal(high.details.replReset, undefined);
	assert.equal(runtime.childPid, pid);
	assert.equal(resultText(high), "warm 1");
	assert.ok(high.details.memoryWarning, "expected details.memoryWarning");
	assert.equal(high.details.memoryWarning.limitMiB, limit);
	assert.ok(
		high.details.memoryWarning.rssMiB >= Math.ceil(limit * 0.8) && high.details.memoryWarning.rssMiB <= limit,
		`unexpected MiB: ${high.details.memoryWarning.rssMiB}`,
	);

	// Silent cells keep "(no output)" without repeating the warning.
	const silent = await runtime.execute("var marker = kept + 1");
	assert.equal(silent.isError, undefined);
	assert.equal(silent.details.replReset, undefined);
	assert.equal(resultText(silent), "(no output)");
	assert.equal(silent.details.memoryWarning, undefined);

	// Truncated output and the spill file stay free of reminders.
	const trunc = await runtime.execute('console.log("x".repeat(400))');
	assert.equal(trunc.isError, undefined);
	assert.equal(trunc.details.truncated, true);
	assert.equal(trunc.details.replReset, undefined);
	assert.match(resultText(trunc), /\[Output truncated:/);
	assert.equal(trunc.details.memoryWarning, undefined);
	assert.equal(readFileSync(trunc.details.fullOutputPath, "utf8"), "x".repeat(400));

	// Non-reset errors keep the child and its warning state alive.
	const errRes = await runtime.execute('throw new Error("soft-boom")');
	assert.equal(errRes.isError, true);
	assert.equal(errRes.details.replReset, undefined);
	assert.match(resultText(errRes), /soft-boom/);
	assert.equal(errRes.details.memoryWarning, undefined);
	assert.equal(runtime.childPid, pid);

	// Configurable memoryWarningRatio: 0/null disables, higher ratio suppresses, invalid throws.
	const disabledNull = await runtime.execute('console.log("quiet-null")', { memoryWarningRatio: null });
	assert.equal(disabledNull.isError, undefined);
	assert.equal(disabledNull.details.memoryWarning, undefined);
	assert.equal(resultText(disabledNull), "quiet-null");

	const disabledZero = await runtime.execute('console.log("quiet-zero")', { memoryWarningRatio: 0 });
	assert.equal(disabledZero.isError, undefined);
	assert.equal(disabledZero.details.memoryWarning, undefined);
	assert.equal(resultText(disabledZero), "quiet-zero");

	const raised = await runtime.execute('console.log("quiet-high")', { memoryWarningRatio: 1 });
	assert.equal(raised.isError, undefined);
	assert.equal(raised.details.memoryWarning, undefined);
	assert.equal(resultText(raised), "quiet-high");

	const lowered = await runtime.execute('console.log("warn-low")', { memoryWarningRatio: 0.01 });
	assert.equal(lowered.isError, undefined);
	assert.equal(lowered.details.memoryWarning?.limitMiB, limit);
	assert.equal(resultText(lowered), "warn-low");

	assert.throws(() => createRuntime(t, { memoryWarningRatio: 1.5 }), TypeError);
	assert.throws(() => runtime.execute("console.log(1)", { memoryWarningRatio: -0.1 }), TypeError);

	// Exceeding the hard limit resets without setting details.memoryWarning.
	const over = await runtime.execute(`var overflow = Buffer.alloc(${limit} * 1024 ** 2, 2); console.log(overflow[0])`);
	assert.equal(over.isError, true);
	assert.equal(over.details.replReset, true);
	assert.equal(over.details.memoryWarning, undefined);
	assert.match(resultText(over), /\[REPL state reset: REPL memory limit exceeded/);

	const fresh = await runtime.execute('console.log("fresh")', { memoryWarningRatio: 0.01 });
	assert.equal(fresh.details.memoryWarning?.limitMiB, limit, "new child starts with fresh warning state");
});

test("Persistent Node REPL uses standard Node.js semantics, explicit output only, and no QuickJS DSL globals", async (t) => {
	const { runtime } = createRuntime(t);

	const init = await runtime.execute(
		"const base = 40; let count = 1; function answer(n) { return base + n; }",
	);
	assert.equal(init.isError, undefined);
	assert.equal(resultText(init), "(no output)");

	// Bare expressions and assignments do NOT implicitly emit output
	const silentExpr = await runtime.execute('count++; var big = "x".repeat(5000); big = "y".repeat(5000); answer(count)');
	assert.equal(silentExpr.isError, undefined);
	assert.equal(resultText(silentExpr), "(no output)");
	assert.equal("value" in silentExpr.details, false);

	const reuse = await runtime.execute("console.log(answer(count))");
	assert.equal(reuse.isError, undefined);
	assert.equal(resultText(reuse), "42");

	const imp = await runtime.execute("const pathMod = await import('node:path'); console.log(pathMod.basename('/tmp/demo'))");
	assert.equal(resultText(imp), "demo");

	const logged = await runtime.execute('console.log("first"); console.warn("dbg", 99); ({ ok: true })');
	assert.equal(logged.isError, undefined);
	const out = resultText(logged);
	assert.equal(out, "first\ndbg 99");
	assert.doesNotMatch(out, /<console_output>|==> text|\{ ok: true \}/);

	// models is a host bridge like tools, not a QuickJS script control or storage primitive.
	const globalsCheck = await runtime.execute(
		"console.log(JSON.stringify({ text: typeof text, exit: typeof exit, store: typeof store, load: typeof load, models: typeof models }))",
	);
	assert.equal(
		resultText(globalsCheck),
		'{"text":"undefined","exit":"undefined","store":"undefined","load":"undefined","models":"object"}',
	);
	const noSession = await runtime.execute('await models.getAvailableOfType("image")');
	assert.equal(noSession.isError, true);
	assert.match(resultText(noSession), /requires an active Pi session context/);
});

test("Node REPL runs in isolated child processes with separate PIDs, chdir, stdout capture, and writable crypto", async (t) => {
	const first = createRuntime(t);
	const second = createRuntime(t);
	const hostCwdBefore = process.cwd();

	assert.equal(resultText(await first.runtime.execute("const sharedName = 'first'; console.log(sharedName)")), "first");
	assert.equal(resultText(await second.runtime.execute("console.log(typeof sharedName)")), "undefined");
	assert.notEqual(first.runtime.childPid, process.pid);
	assert.notEqual(second.runtime.childPid, process.pid);
	assert.notEqual(first.runtime.childPid, second.runtime.childPid);

	const cryptoRebind = await first.runtime.execute(
		"var crypto = require('node:crypto'); console.log(crypto.createHash('sha256').update('abc').digest('hex').slice(0, 8))",
	);
	assert.equal(cryptoRebind.isError, undefined);
	assert.equal(resultText(cryptoRebind), "ba7816bf");

	// process.stdout.write & external module console.log are captured inside the cell without leaking to host stdout
	writeFileSync(join(first.cwd, "noisy.mjs"), 'export function speak() { console.log("from-module"); }\n');
	const captured = await first.runtime.execute(
		'process.stdout.write("hello "); process.stdout.write("world\\n"); const mod = await import("./noisy.mjs"); mod.speak();',
	);
	assert.equal(captured.isError, undefined);
	assert.equal(resultText(captured), "hello world\nfrom-module");

	// process.chdir() works inside the isolated child and rebases relative imports & image(), without touching host cwd
	const subDir = join(first.cwd, "sub");
	mkdirSync(subDir, { recursive: true });
	writeFileSync(join(subDir, "local.mjs"), 'export const tag = "in-sub";\n');
	writeFileSync(join(subDir, "dot.png"), TINY_PNG_BYTES);
	const chdirRes = await first.runtime.execute(
		'process.chdir("./sub"); const m = await import("./local.mjs"); image("./dot.png"); console.log(JSON.stringify({ cwd: process.cwd(), tag: m.tag }))',
	);
	assert.equal(chdirRes.isError, undefined);
	assert.equal(chdirRes.details.imageCount, 1);
	const parsed = JSON.parse(resultText(chdirRes).split("\n").find((line) => line.startsWith("{")));
	assert.equal(realpathSync(parsed.cwd), realpathSync(subDir));
	assert.equal(parsed.tag, "in-sub");
	assert.equal(process.cwd(), hostCwdBefore);
});

test("Node REPL unwraps Recoverable syntax errors with diagnostics and stays usable", async (t) => {
	const { runtime } = createRuntime(t);

	const bad = await runtime.execute("await 1; console.log((1 + 2)");
	assert.equal(bad.isError, true);
	assert.match(bad.details.error, /SyntaxError: missing \) after argument list/);

	const ok = await runtime.execute("console.log(1 + 2)");
	assert.equal(ok.isError, undefined);
	assert.equal(resultText(ok), "3");
});

test("Node REPL reports runtime errors promptly and preserves state", async (t) => {
	const { runtime } = createRuntime(t);

	const init = await runtime.execute("const retainedValue = 41;");
	assert.equal(init.isError, undefined);
	const pidBefore = runtime.childPid;

	const cases = [
		{ code: 'throw new Error("sync-boom")', expected: /Error: sync-boom/ },
		{ code: "missingIdentifier", expected: /ReferenceError: missingIdentifier is not defined/ },
		{ code: 'await Promise.reject(new Error("async-boom"))', expected: /Error: async-boom/ },
		{ code: "const retainedValue = 42;", expected: /SyntaxError: Identifier 'retainedValue' has already been declared/ },
		{
			code: 'await new Promise((r) => { setTimeout(() => { throw new Error("timer-boom"); }, 20); setTimeout(r, 300); })',
			expected: /Error: timer-boom/,
		},
	];
	for (const { code, expected } of cases) {
		const result = await within(runtime.execute(code), 2000, `Cell did not settle: ${code}`);
		assert.equal(result.isError, true, `Expected error for: ${code}`);
		assert.equal(result.details.timedOut, false, `Cell timed out: ${code}`);
		assert.equal(result.details.replReset, undefined, `REPL reset for: ${code}`);
		assert.match(result.details.error, expected);
		assert.match(resultText(result), expected);
		assert.equal(runtime.childPid, pidBefore, `REPL restarted for: ${code}`);
	}

	const after = await runtime.execute("console.log(retainedValue)");
	assert.equal(after.isError, undefined);
	assert.equal(resultText(after), "41");

	// A late unrenderable error from a finished cell must not crash the child or disrupt the next cell.
	const scheduleLate = await runtime.execute(`
		setTimeout(() => {
			throw {
				[Symbol.for("nodejs.util.inspect.custom")]() { throw new Error("late-inspect-boom"); },
				get stack() { throw new Error("late-stack-boom"); },
			};
		}, 25);
		console.log("scheduled");
	`);
	assert.equal(scheduleLate.isError, undefined);
	assert.equal(resultText(scheduleLate), "scheduled");

	const duringLate = await runtime.execute("await new Promise((r) => setTimeout(r, 100)); console.log(retainedValue)");
	assert.equal(duringLate.isError, undefined);
	assert.equal(resultText(duringLate), "41");
	assert.equal(runtime.childPid, pidBefore);
});

test("Node REPL deduplicates subprocess output and distinguishes text from binary data", async (t) => {
	const { runtime } = createRuntime(t);
	for (const options of ['{ encoding: "utf8" }', "{}"]) {
		const result = await runtime.execute(
			'require("node:child_process").execSync("echo first; echo second; echo problem >&2; exit 7", ' + options + ')',
		);
		assert.equal(result.isError, true);
		const text = resultText(result);
		assert.match(text, /status:\s*7/);
		assert.doesNotMatch(text, /output:\s*\[/);
		assert.equal(text.split("first\nsecond").length, 2);
		assert.match(text, /stderr:\nproblem/);

		const colored = await runtime.execute(
			String.raw`require("node:child_process").execSync("printf '\\033[31mfailed check\\033[0m'; exit 1", ${options})`,
		);
		assert.equal(colored.isError, true);
		assert.match(resultText(colored), /stdout:\nfailed check/);
		assert.doesNotMatch(resultText(colored), /\x1b/);
	}

	const asyncFail = await runtime.execute(
		'await require("node:util").promisify(require("node:child_process").exec)("echo alpha; echo beta; exit 4")',
	);
	assert.equal(asyncFail.isError, true);
	assert.match(resultText(asyncFail), /stdout:\nalpha\nbeta/);
	assert.match(resultText(asyncFail), /code:\s*4/);

	const large = await runtime.execute(
		'require("node:child_process").execSync("printf \'FIRST_ERR\\n%12000s\\nLAST_ERR\' x; exit 2", { encoding: "utf8" })',
	);
	assert.match(resultText(large), /FIRST_ERR/);
	assert.match(resultText(large), /LAST_ERR/);
	assert.match(resultText(large), /characters omitted/);
	assert.ok(resultText(large).length < 12000);

	const progressFail = await runtime.execute(
		'require("node:child_process").execSync("printf \'step 1\\rstep 2\\rfinal step\\nerror detail\'; exit 3", { encoding: "utf8" })',
	);
	assert.equal(progressFail.isError, true);
	assert.match(resultText(progressFail), /stdout:\nfinal step\nerror detail/);
	assert.doesNotMatch(resultText(progressFail), /step 1|step 2/);

	const binary = await runtime.execute(String.raw`require("node:child_process").execSync("printf '\\001\\002'; exit 1")`);
	assert.match(resultText(binary), /stdout:.*2 bytes/);
	assert.doesNotMatch(resultText(binary), /\uFFFD/);

	const inherited = await runtime.execute(`
		class ProcessFailure extends Error {
			[require("node:util").inspect.custom]() { return "custom process diagnostic"; }
		}
		throw Object.assign(new ProcessFailure("failed"), { cmd: "test", killed: false, stdout: "", stderr: "" });
	`);
	assert.equal(inherited.isError, true);
	assert.match(resultText(inherited), /custom process diagnostic/);

	const distinct = await runtime.execute(
		'throw Object.assign(new Error("custom"), { status: 1, pid: 42, signal: null, output: [null, "extra", ""], stdout: "different", stderr: "" })',
	);
	assert.match(resultText(distinct), /extra/);
	assert.match(resultText(distinct), /different/);
});

test("Node REPL formats uncaught errors with inspect so subprocess stdout, metadata, causes, and objects are preserved", async (t) => {
	const { runtime } = createRuntime(t);
	const init = await runtime.execute("var marker = 7;");
	assert.equal(init.isError, undefined);
	const pidBefore = runtime.childPid;

	const execFail = await runtime.execute(
		'require("node:child_process").execFileSync(process.execPath, ["-e", "console.log(\'EXEC_STDOUT_OK\'); process.exit(3)"], { encoding: "utf8" })',
	);
	assert.equal(execFail.isError, true);
	assert.match(resultText(execFail), /Command failed/);
	assert.match(resultText(execFail), /status:\s*3/);
	assert.match(resultText(execFail), /EXEC_STDOUT_OK/);

	const execShellFail = await runtime.execute(
		'require("node:child_process").execSync("echo SHELL_STDOUT_OK; exit 2", { encoding: "utf8" })',
	);
	assert.equal(execShellFail.isError, true);
	assert.match(resultText(execShellFail), /Command failed/);
	assert.match(resultText(execShellFail), /status:\s*2/);
	assert.match(resultText(execShellFail), /SHELL_STDOUT_OK/);

	const execTimeout = await runtime.execute(
		'require("node:child_process").execFileSync(process.execPath, ["-e", "console.log(\'PARTIAL_BEFORE_TIMEOUT\'); setTimeout(() => {}, 5000)"], { encoding: "utf8", timeout: 100 })',
	);
	assert.equal(execTimeout.isError, true);
	assert.match(resultText(execTimeout), /ETIMEDOUT/);
	assert.match(resultText(execTimeout), /PARTIAL_BEFORE_TIMEOUT/);

	const withCause = await runtime.execute(
		'throw Object.assign(new Error("outer-boom", { cause: new TypeError("inner-cause") }), { code: "E_CUSTOM" })',
	);
	assert.equal(withCause.isError, true);
	assert.match(resultText(withCause), /Error: outer-boom/);
	assert.match(resultText(withCause), /inner-cause/);
	assert.match(resultText(withCause), /code:\s*'E_CUSTOM'/);

	const plainObj = await runtime.execute('throw { code: 404, detail: "not-found" }');
	assert.equal(plainObj.isError, true);
	assert.match(resultText(plainObj), /code:\s*404/);
	assert.match(resultText(plainObj), /not-found/);

	const plainStr = await runtime.execute('throw "raw-string-error"');
	assert.equal(plainStr.isError, true);
	assert.equal(resultText(plainStr), "raw-string-error");

	const badCustomInspect = await runtime.execute(`
		throw Object.assign(new Error("bad-inspect"), {
			code: "E_FALLBACK",
			[Symbol.for("nodejs.util.inspect.custom")]() { throw new Error("inspect-hook-boom"); },
		});
	`);
	assert.equal(badCustomInspect.isError, true);
	assert.match(resultText(badCustomInspect), /Error: bad-inspect/);
	assert.match(resultText(badCustomInspect), /E_FALLBACK/);

	const stillAlive = await runtime.execute("console.log(marker)");
	assert.equal(stillAlive.isError, undefined);
	assert.equal(resultText(stillAlive), "7");
	assert.equal(runtime.childPid, pidBefore);
});

test("Node REPL disables $REPL_ENV by default and resolves envDir packages before cwd when envDir is provided", async (t) => {
	const { root, cwd, outputDir } = createRuntime(t);
	const envDir = join(root, "repl-env");
	mkdirSync(join(envDir, "node_modules", "shadow-cjs"), { recursive: true });
	mkdirSync(join(envDir, "node_modules", "shadow-esm"), { recursive: true });
	mkdirSync(join(cwd, "node_modules", "shadow-cjs"), { recursive: true });
	mkdirSync(join(cwd, "node_modules", "shadow-esm"), { recursive: true });
	mkdirSync(join(cwd, "node_modules", "task-only-esm"), { recursive: true });

	writeFileSync(join(envDir, "node_modules", "shadow-cjs", "index.js"), 'module.exports = "repl-cjs";\n');
	writeFileSync(join(cwd, "node_modules", "shadow-cjs", "index.js"), 'module.exports = "task-cjs";\n');
	writeFileSync(
		join(envDir, "node_modules", "shadow-esm", "package.json"),
		'{"name":"shadow-esm","type":"module","exports":"./index.js"}\n',
	);
	writeFileSync(join(envDir, "node_modules", "shadow-esm", "index.js"), 'export const source = "repl-esm";\n');
	writeFileSync(
		join(cwd, "node_modules", "shadow-esm", "package.json"),
		'{"name":"shadow-esm","type":"module","exports":"./index.js"}\n',
	);
	writeFileSync(join(cwd, "node_modules", "shadow-esm", "index.js"), 'export const source = "task-esm";\n');
	writeFileSync(
		join(cwd, "node_modules", "task-only-esm", "package.json"),
		'{"name":"task-only-esm","type":"module","exports":"./index.js"}\n',
	);
	writeFileSync(join(cwd, "node_modules", "task-only-esm", "index.js"), 'export const source = "task-only";\n');
	writeFileSync(join(cwd, "local.mjs"), 'export const value = "local-cwd";\n');

	// Default runtime (no envDir): REPL_ENV is disabled and imports resolve strictly from cwd
	const defaultRuntime = new NodeReplRuntime({ cwd, outputDir });
	t.after(() => defaultRuntime.close());
	assert.equal(defaultRuntime.envDir, undefined);
	assert.equal(
		resultText(
			await defaultRuntime.execute(
				'console.log(JSON.stringify({ replEnv: process.env.REPL_ENV ?? null, cjs: require("shadow-cjs"), esm: (await import("shadow-esm")).source, local: (await import("./local.mjs")).value }))',
			),
		),
		'{"replEnv":null,"cjs":"task-cjs","esm":"task-esm","local":"local-cwd"}',
	);

	// Opt-in runtime with explicit envDir: resolves envDir before cwd while keeping relative imports in cwd
	const runtime = new NodeReplRuntime({ cwd, outputDir, envDir });
	t.after(() => runtime.close());

	assert.equal(resultText(await runtime.execute('console.log(require("shadow-cjs"))')), "repl-cjs");
	assert.equal(resultText(await runtime.execute('console.log((await import("shadow-esm")).source)')), "repl-esm");
	assert.equal(resultText(await runtime.execute('console.log((await import("task-only-esm")).source)')), "task-only");
	assert.equal(resultText(await runtime.execute('console.log((await import("./local.mjs")).value)')), "local-cwd");
	assert.equal(resultText(await runtime.execute('console.log(process.env.REPL_ENV)')), envDir);

	runtime.close();
	assert.equal(existsSync(envDir), true);
});

test("Node REPL truncates output past maxViewChars and spills full output to outputDir", async (t) => {
	const { runtime, outputDir } = createRuntime(t);
	const small = await runtime.execute('console.log("small")');
	assert.equal(resultText(small), "small");
	assert.equal(small.details.fullOutputPath, undefined);
	assert.equal(existsSync(outputDir), false);

	const big = await runtime.execute('console.log("HEAD" + "x".repeat(5000) + "TAIL")', { maxViewChars: 500 });
	assert.equal(big.details.truncated, true);
	const savedPath = big.details.fullOutputPath;
	assert.equal(typeof savedPath, "string");
	assert.equal(dirname(savedPath), outputDir);
	assert.equal(readFileSync(savedPath, "utf8"), "HEAD" + "x".repeat(5000) + "TAIL");
	assert.match(resultText(big), /HEAD/);
	assert.match(resultText(big), /TAIL/);
	assert.match(resultText(big), /Output truncated: 4508 characters omitted\. Full output saved to:/);

	const multiline = await runtime.execute(
		'console.log(Array.from({ length: 120 }, (_, i) => "line-" + String(i + 1).padStart(3, "0") + "-" + "a".repeat(20)).join("\\n"))',
		{ maxViewChars: 600 },
	);
	assert.equal(multiline.details.truncated, true);
	const multiText = resultText(multiline);
	assert.match(multiText, /line-001-/);
	assert.match(multiText, /line-120-/);
	assert.match(multiText, /Output truncated: \d+ characters omitted \(lines \d+-\d+ of 120\)\. Full output saved to:/);
	assert.equal(readFileSync(multiline.details.fullOutputPath, "utf8").split("\n").length, 120);
});

test("Node REPL rejects concurrent cell execution while busy instead of queuing", async (t) => {
	const { runtime } = createRuntime(t);

	const firstPromise = runtime.execute('await new Promise((r) => setTimeout(r, 150)); console.log("first-done")');
	// Wait briefly until first cell is in flight
	assert.equal(runtime.isRunning, true);

	const secondResult = await runtime.execute('console.log("should-be-rejected")');
	assert.equal(secondResult.isError, true);
	assert.equal(secondResult.details.busy, true);
	assert.match(resultText(secondResult), /already executing/i);

	const firstResult = await firstPromise;
	assert.equal(firstResult.isError, undefined);
	assert.equal(resultText(firstResult), "first-done");
	assert.equal(runtime.isRunning, false);

	// Subsequent call succeeds after first finishes
	const thirdResult = await runtime.execute('console.log("third-ok")');
	assert.equal(thirdResult.isError, undefined);
	assert.equal(resultText(thirdResult), "third-ok");
});

test("Node REPL supports non-destructive abort/timeout, uninterruptible fallback reset, crash recovery, and close cleanup", async (t) => {
	const { runtime } = createRuntime(t);

	// Warm up state
	await runtime.execute("var keepMe = 123;");
	const pidBefore = runtime.childPid;
	assert.ok(pidBefore);

	// 1. Abort an async hang -> interrupts ONLY the cell; REPL process & state survive
	const ac = new AbortController();
	const abortedPromise = runtime.execute('console.log("before"); await new Promise(() => {})', { signal: ac.signal });
	await new Promise((r) => setTimeout(r, 40));
	ac.abort();
	const aborted = await within(abortedPromise, 2000, "Abort did not settle");
	assert.equal(aborted.isError, true);
	assert.equal(aborted.details.aborted, true);
	assert.equal(aborted.details.replReset, undefined);
	assert.match(resultText(aborted), /before/);
	assert.match(resultText(aborted), /state was preserved/i);

	const afterAbort = await runtime.execute("console.log(keepMe)");
	assert.equal(afterAbort.isError, undefined);
	assert.equal(resultText(afterAbort), "123");
	assert.equal(runtime.childPid, pidBefore);

	// 2. Synchronous infinite loop is interrupted via SIGINT without killing the child process (Unix)
	const spinTimedOut = await within(
		runtime.execute("var beforeSpin = 456; while (true) {}", { timeoutMs: 120 }),
		3000,
		"Sync infinite loop was not preempted",
	);
	assert.equal(spinTimedOut.isError, true);
	assert.equal(spinTimedOut.details.timedOut, true);
	assert.match(spinTimedOut.details.error, /timed out/);
	if (process.platform !== "win32") {
		assert.equal(spinTimedOut.details.replReset, undefined);
		assert.equal(runtime.childPid, pidBefore);
		const afterSpin = await runtime.execute("console.log(keepMe + ',' + beforeSpin)");
		assert.equal(afterSpin.isError, undefined);
		assert.equal(resultText(afterSpin), "123,456");
	}

	// 3. Uninterruptible native blocking (spawnSync without timeout) falls back to killing child and reports reset
	if (process.platform !== "win32") {
		const blockedRes = await within(
			runtime.execute(
				`const { spawnSync } = await import("node:child_process");
spawnSync(process.execPath, ["-e", "setTimeout(() => {}, 10000)"]);`,
				{ timeoutMs: 120 },
			),
			4000,
			"Uninterruptible native block was not killed",
		);
		assert.equal(blockedRes.isError, true);
		assert.equal(blockedRes.details.timedOut, true);
		assert.equal(blockedRes.details.replReset, true);
		assert.match(blockedRes.details.error, /timed out after/);
		assert.doesNotMatch(blockedRes.details.error, /exited with signal SIGINT/);
		assert.match(blockedRes.details.replResetReason, /timed out after/);
		assert.match(resultText(blockedRes), /REPL state reset/);

		const afterKill = await runtime.execute("console.log(typeof keepMe)");
		assert.equal(afterKill.isError, undefined);
		assert.equal(resultText(afterKill), "undefined");
		assert.notEqual(runtime.childPid, pidBefore);
	}

	// 4. process.exit(7) crashes only the REPL child, never the host process, and reports reset
	await runtime.execute("const beforeCrash = 'alive';");
	const crashed = await within(runtime.execute("process.exit(7)"), 2000, "process.exit did not settle");
	assert.equal(crashed.isError, true);
	assert.equal(crashed.details.replReset, true);
	assert.match(resultText(crashed), /exited with code 7/);
	assert.match(resultText(crashed), /REPL state reset/);

	const afterCrash = await runtime.execute("console.log(typeof beforeCrash)");
	assert.equal(afterCrash.isError, undefined);
	assert.equal(resultText(afterCrash), "undefined");

	// 5. Survives unrenderable values in console.log and custom error stack getters
	for (const code of [
		'(() => { const o = { [Symbol.for("nodejs.util.inspect.custom")]() { throw Error("inspect boom"); } }; o.self = o; console.log(o); })()',
		'throw {get stack() { throw Error("stack boom"); }}',
	]) {
		const res = await within(runtime.execute(code), 2000, "Settlement stranded");
		assert.equal(res.isError, true);
		assert.equal(runtime.isRunning, false);
	}

	assert.equal(resultText(await runtime.execute("console.log(40 + 2)")), "42");

	// 6. Grandchild process spawned inside the REPL is terminated with the process group on runtime.close() (Unix)
	if (process.platform !== "win32") {
		const spawnedRes = await runtime.execute(
			`const { spawn } = await import("node:child_process");
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
console.log("GRANDCHILD_PID=" + child.pid);`,
		);
		const match = resultText(spawnedRes).match(/GRANDCHILD_PID=(\d+)/);
		assert.ok(match, `Expected grandchild pid in output: ${resultText(spawnedRes)}`);
		const grandchildPid = Number(match[1]);
		runtime.close();
		await new Promise((r) => setTimeout(r, 250));
		assert.equal(isPidAlive(grandchildPid), false, `Grandchild PID ${grandchildPid} should be terminated on close()`);
	}
});

test("Node REPL image() accepts local file, Buffer, cross-realm Uint8Array, data URI, and image block", async (t) => {
	const { runtime, cwd, outputDir } = createRuntime(t);
	const imgPath = join(cwd, "dot.png");
	writeFileSync(imgPath, TINY_PNG_BYTES);

	const fromFile = await runtime.execute('image("./dot.png")');
	assert.equal(fromFile.isError, undefined);
	assert.equal(fromFile.details.imageCount, 1);
	assert.equal(fromFile.details.savedImages, undefined);
	assert.equal(fromFile.content.some((b) => b.type === "image" && b.mimeType === "image/png"), true);
	assert.equal(fromFile.content.some((b) => b.type === "text" && b.text.includes(imgPath)), true);

	const fromMem = await runtime.execute(
		`const fs = await import("node:fs");
const buf = fs.readFileSync(${JSON.stringify(imgPath)});
image(buf);
image(new Uint8Array(buf));
image("data:image/png;base64,${TINY_PNG_BASE64}");
image({ image_url: "data:image/png;base64,${TINY_PNG_BASE64}" });
image({ type: "image", data: "${TINY_PNG_BASE64}", mimeType: "image/png" });`,
	);
	assert.equal(fromMem.isError, undefined);
	assert.equal(fromMem.details.imageCount, 5);
	assert.equal(fromMem.details.savedImages?.length, 1);
	assert.equal(dirname(fromMem.details.savedImages[0]), outputDir);
	assert.equal(existsSync(fromMem.details.savedImages[0]), true);

	const remoteErr = await runtime.execute('image("https://example.com/a.png")');
	assert.equal(remoteErr.isError, true);
	assert.match(remoteErr.details.error, /remote HTTP\(S\) URLs/i);

	const remoteObjErr = await runtime.execute('image({ image_url: "https://example.com/a.png" })');
	assert.equal(remoteObjErr.isError, true);
	assert.match(remoteObjErr.details.error, /remote HTTP\(S\) URLs/i);
});

test("image() keeps saved originals when preview fails", async (t) => {
	const { runtime } = createRuntime(t);
	const code = `image("data:image/png;base64,${TINY_PNG_BASE64}")`;
	for (const processImage of [
		async () => ({ ok: false, message: "[Image omitted: could not be resized below the inline image size limit.]" }),
		async () => { throw new Error("decode failed"); },
	]) {
		const result = await runtime.execute(code, { imageOptions: { processImage } });
		assert.equal(result.details.savedImages?.length, 1);
		assert.deepEqual(readFileSync(result.details.savedImages[0]), TINY_PNG_BYTES);
		assert.ok(resultText(result).includes(result.details.savedImages[0]));
		assert.match(resultText(result), /Image omitted:/);
		assert.equal(result.content.some(b => b.type === "image"), false);
		assert.equal(result.details.imageCount, undefined);
	}
});

test("Node REPL coalesced output preserves line/stream ordering, ignores final expressions, and flushes before timeout", async (t) => {
	const { runtime } = createRuntime(t);

	const mixed = await runtime.execute(
		'process.stdout.write("a"); console.log("b"); process.stdout.write("c"); console.log("d"); "final"',
	);
	assert.equal(mixed.isError, undefined);
	assert.equal(resultText(mixed), "a\nb\nc\nd");

	const singleFmt = await runtime.execute('console.log("%s %% %d");');
	assert.equal(singleFmt.isError, undefined);
	assert.equal(resultText(singleFmt), "%s %% %d");

	const timedOut = await within(
		runtime.execute('console.log("BEFORE_HANG"); await new Promise(() => {});', { timeoutMs: 120 }),
		2000,
		"Pre-timeout flush test hung",
	);
	assert.equal(timedOut.isError, true);
	assert.equal(timedOut.details.timedOut, true);
	assert.match(resultText(timedOut), /BEFORE_HANG/);
});

test("Node REPL IPC handles non-cloneable tool args/results via JSON fallback and resyncs catalog after crash or change", async (t) => {
	const { runtime } = createRuntime(t);

	const makeMockBridge = (catalogId, toolNames) => {
		const calls = [];
		return {
			catalogId,
			allTools: Object.freeze(toolNames.map((name) => Object.freeze({ name, description: `desc:${name}` }))),
			toolIdentifiers: Object.freeze([...toolNames]),
			rawToolNames: Object.freeze([...toolNames]),
			getToolCaller(property) {
				if (!toolNames.includes(property)) return undefined;
				return async (args) => {
					calls.push({ id: `c-${calls.length + 1}`, name: property, args: JSON.stringify(args), status: "ok" });
					// Include a function to force JSON fallback on host -> child IPC
					return { echoed: args, fn: () => "ignored" };
				};
			},
			discover: async () => undefined,
			cancelPending() {},
			getCalls: () => calls,
		};
	};

	const bridge1 = makeMockBridge(1, ["alpha"]);
	const res1 = await runtime.execute(
		'const r1 = await tools.alpha({ ok: 1, dropMe: () => {} }); console.log(JSON.stringify({ r: r1, names: ALL_TOOLS.map(t => t.name) }))',
		{ toolBridge: bridge1 },
	);
	assert.equal(res1.isError, undefined);
	assert.deepEqual(JSON.parse(resultText(res1)), {
		r: { echoed: { ok: 1 } },
		names: ["alpha"],
	});

	// Same catalogId skips resync while staying usable
	const res2 = await runtime.execute('console.log(JSON.stringify(ALL_TOOLS.map(t => t.name)))', { toolBridge: bridge1 });
	assert.equal(res2.isError, undefined);
	assert.deepEqual(JSON.parse(resultText(res2)), ["alpha"]);

	// New catalogId syncs updated tools to the same live child
	const bridge2 = makeMockBridge(2, ["alpha", "beta"]);
	const res3 = await runtime.execute(
		'const r3 = await tools.beta({ n: 2 }); console.log(JSON.stringify({ r: r3, names: ALL_TOOLS.map(t => t.name) }))',
		{ toolBridge: bridge2 },
	);
	assert.equal(res3.isError, undefined);
	assert.deepEqual(JSON.parse(resultText(res3)), {
		r: { echoed: { n: 2 } },
		names: ["alpha", "beta"],
	});

	// Crash child and reuse the SAME catalogId (2) -> fresh child must still receive catalog sync
	const crashed = await runtime.execute("process.exit(9)", { toolBridge: bridge2 });
	assert.equal(crashed.isError, true);
	assert.equal(crashed.details.replReset, true);

	const res4 = await runtime.execute(
		'const r4 = await tools.beta({ n: 3 }); console.log(JSON.stringify({ r: r4, names: ALL_TOOLS.map(t => t.name) }))',
		{ toolBridge: bridge2 },
	);
	assert.equal(res4.isError, undefined);
	assert.deepEqual(JSON.parse(resultText(res4)), {
		r: { echoed: { n: 3 } },
		names: ["alpha", "beta"],
	});
});

test("Node REPL collapses bare CR progress frames, preserves CRLF & raw spill, and shares one budget across output and error", async (t) => {
	const { runtime } = createRuntime(t);

	// Progress bar frames collapse while CRLF line endings stay intact
	const progress = await runtime.execute(
		'process.stdout.write(Array.from({ length: 200 }, (_, i) => "\\rdownloading " + i + "%").join("") + "\\nfinished\\r\\nnext-line\\r\\n")',
		{ maxViewChars: 200 },
	);
	assert.equal(progress.isError, undefined);
	assert.equal(progress.details.truncated, false);
	assert.equal(resultText(progress), "downloading 199%\nfinished\r\nnext-line");

	// Spilled full output preserves raw uncollapsed frames
	const rawSpill = await runtime.execute(
		'process.stdout.write("frame1\\rframe2\\n" + "x".repeat(1000));',
		{ maxViewChars: 200 },
	);
	assert.equal(rawSpill.details.truncated, true);
	assert.match(resultText(rawSpill), /^frame2\n/);
	assert.doesNotMatch(resultText(rawSpill), /frame1/);
	assert.match(readFileSync(rawSpill.details.fullOutputPath, "utf8"), /^frame1\rframe2\n/);

	// Error thrown after huge stdout must NEVER be swallowed by output truncation
	const bigErr = await runtime.execute(
		'console.log("OUT_HEAD\\n" + "x".repeat(4000) + "\\nOUT_TAIL"); throw new Error("FATAL_TAIL_SENTINEL");',
		{ maxViewChars: 2000 },
	);
	assert.equal(bigErr.isError, true);
	assert.equal(bigErr.details.truncated, true);
	const bigErrText = resultText(bigErr);
	assert.match(bigErrText, /OUT_HEAD/);
	assert.match(bigErrText, /OUT_TAIL/);
	assert.match(bigErrText, /Output truncated:/);
	assert.doesNotMatch(bigErrText, /Error truncated:/);
	assert.match(bigErrText, /FATAL_TAIL_SENTINEL/);
	const bigErrSpill = readFileSync(bigErr.details.fullOutputPath, "utf8");
	assert.match(bigErrSpill, /OUT_HEAD/);
	assert.match(bigErrSpill, /FATAL_TAIL_SENTINEL/);

	// When BOTH output and error are huge, they share one maxViewChars budget and one spill file
	const bothHuge = await runtime.execute(
		'console.log("OUT_A" + "x".repeat(2000) + "OUT_Z"); throw "ERR_A" + "z".repeat(2000) + "ERR_Z";',
		{ maxViewChars: 400 },
	);
	assert.equal(bothHuge.isError, true);
	assert.equal(bothHuge.details.truncated, true);
	const bothText = resultText(bothHuge);
	assert.match(bothText, /OUT_A/);
	assert.match(bothText, /OUT_Z/);
	assert.match(bothText, /ERR_A/);
	assert.match(bothText, /ERR_Z/);
	assert.match(bothText, /Output truncated:/);
	assert.match(bothText, /Error truncated:/);
	assert.ok(bothText.length < 1000, `Expected single shared budget, got ${bothText.length} chars`);
	const bothSpill = readFileSync(bothHuge.details.fullOutputPath, "utf8");
	assert.match(bothSpill, /OUT_A.*OUT_Z/);
	assert.match(bothSpill, /ERR_A.*ERR_Z/);

	// Pathological huge thrown string is middle-truncated & spilled while keeping both ends
	const hugeThrow = await runtime.execute(
		'throw "ERR_START:" + "z".repeat(4000) + ":ERR_END";',
		{ maxViewChars: 400 },
	);
	assert.equal(hugeThrow.isError, true);
	assert.equal(hugeThrow.details.truncated, true);
	assert.match(resultText(hugeThrow), /ERR_START:/);
	assert.match(resultText(hugeThrow), /:ERR_END/);
	assert.match(resultText(hugeThrow), /Error truncated:/);

	// Validation and prompt default parity (no repeated defaultTimeout in tool intro)
	assert.equal(resolveMaxViewChars(undefined), DEFAULT_MAX_VIEW_CHARS);
	assert.throws(() => resolveMaxViewChars(0), TypeError);
	assert.throws(() => resolveMaxViewChars(-10), TypeError);
	assert.throws(() => resolveMaxViewChars(12.5), TypeError);
	assert.throws(() => resolveMaxViewChars("1000"), TypeError);

	const defaultDesc = buildCodemodeDescription();
	assert.doesNotMatch(defaultDesc, /default 300s/);
	assert.match(defaultDesc, new RegExp(`Output over ${DEFAULT_MAX_VIEW_CHARS} characters is truncated\.`));
	const defaultRules = buildReplPromptGuidelines().join("\n");
	assert.match(defaultRules, new RegExp(`${DEFAULT_MAX_MEMORY_MIB} MiB`));
});

test("Node REPL fails fast without spawning when child script is missing on disk", async (t) => {
	const unexpectedExits = [];
	const missingPath = join(tmpdir(), "pi-repl-missing-dir-does-not-exist", "node-repl-child.ts");
	const { runtime } = createRuntime(t, {
		childScriptPath: missingPath,
		onUnexpectedExit: (reason) => unexpectedExits.push(reason),
	});

	const res = await runtime.execute("console.log('ping')");
	assert.equal(res.isError, true);
	assert.equal(runtime.childPid, undefined);
	assert.equal(runtime.hasExecuted, false);
	assert.deepEqual(unexpectedExits, []);
	assert.equal(res.details.replReset, undefined);
	assert.equal(res.details.replResetReason, undefined);
	const text = resultText(res);
	assert.equal(res.details.error, text);
	assert.ok(text.includes(missingPath));
	assert.match(text, /Do not retry `codemode`/);
	assert.match(text, /\/reload/);
	assert.doesNotMatch(text, /REPL child process exited|Cannot find module|\[REPL state reset:|at NodeReplRuntime/);
});

test("Node REPL re-arms SIGINT after eval so idle, async, and post-await spawnSync cells do not die with SIGINT", { skip: process.platform === "win32" }, async (t) => {
	const unexpectedExits = [];
	const { runtime, cwd } = createRuntime(t, {
		onUnexpectedExit: (reason) => unexpectedExits.push(reason),
	});

	// First eval runs startSigintWatchdog/stopSigintWatchdog; libuv must be re-armed afterwards.
	await runtime.execute("var sigintState = 41;");
	const pid = runtime.childPid;
	assert.ok(pid);

	// 1. SIGINT while idle after an earlier eval must keep the child alive.
	process.kill(pid, "SIGINT");
	await new Promise((r) => setTimeout(r, 120));
	assert.equal(runtime.childPid, pid);
	assert.deepEqual(unexpectedExits, []);

	// 2. SIGINT while awaiting an async promise must keep the child alive and preserve state.
	const asyncPromise = runtime.execute("await new Promise((r) => setTimeout(r, 200)); console.log(sigintState + 1);");
	await new Promise((r) => setTimeout(r, 50));
	process.kill(pid, "SIGINT");
	const asyncRes = await within(asyncPromise, 2000, "Async cell hung after SIGINT");
	assert.equal(asyncRes.isError, undefined);
	assert.equal(resultText(asyncRes), "42");
	assert.equal(runtime.childPid, pid);

	// 3. Synchronous loop interruption via SIGINT still works, and idle SIGINT afterwards still keeps child alive.
	const spinRes = await within(runtime.execute("while (true) {}", { timeoutMs: 120 }), 3000, "Sync loop not interrupted");
	assert.equal(spinRes.isError, true);
	assert.equal(spinRes.details.timedOut, true);
	assert.equal(spinRes.details.replReset, undefined);
	assert.equal(runtime.childPid, pid);

	process.kill(pid, "SIGINT");
	await new Promise((r) => setTimeout(r, 120));
	assert.equal(runtime.childPid, pid);
	assert.deepEqual(unexpectedExits, []);

	// 4. Timeout during await + spawnSync does not spuriously die with SIGINT and cleans up its grandchild.
	const grandchildPidFile = join(cwd, "spawn-sync-grandchild.pid");
	const blockedRes = await within(
		runtime.execute(
			`const { spawnSync } = await import("node:child_process");
spawnSync(process.execPath, ["-e", "require('node:fs').writeFileSync(" + JSON.stringify(${JSON.stringify(grandchildPidFile)}) + ", String(process.pid)); setTimeout(() => {}, 10000)"]);`,
			{ timeoutMs: 250 },
		),
		4000,
		"await + spawnSync timeout did not settle",
	);
	assert.equal(blockedRes.isError, true);
	assert.equal(blockedRes.details.timedOut, true);
	assert.equal(blockedRes.details.replReset, true);
	assert.match(blockedRes.details.error, /Node REPL execution timed out after/);
	assert.doesNotMatch(blockedRes.details.error, /exited with signal SIGINT/);
	assert.match(blockedRes.details.replResetReason, /timed out after/);
	assert.equal(existsSync(grandchildPidFile), true, "spawnSync grandchild should have started before timeout");
	const grandchildPid = Number(readFileSync(grandchildPidFile, "utf8").trim());
	await new Promise((r) => setTimeout(r, 150));
	assert.equal(isPidAlive(grandchildPid), false, `Grandchild PID ${grandchildPid} should be terminated on timeout reset`);
});

test("Node REPL preserves timeout/abort reason and cleans up detached process group when child exits during interrupt", { skip: process.platform === "win32" }, async (t) => {
	const { runtime, cwd } = createRuntime(t);

	async function waitForPidFile(filePath) {
		const deadline = Date.now() + 2000;
		while (Date.now() < deadline) {
			if (existsSync(filePath)) {
				const parsed = Number(readFileSync(filePath, "utf8").trim());
				if (Number.isInteger(parsed) && parsed > 0) return parsed;
			}
			await new Promise((r) => setTimeout(r, 20));
		}
		throw new Error(`Timed out waiting for PID file: ${filePath}`);
	}

	// 1. Timeout interrupt: child exits via SIGTERM during interrupt grace window -> timeout reason kept & grandchild killed.
	const timeoutGcFile = join(cwd, "timeout-gc.pid");
	const timeoutExec = runtime.execute(
		`const { spawn, spawnSync } = require("node:child_process");
const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
require("node:fs").writeFileSync(${JSON.stringify(timeoutGcFile)}, String(gc.pid));
spawnSync(process.execPath, ["-e", "setTimeout(() => {}, 10000)"]);`,
		{ timeoutMs: 120 },
	);
	const timeoutGcPid = await waitForPidFile(timeoutGcFile);
	const timeoutChildPid = runtime.childPid;
	assert.ok(timeoutChildPid);
	assert.equal(isPidAlive(timeoutGcPid), true);
	// Wait until timeoutMs (120ms) has fired and interrupt is in progress, well before escalation (120 + 150 + 1000ms).
	await new Promise((r) => setTimeout(r, 200));
	// Kill ONLY the child PID (not the process group) to simulate child death during interrupt.
	process.kill(timeoutChildPid, "SIGTERM");

	const timeoutRes = await within(timeoutExec, 3000, "Timeout interrupt exit did not settle");
	assert.equal(timeoutRes.isError, true);
	assert.equal(timeoutRes.details.timedOut, true);
	assert.equal(timeoutRes.details.replReset, true);
	assert.match(timeoutRes.details.error, /Node REPL execution timed out after/);
	assert.doesNotMatch(timeoutRes.details.error, /exited with signal SIGTERM/);
	assert.match(timeoutRes.details.replResetReason, /timed out after.*exited with signal SIGTERM/);
	await new Promise((r) => setTimeout(r, 150));
	assert.equal(isPidAlive(timeoutGcPid), false, `Grandchild PID ${timeoutGcPid} should be terminated when child dies during timeout interrupt`);

	// 2. Abort interrupt: child exits via SIGTERM during interrupt grace window -> abort reason kept & grandchild killed.
	const abortGcFile = join(cwd, "abort-gc.pid");
	const ac = new AbortController();
	const abortExec = runtime.execute(
		`const { spawn, spawnSync } = require("node:child_process");
const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
require("node:fs").writeFileSync(${JSON.stringify(abortGcFile)}, String(gc.pid));
spawnSync(process.execPath, ["-e", "setTimeout(() => {}, 10000)"]);`,
		{ signal: ac.signal },
	);
	const abortGcPid = await waitForPidFile(abortGcFile);
	const abortChildPid = runtime.childPid;
	assert.ok(abortChildPid);
	assert.equal(isPidAlive(abortGcPid), true);
	ac.abort(new Error("cancelled by user"));
	await new Promise((r) => setTimeout(r, 60));
	process.kill(abortChildPid, "SIGTERM");

	const abortRes = await within(abortExec, 3000, "Abort interrupt exit did not settle");
	assert.equal(abortRes.isError, true);
	assert.equal(abortRes.details.aborted, true);
	assert.equal(abortRes.details.replReset, true);
	assert.match(abortRes.details.error, /cancelled by user/);
	assert.doesNotMatch(abortRes.details.error, /exited with signal SIGTERM/);
	assert.match(abortRes.details.replResetReason, /execution aborted.*exited with signal SIGTERM/);
	await new Promise((r) => setTimeout(r, 150));
	assert.equal(isPidAlive(abortGcPid), false, `Grandchild PID ${abortGcPid} should be terminated when child dies during abort interrupt`);
});

test("Node REPL deduplicates cmd in subprocess errors, strips ANSI uniformly, and caps ultra-long lines with raw spill", async (t) => {
	const { runtime } = createRuntime(t);

	// 1. promisify(exec) and promisify(execFile) omit duplicate cmd when trace already contains it.
	const longCmd = ": " + "CMD_PART_".repeat(20) + "; exit 4";
	const asyncExec = await runtime.execute(
		`await require("node:util").promisify(require("node:child_process").exec)(${JSON.stringify(longCmd)})`,
	);
	assert.equal(asyncExec.isError, true);
	const asyncExecText = resultText(asyncExec);
	assert.equal(asyncExecText.split("CMD_PART_".repeat(20)).length, 2, "expected cmd only once in trace");
	assert.doesNotMatch(asyncExecText, /\bcmd:/);
	assert.match(asyncExecText, /code:\s*4/);
	assert.match(asyncExecText, /killed:\s*false/);

	const multilineCmd = "echo line1\necho errline >&2\nexit 5";
	const asyncMultiline = await runtime.execute(
		`await require("node:util").promisify(require("node:child_process").exec)(${JSON.stringify(multilineCmd)})`,
	);
	assert.equal(asyncMultiline.isError, true);
	assert.doesNotMatch(resultText(asyncMultiline), /\bcmd:/);
	assert.match(resultText(asyncMultiline), /code:\s*5/);

	const asyncExecFile = await runtime.execute(
		'await require("node:util").promisify(require("node:child_process").execFile)(process.execPath, ["-e", "console.error(\'EXECFILE_ERR\'); process.exit(6)"])',
	);
	assert.equal(asyncExecFile.isError, true);
	assert.doesNotMatch(resultText(asyncExecFile), /\bcmd:/);
	assert.match(resultText(asyncExecFile), /code:\s*6/);
	assert.match(resultText(asyncExecFile), /stderr:\nEXECFILE_ERR/);

	// When cmd is NOT present in error message/trace, keep cmd in metadata.
	const syntheticCmd = await runtime.execute(
		'throw Object.assign(new Error("opaque failure"), { cmd: "unique-hidden-cmd --flag", killed: false, code: 9, stdout: "", stderr: "" })',
	);
	assert.equal(syntheticCmd.isError, true);
	assert.match(resultText(syntheticCmd), /cmd:\s*'unique-hidden-cmd --flag'/);

	// 2. Uniform ANSI stripping across console.log(spawnSync().stdout), custom errors, and spilled outputs.
	const ansiStdout = await runtime.execute(
		String.raw`console.log(require("node:child_process").spawnSync(process.execPath, ["-e", "process.stdout.write('\x1b[32mPASS\x1b[0m \x1b[1msuite\x1b[0m')"], { encoding: "utf8" }).stdout)`,
	);
	assert.equal(ansiStdout.isError, undefined);
	assert.equal(resultText(ansiStdout), "PASS suite");
	assert.doesNotMatch(resultText(ansiStdout), /\x1b/);

	const ansiCustomErr = await runtime.execute(
		String.raw`throw new Error("\x1b[31mFAIL\x1b[0m \x1b[2mexpected 1 to be 2\x1b[0m")`,
	);
	assert.equal(ansiCustomErr.isError, true);
	assert.match(resultText(ansiCustomErr), /FAIL expected 1 to be 2/);
	assert.doesNotMatch(resultText(ansiCustomErr), /\x1b/);

	const ansiSpill = await runtime.execute(
		String.raw`process.stdout.write("\x1b[31mCOLOR_HEAD\x1b[0m\n" + "x".repeat(1000))`,
		{ maxViewChars: 200 },
	);
	assert.equal(ansiSpill.details.truncated, true);
	assert.doesNotMatch(resultText(ansiSpill), /\x1b/);
	assert.match(resultText(ansiSpill), /^COLOR_HEAD\n/);
	assert.match(readFileSync(ansiSpill.details.fullOutputPath, "utf8"), /^\x1b\[31mCOLOR_HEAD\x1b\[0m\n/);

	// 3. Per-line capping protects against minified bundle errors while preserving normal JSON and raw spills.
	const normalJson = await runtime.execute(
		'console.log(JSON.stringify({ ok: true, items: Array.from({ length: 40 }, (_, i) => ({ id: i, label: "row-" + i })) }))',
	);
	assert.equal(normalJson.isError, undefined);
	assert.equal(normalJson.details.truncated, false);
	assert.equal(normalJson.details.fullOutputPath, undefined);
	assert.equal(JSON.parse(resultText(normalJson)).items.length, 40);

	const minifiedErr = await runtime.execute(`
		const left = "var x=1;".repeat(800);
		const right = "var y=2;".repeat(800);
		throw "bundle.mjs:1\\n" + left + "CRASH_SITE()" + right + "\\n" + " ".repeat(left.length) + "^~~~\\nTypeError: CRASH_SITE is not a function";
	`);
	assert.equal(minifiedErr.isError, true);
	assert.equal(minifiedErr.details.truncated, true);
	assert.ok(minifiedErr.details.fullOutputPath);
	const minLines = resultText(minifiedErr).split("\n");
	assert.ok(minLines[1].length <= 4000, `expected capped bundle line <= 4000, got ${minLines[1].length}`);
	assert.equal(minLines[2].indexOf("^~~~"), minLines[1].indexOf("CRASH_SITE()"));
	assert.match(resultText(minifiedErr), /Long lines truncated: 1 line exceeded 4000 characters\. Full output saved to:/);
	assert.ok(readFileSync(minifiedErr.details.fullOutputPath, "utf8").length > 12_000);

	// Ultra-long minified line inside subprocess stderr is capped before the 10,000-char stream limit so trailing lines survive.
	const subprocLongLine = await runtime.execute(
		'require("node:child_process").execFileSync(process.execPath, ["-e", "console.log(\'HEADER_LINE\'); console.log(\'var z=0;\'.repeat(2500)); console.log(\'TRAIL_DIAG_LINE\'); process.exit(2)"], { encoding: "utf8", stdio: "pipe" })',
	);
	assert.equal(subprocLongLine.isError, true);
	const subText = resultText(subprocLongLine);
	assert.match(subText, /HEADER_LINE/);
	assert.match(subText, /TRAIL_DIAG_LINE/);
	assert.match(subText, /characters omitted/);
	assert.ok(subText.split("\n").every((line) => line.length <= 4000));
	assert.ok(subText.length < 7000);
});

test("Node REPL supports configurable maxLineChars including 0 to disable per-line capping", async (t) => {
	assert.equal(resolveMaxLineChars(undefined), DEFAULT_MAX_LINE_CHARS);
	assert.equal(resolveMaxLineChars(null), DEFAULT_MAX_LINE_CHARS);
	assert.equal(resolveMaxLineChars(0), 0);
	assert.equal(resolveMaxLineChars(250), 250);
	assert.throws(() => resolveMaxLineChars(-1), TypeError);
	assert.throws(() => resolveMaxLineChars(12.5), TypeError);
	assert.throws(() => resolveMaxLineChars("200"), TypeError);

	const { runtime } = createRuntime(t);

	// Custom maxLineChars caps lines shorter than the default 4000-char threshold (and spills raw output).
	const tight = await runtime.execute('console.log("S:" + "a".repeat(600) + ":E")', { maxLineChars: 200 });
	assert.equal(tight.isError, undefined);
	assert.equal(tight.details.truncated, true);
	assert.ok(tight.details.fullOutputPath);
	const tightLines = resultText(tight).split("\n");
	assert.ok(tightLines[0].length <= 200, `expected <= 200, got ${tightLines[0].length}`);
	assert.match(resultText(tight), /Long lines truncated: 1 line exceeded 200 characters\. Full output saved to:/);
	assert.equal(readFileSync(tight.details.fullOutputPath, "utf8"), "S:" + "a".repeat(600) + ":E");

	// maxLineChars: 0 disables per-line capping for both normal output and subprocess error streams.
	const uncapped = await runtime.execute('console.log("RAW:" + "b".repeat(6000) + ":END")', { maxLineChars: 0 });
	assert.equal(uncapped.isError, undefined);
	assert.equal(uncapped.details.truncated, false);
	assert.equal(uncapped.details.fullOutputPath, undefined);
	assert.equal(resultText(uncapped), "RAW:" + "b".repeat(6000) + ":END");

	const subprocDisabled = await runtime.execute(
		'require("node:child_process").execFileSync(process.execPath, ["-e", "console.log(\'SUB:\' + \'q\'.repeat(6000) + \':FIN\'); process.exit(2)"], { encoding: "utf8", stdio: "pipe" })',
		{ maxLineChars: 0 },
	);
	assert.equal(subprocDisabled.isError, true);
	assert.equal(subprocDisabled.details.truncated, false);
	assert.match(resultText(subprocDisabled), new RegExp(`SUB:${"q".repeat(6000)}:FIN`));
	assert.doesNotMatch(resultText(subprocDisabled), /characters omitted/);

	const subprocTight = await runtime.execute(
		'require("node:child_process").execFileSync(process.execPath, ["-e", "console.log(\'H\'); console.log(\'q\'.repeat(1000)); console.log(\'T\'); process.exit(2)"], { encoding: "utf8", stdio: "pipe" })',
		{ maxLineChars: 200 },
	);
	assert.equal(subprocTight.isError, true);
	const subTightLines = resultText(subprocTight).split("\n");
	const cappedLine = subTightLines.find((line) => line.includes("characters omitted"));
	assert.ok(cappedLine && cappedLine.length <= 200, `expected capped subprocess line <= 200, got ${cappedLine?.length}`);
});

test("Node REPL preserves raw subprocess streams for spilling and propagates truncation status", async (t) => {
	const { runtime } = createRuntime(t);

	// 1. Subprocess stdout line between 4,000 and 10,000 chars: capped inline, raw preserved in spill, truncated=true.
	const midLineRes = await runtime.execute(
		String.raw`require("node:child_process").execFileSync(process.execPath, ["-e", "process.stdout.write('\x1b[31mHEAD_SUB:' + 'a'.repeat(3000) + 'MID_' + 'SENTINEL' + 'b'.repeat(3000) + ':TAIL_SUB\x1b[0m'); process.exit(2)"], { encoding: "utf8", stdio: "pipe" })`,
	);
	assert.equal(midLineRes.isError, true);
	assert.equal(midLineRes.details.truncated, true);
	assert.ok(midLineRes.details.fullOutputPath);
	const midText = resultText(midLineRes);
	assert.doesNotMatch(midText, /\x1b/);
	assert.doesNotMatch(midText, /MID_SENTINEL/);
	assert.match(midText, /HEAD_SUB:/);
	assert.match(midText, /:TAIL_SUB/);
	assert.match(midText, /Long lines truncated: 1 line exceeded 4000 characters\. Full output saved to:/);
	const midSpill = readFileSync(midLineRes.details.fullOutputPath, "utf8");
	assert.match(midSpill, /\x1b\[31mHEAD_SUB:/);
	assert.match(midSpill, /MID_SENTINEL/);
	assert.match(midSpill, /:TAIL_SUB\x1b\[0m/);

	// 2. When another part of the result triggers spilling, the saved spill still contains the uncapped subprocess stream.
	const withOutputSpill = await runtime.execute(
		'console.log("OUT_BLOB_" + "z".repeat(1200)); require("node:child_process").execFileSync(process.execPath, ["-e", "process.stdout.write(\'S:\' + \'m\'.repeat(3000) + \'KEEP_\' + \'IN_SPILL\' + \'n\'.repeat(3000) + \':E\'); process.exit(2)"], { encoding: "utf8", stdio: "pipe" })',
		{ maxViewChars: 800, maxLineChars: 400 },
	);
	assert.equal(withOutputSpill.isError, true);
	assert.equal(withOutputSpill.details.truncated, true);
	assert.ok(withOutputSpill.details.fullOutputPath);
	const comboSpill = readFileSync(withOutputSpill.details.fullOutputPath, "utf8");
	assert.match(comboSpill, /OUT_BLOB_/);
	assert.match(comboSpill, /KEEP_IN_SPILL/);

	// 3. Multi-line subprocess stdout exceeding the 10,000-char stream cap preserves omitted middle lines in spill.
	const bigMultiline = await runtime.execute(
		'require("node:child_process").execFileSync(process.execPath, ["-e", "for (let i = 1; i <= 250; i++) console.log(\'L\' + String(i).padStart(3, \'0\') + \':\' + (i === 125 ? \'MIDDLE_\' + \'LINE_125\' : \'x\'.repeat(60))); process.exit(2)"], { encoding: "utf8", stdio: "pipe" })',
	);
	assert.equal(bigMultiline.isError, true);
	assert.equal(bigMultiline.details.truncated, true);
	assert.ok(bigMultiline.details.fullOutputPath);
	const bigMultiText = resultText(bigMultiline);
	assert.match(bigMultiText, /L001:/);
	assert.match(bigMultiText, /L250:/);
	assert.doesNotMatch(bigMultiText, /MIDDLE_LINE_125/);
	assert.match(bigMultiText, /\[Error truncated\. Full output saved to:/);
	assert.match(readFileSync(bigMultiline.details.fullOutputPath, "utf8"), /MIDDLE_LINE_125/);
});

test("NodeReplRuntime triggers onOutputWritten on spill and saved image, not on normal cells", async (t) => {
	let writeCount = 0;
	const { runtime } = createRuntime(t, {
		maxViewChars: 200,
		onOutputWritten: () => {
			writeCount += 1;
		},
	});

	const small = await runtime.execute('console.log("hello");');
	assert.equal(small.isError, undefined);
	assert.equal(writeCount, 0);

	const spilled = await runtime.execute('console.log("x".repeat(500));');
	assert.equal(spilled.details.truncated, true);
	assert.ok(spilled.details.fullOutputPath);
	assert.equal(writeCount, 1);

	const imgCell = await runtime.execute(`image(Buffer.from("${TINY_PNG_BASE64}", "base64"));`);
	assert.equal(imgCell.details.savedImages?.length, 1);
	assert.equal(writeCount, 2);
});

test("NodeReplRuntime runs node-repl-child.ts cleanly when installed under node_modules", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-repl-nm-install-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));

	const nmSrcDir = join(root, "node_modules", "pi-repl-mode", "src");
	cpSync(resolve(fileURLToPath(new URL("../src", import.meta.url))), nmSrcDir, { recursive: true });
	const cwd = join(root, "workspace");
	mkdirSync(cwd, { recursive: true });
	writeFileSync(join(cwd, "helper.mjs"), "export const answer = 42;\n");

	const runtime = new NodeReplRuntime({
		cwd,
		outputDir: join(root, "out"),
		childScriptPath: join(nmSrcDir, "node-repl-child.ts"),
	});
	t.after(() => runtime.close());

	const first = await runtime.execute('var { answer } = await import("./helper.mjs"); console.log("ans=" + answer);');
	assert.equal(first.isError, undefined, resultText(first));
	assert.equal(resultText(first), "ans=42");

	const second = await runtime.execute('console.log("persisted=" + (answer + 1));');
	assert.equal(second.isError, undefined, resultText(second));
	assert.equal(resultText(second), "persisted=43");

	const failed = await runtime.execute('throw new Error("nm-boom");');
	assert.equal(failed.isError, true);
	assert.match(resultText(failed), /nm-boom/);
	assert.doesNotMatch(resultText(failed), /ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING|ExperimentalWarning/);
});
