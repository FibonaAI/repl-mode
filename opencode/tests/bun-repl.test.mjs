import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BunReplRuntime,
  DEFAULT_CELL_TIMEOUT_SECONDS,
  DEFAULT_MAX_LINE_CHARS,
  DEFAULT_MAX_VIEW_CHARS,
  resolveMaxLineChars,
  resolveMaxViewChars,
} from "../src/bun-repl.ts";
import { DEFAULT_MAX_MEMORY_MIB } from "../src/shared/repl-memory.ts";
import { buildCodemodeDescription, buildReplPromptGuidelines } from "../src/prompt.ts";
import { buildReplToolCatalogSync, createReplToolBridge } from "../src/bridge.ts";
import { buildCatalogState, runCatalogSearch } from "../src/tools-proxy.ts";
import { createReplModePlugin, getDefaultReplOutputsRoot, normalizeOptions, replaceBuiltInCodeModeInSystem } from "../src/index.ts";
import { resetOutputCleanupThrottle } from "../src/shared/output-cleanup.ts";

const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function resolveTestBunBin() {
  const candidates = [
    process.env.OPENCODE_REPL_BUN_BIN,
    process.env.OPENCODE_BIN,
    "/tmp/oc-cli-243/package/bin/opencode",
    "bun",
  ].filter(Boolean);
  for (const bin of candidates) {
    const res = spawnSync(bin, ["--version"], {
      env: { ...process.env, BUN_BE_BUN: "1" },
      encoding: "utf8",
      timeout: 5000,
    });
    if (res.status === 0) return bin;
  }
  return null;
}

const BUN_BIN = resolveTestBunBin();

test("BunReplRuntime persists state, uses explicit output only, and exposes Bun APIs", { skip: !BUN_BIN }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-repl-basic-"));
  const runtime = new BunReplRuntime({ cwd: dir, bunBin: BUN_BIN, outputDir: join(dir, "out") });
  try {
    // Final expression value must NOT be returned into context; only explicit output emits text.
    const r1 = await runtime.execute("var counter = 41; const secret = { big: 'hidden' }; counter + 1");
    assert.equal(r1.isError, false);
    assert.equal(r1.content, "(no output)");

    // State persists across cells, Bun globals work, and BUN_BE_BUN is cleared in child env.
    const r2 = await runtime.execute(`
      counter += 1;
      console.log("counter=" + counter);
      console.log("hasBun=" + (typeof Bun !== "undefined"));
      console.log("hasBunBeBun=" + ("BUN_BE_BUN" in process.env));
      console.log("hasReplEnv=" + ("REPL_ENV" in process.env));
    `);
    assert.equal(r2.isError, false);
    assert.match(r2.content, /counter=42/);
    assert.match(r2.content, /hasBun=true/);
    assert.match(r2.content, /hasBunBeBun=false/);
    assert.match(r2.content, /hasReplEnv=false/);

    // Top-level await & Bun.file work.
    writeFileSync(join(dir, "sample.txt"), "hello-bun-repl");
    const r3 = await runtime.execute('var text = await Bun.file("sample.txt").text(); console.log(text);');
    assert.equal(r3.isError, false);
    assert.equal(r3.content, "hello-bun-repl");

    // Sync/async/redeclaration errors reject cleanly without hanging or resetting REPL state.
    const rErr1 = await runtime.execute("const secret = 123;");
    assert.equal(rErr1.isError, true);
    assert.match(rErr1.content, /SyntaxError/);

    const rErr2 = await runtime.execute('throw new Error("sync-boom");');
    assert.equal(rErr2.isError, true);
    assert.match(rErr2.content, /sync-boom/);

    const rErr3 = await runtime.execute('await Promise.reject(new Error("async-boom"));');
    assert.equal(rErr3.isError, true);
    assert.match(rErr3.content, /async-boom/);

    // Error inspection preserves subprocess stdout/status, causes, plain objects, and safe fallbacks.
    const rExecFail = await runtime.execute(
      'require("node:child_process").execSync("echo BUN_EXEC_STDOUT; exit 3", { encoding: "utf8" });',
    );
    assert.equal(rExecFail.isError, true);
    assert.match(rExecFail.content, /Command failed/);
    assert.match(rExecFail.content, /status:\s*3/);
    assert.match(rExecFail.content, /BUN_EXEC_STDOUT/);

    const rCause = await runtime.execute(
      'throw Object.assign(new Error("outer-boom", { cause: new TypeError("inner-cause") }), { code: "E_CUSTOM" });',
    );
    assert.equal(rCause.isError, true);
    assert.match(rCause.content, /outer-boom/);
    assert.match(rCause.content, /inner-cause/);
    assert.match(rCause.content, /E_CUSTOM/);

    const rObj = await runtime.execute('throw { code: 404, detail: "not-found" };');
    assert.equal(rObj.isError, true);
    assert.match(rObj.content, /404/);
    assert.match(rObj.content, /not-found/);

    const rStr = await runtime.execute('throw "raw-string-error";');
    assert.equal(rStr.isError, true);
    assert.equal(rStr.content, "raw-string-error");

    const rBadInspect = await runtime.execute(`
      throw Object.assign(new Error("bad-inspect"), {
        code: "E_FALLBACK",
        [Symbol.for("nodejs.util.inspect.custom")]() { throw new Error("inspect-hook-boom"); },
      });
    `);
    assert.equal(rBadInspect.isError, true);
    assert.match(rBadInspect.content, /bad-inspect/);
    assert.match(rBadInspect.content, /E_FALLBACK/);

    // State still intact after all errors.
    const r4 = await runtime.execute("console.log(counter, text);");
    assert.equal(r4.isError, false);
    assert.equal(r4.content, "42 hello-bun-repl");
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bun REPL deduplicates subprocess output and distinguishes text from binary data", { skip: !BUN_BIN }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "oc-repl-errors-"));
  const runtime = new BunReplRuntime({ cwd: dir, bunBin: BUN_BIN, outputDir: join(dir, "out") });
  t.after(async () => {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  });
  for (const options of ['{ encoding: "utf8" }', "{}"]) {
    const result = await runtime.execute(
      'require("node:child_process").execSync("echo first; echo second; echo problem >&2; exit 7", ' + options + ')',
    );
    assert.equal(result.isError, true);
    const text = result.content;
    assert.match(text, /status:\s*7/);
    assert.doesNotMatch(text, /output:\s*\[/);
    assert.equal(text.split("first\nsecond").length, 2);
    assert.match(text, /stderr:\nproblem/);

    const colored = await runtime.execute(
      String.raw`require("node:child_process").execSync("printf '\\033[31mfailed check\\033[0m'; exit 1", ${options})`,
    );
    assert.equal(colored.isError, true);
    assert.match(colored.content, /stdout:\nfailed check/);
    assert.doesNotMatch(colored.content, /\x1b/);
  }

  const asyncFail = await runtime.execute(
    'await require("node:util").promisify(require("node:child_process").exec)("echo alpha; echo beta; exit 4")',
  );
  assert.equal(asyncFail.isError, true);
  assert.match(asyncFail.content, /stdout:\nalpha\nbeta/);
  assert.match(asyncFail.content, /code:\s*4/);

  const large = await runtime.execute(
    'require("node:child_process").execSync("printf \'FIRST_ERR\\n%12000s\\nLAST_ERR\' x; exit 2", { encoding: "utf8" })',
  );
  assert.match(large.content, /FIRST_ERR/);
  assert.match(large.content, /LAST_ERR/);
  assert.match(large.content, /characters omitted/);
  assert.ok(large.content.length < 12000);

  const progressFail = await runtime.execute(
    'require("node:child_process").execSync("printf \'step 1\\rstep 2\\rfinal step\\nerror detail\'; exit 3", { encoding: "utf8" })',
  );
  assert.equal(progressFail.isError, true);
  assert.match(progressFail.content, /stdout:\nfinal step\nerror detail/);
  assert.doesNotMatch(progressFail.content, /step 1|step 2/);

  const binary = await runtime.execute(String.raw`require("node:child_process").execSync("printf '\\001\\002'; exit 1")`);
  assert.match(binary.content, /stdout:.*2 bytes/);
  assert.doesNotMatch(binary.content, /\uFFFD/);

  const inherited = await runtime.execute(`
    class ProcessFailure extends Error {
      [require("node:util").inspect.custom]() { return "custom process diagnostic"; }
    }
    throw Object.assign(new ProcessFailure("failed"), { cmd: "test", killed: false, stdout: "", stderr: "" });
  `);
  assert.equal(inherited.isError, true);
  assert.match(inherited.content, /custom process diagnostic/);

  const distinct = await runtime.execute(
    'throw Object.assign(new Error("custom"), { status: 1, pid: 42, signal: null, output: [null, "extra", ""], stdout: "different", stderr: "" })',
  );
  assert.match(distinct.content, /extra/);
  assert.match(distinct.content, /different/);
});

test("BunReplRuntime enforces busy guard, timeout reset, and output spillover", { skip: !BUN_BIN }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-repl-guard-"));
  const outDir = join(dir, "out");
  const cellsFile = join(dir, "cells.jsonl");
  const runtime = new BunReplRuntime({
    cwd: dir,
    bunBin: BUN_BIN,
    outputDir: outDir,
    cellsFile,
    maxViewChars: 200,
  });
  try {
    // Busy guard rejects concurrent execute() immediately.
    const slow = runtime.execute("var before = 99; await new Promise((r) => setTimeout(r, 400)); console.log('done');");
    await new Promise((r) => setTimeout(r, 80));
    const busy = await runtime.execute("console.log('second');");
    assert.equal(busy.isError, true);
    assert.equal(busy.details.busy, true);
    assert.match(busy.content, /busy/i);
    const slowRes = await slow;
    assert.equal(slowRes.isError, false);
    assert.equal(slowRes.content, "done");

    // Large output spills to outputDir.
    const big = await runtime.execute('console.log("X".repeat(1000));');
    assert.equal(big.isError, false);
    assert.equal(big.details.truncated, true);
    assert.ok(big.details.fullOutputPath && existsSync(big.details.fullOutputPath));
    assert.equal(readFileSync(big.details.fullOutputPath, "utf8").length, 1000);

    // Timeout kills child process group and resets REPL state.
    const timedOut = await runtime.execute("while (true) {}", { timeout: 0.3 });
    assert.equal(timedOut.isError, true);
    assert.equal(timedOut.details.timedOut, true);
    assert.equal(timedOut.details.replReset, true);

    const afterReset = await runtime.execute("console.log(typeof before);");
    assert.equal(afterReset.isError, false);
    assert.equal(afterReset.content, "undefined");

    // cellsFile recorded executed cells.
    const records = readFileSync(cellsFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(records.length >= 4);
    assert.ok(records.some((r) => r.timedOut === true));
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Resident MiB of an idle REPL started in `cwd`; Bun's startup cost depends on the directory's ancestors. */
async function idleReplRssMiB(cwd) {
  const probe = new BunReplRuntime({ cwd, bunBin: BUN_BIN, outputDir: join(cwd, "probe-out"), maxMemoryMiB: 1 << 20 });
  try {
    const r = await probe.execute("console.log(process.memoryUsage().rss)");
    return Math.ceil(Number(r.content) / 1024 ** 2);
  } finally {
    await probe.close();
  }
}

test("BunReplRuntime keeps state on an async timeout and resets with a reason when RSS exceeds maxMemoryMiB", { skip: !BUN_BIN }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-repl-mem-"));
  const exits = [];
  const limit = (await idleReplRssMiB(dir)) + 96;
  const runtime = new BunReplRuntime({
    cwd: dir,
    bunBin: BUN_BIN,
    outputDir: join(dir, "out"),
    maxMemoryMiB: limit,
    onUnexpectedExit: (reason) => exits.push(reason),
  });
  try {
    await runtime.execute("var kept = 41;");
    const slow = await runtime.execute("await new Promise((r) => setTimeout(r, 5000));", { timeout: 0.3 });
    assert.equal(slow.details.timedOut, true);
    assert.equal(slow.details.replReset, undefined);
    assert.match(slow.content, /state was preserved/);
    assert.equal((await runtime.execute("console.log(kept + 1);")).content, "42");

    // Over-budget allocation inside a cell: the cell's output is kept and the reset reason is reported.
    const big = await runtime.execute("var buf = Buffer.alloc(256 * 1024 ** 2, 7); console.log(buf[3]);");
    assert.equal(big.isError, true);
    assert.equal(big.details.replReset, true);
    assert.match(big.details.replResetReason, new RegExp(`REPL memory limit exceeded \\(\\d+ MiB RSS, limit ${limit} MiB\\)`));
    assert.match(big.content, /^7\n/);
    assert.match(big.content, /\[REPL state reset: REPL memory limit exceeded/);
    assert.equal((await runtime.execute("console.log(typeof kept);")).content, "undefined");

    // A blocked synchronous loop is stopped by the external sampler.
    const blocked = await runtime.execute("var a = []; for (;;) a.push(new Array(1e5).fill(1));", { timeout: 60 });
    assert.equal(blocked.details.replReset, true);
    assert.match(blocked.details.replResetReason, /REPL memory limit exceeded/);

    // Growth between cells is reported through onUnexpectedExit.
    await runtime.execute("globalThis.leak = []; setTimeout(() => { for (let i = 0; i < 40; i++) leak.push(Buffer.alloc(8 * 1024 ** 2, 1)); }, 10);");
    const deadline = Date.now() + 10_000;
    while (exits.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    assert.match(exits[0] ?? "", /REPL memory limit exceeded/);
    assert.equal(runtime.isRunning, false);
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BunReplRuntime reports elevated RSS once without mutating output or resetting", { skip: !BUN_BIN }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-repl-soft-mem-"));
  const idleMiB = await idleReplRssMiB(dir);
  const limit = idleMiB + 200;
  const targetMiB = Math.floor(limit * 0.9);
  const allocMiB = Math.max(1, targetMiB - idleMiB);

  const runtime = new BunReplRuntime({
    cwd: dir,
    bunBin: BUN_BIN,
    outputDir: join(dir, "out"),
    maxMemoryMiB: limit,
    maxViewChars: 120,
  });
  try {
    const baseline = await runtime.execute('var kept = "alive"; console.log("ok")');
    assert.equal(baseline.isError, false);
    assert.equal(baseline.details.memoryWarning, undefined);
    assert.equal(baseline.content, "ok");

    // Crossing >=80% reports details.memoryWarning without marking an error, mutating output, or resetting state.
    const high = await runtime.execute(`var slab = Buffer.alloc(${allocMiB} * 1024 ** 2, 1); console.log("warm", slab[0])`);
    assert.equal(high.isError, false);
    assert.equal(high.details.replReset, undefined);
    assert.equal(high.content, "warm 1");
    assert.ok(high.details.memoryWarning, "expected details.memoryWarning");
    assert.equal(high.details.memoryWarning.limitMiB, limit);
    assert.ok(
      high.details.memoryWarning.rssMiB >= Math.ceil(limit * 0.8) && high.details.memoryWarning.rssMiB <= limit,
      `unexpected MiB: ${high.details.memoryWarning.rssMiB}`,
    );

    // Silent cells keep "(no output)" without repeating the warning.
    const silent = await runtime.execute("var marker = kept + 1");
    assert.equal(silent.isError, false);
    assert.equal(silent.details.replReset, undefined);
    assert.equal(silent.content, "(no output)");
    assert.equal(silent.details.memoryWarning, undefined);

    // Truncated output and the spill file stay free of reminders.
    const trunc = await runtime.execute('console.log("x".repeat(400))');
    assert.equal(trunc.isError, false);
    assert.equal(trunc.details.truncated, true);
    assert.equal(trunc.details.replReset, undefined);
    assert.match(trunc.content, /\[Output truncated:/);
    assert.equal(trunc.details.memoryWarning, undefined);
    assert.equal(readFileSync(trunc.details.fullOutputPath, "utf8"), "x".repeat(400));

    // Non-reset errors keep the child and its warning state alive.
    const errRes = await runtime.execute('throw new Error("soft-boom")');
    assert.equal(errRes.isError, true);
    assert.equal(errRes.details.replReset, undefined);
    assert.match(errRes.content, /soft-boom/);
    assert.equal(errRes.details.memoryWarning, undefined);

    // State was preserved throughout the soft-warning cells.
    const stillAlive = await runtime.execute("console.log(marker)");
    assert.equal(stillAlive.isError, false);
    assert.equal(stillAlive.content, "alive1");
    assert.equal(stillAlive.details.memoryWarning, undefined);

    // Configurable memoryWarningRatio: 0/null disables, higher ratio suppresses, invalid throws.
    const disabledNull = await runtime.execute('console.log("quiet-null")', { memoryWarningRatio: null });
    assert.equal(disabledNull.isError, false);
    assert.equal(disabledNull.details.memoryWarning, undefined);
    assert.equal(disabledNull.content, "quiet-null");

    const disabledZero = await runtime.execute('console.log("quiet-zero")', { memoryWarningRatio: 0 });
    assert.equal(disabledZero.isError, false);
    assert.equal(disabledZero.details.memoryWarning, undefined);
    assert.equal(disabledZero.content, "quiet-zero");

    const raised = await runtime.execute('console.log("quiet-high")', { memoryWarningRatio: 1 });
    assert.equal(raised.isError, false);
    assert.equal(raised.details.memoryWarning, undefined);
    assert.equal(raised.content, "quiet-high");

    const lowered = await runtime.execute('console.log("warn-low")', { memoryWarningRatio: 0.01 });
    assert.equal(lowered.isError, false);
    assert.equal(lowered.details.memoryWarning?.limitMiB, limit);
    assert.equal(lowered.content, "warn-low");

    assert.equal(normalizeOptions({}, {}).memoryWarningRatio, 0.8);
    assert.equal(normalizeOptions({}, { memoryWarningRatio: 0.6 }).memoryWarningRatio, 0.6);
    assert.equal(normalizeOptions({}, { memoryWarningRatio: 0 }).memoryWarningRatio, null);
    assert.equal(normalizeOptions({}, { memoryWarningRatio: null }).memoryWarningRatio, null);
    assert.throws(() => normalizeOptions({}, { memoryWarningRatio: 1.5 }), TypeError);
    assert.throws(() => normalizeOptions({}, { memoryWarningRatio: -0.1 }), TypeError);
    assert.throws(() => normalizeOptions({}, { memoryWarningRatio: "0.8" }), TypeError);

    // Exceeding the hard limit resets without setting details.memoryWarning.
    const over = await runtime.execute(`var overflow = Buffer.alloc(${limit} * 1024 ** 2, 2); console.log(overflow[0])`);
    assert.equal(over.isError, true);
    assert.equal(over.details.replReset, true);
    assert.equal(over.details.memoryWarning, undefined);
    assert.match(over.content, /\[REPL state reset: REPL memory limit exceeded/);

    const fresh = await runtime.execute('console.log("fresh")', { memoryWarningRatio: 0.01 });
    assert.equal(fresh.details.memoryWarning?.limitMiB, limit, "new child starts with fresh warning state");
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BunReplRuntime bridges tools.*, discovery helpers, and image()", { skip: !BUN_BIN }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-repl-bridge-"));
  const imgPath = join(dir, "tiny.png");
  writeFileSync(imgPath, Buffer.from(PNG_1X1_BASE64, "base64"));

  const catalog = buildReplToolCatalogSync(
    [
      {
        id: "echo_tool",
        name: "echo_tool",
        description: "Echo a greeting message.",
        input: {
          type: "object",
          properties: { msg: { type: "string" } },
          required: ["msg"],
        },
        options: { namespace: "demo" },
        async execute(args) {
          return { content: `echo:${args.msg}` };
        },
      },
      {
        id: "fail_tool",
        name: "fail_tool",
        description: "Always fails.",
        input: { type: "object", properties: {} },
        async execute() {
          throw new Error("expected-tool-failure");
        },
      },
    ],
    { mode: "only" },
  );

  const runtime = new BunReplRuntime({ cwd: dir, bunBin: BUN_BIN, outputDir: join(dir, "out") });
  try {
    const calls = [];
    const bridge = createReplToolBridge(catalog, { sessionID: "ses_1" }, { calls });
    const res = await runtime.execute(
      `
      const [a, b] = await Promise.all([
        tools.echo_tool({ msg: "one" }),
        tools.echo_tool({ msg: "two" }),
      ]);
      const allRes = search({});
      const found = search("greeting");
      const ns = await search({ namespace: "demo" });
      let errMsg = "";
      try { await tools.fail_tool({}); } catch (e) { errMsg = e.message; }
      image("tiny.png");
      console.log(JSON.stringify({
        a,
        b,
        allLen: allRes.items.length,
        found0: found.items[0]?.path,
        hasDesc: Boolean(found.items[0]?.description?.includes("Echo")),
        hasSig: Boolean(found.items[0]?.signature?.includes("msg: string")),
        ns0: ns.items[0]?.path,
        noLegacyGlobals: typeof ALL_TOOLS === "undefined" && typeof searchTools === "undefined" && typeof describeTool === "undefined" && typeof describeNamespace === "undefined",
        errMsg,
      }));
    `,
      { toolBridge: bridge, calls },
    );

    assert.equal(res.isError, false);
    assert.ok(Array.isArray(res.content));
    const textPart = res.content.find((p) => p.type === "text");
    const filePart = res.content.find((p) => p.type === "file");
    assert.ok(textPart && filePart);
    const parsed = JSON.parse(textPart.text);
    assert.equal(parsed.a, "echo:one");
    assert.equal(parsed.b, "echo:two");
    assert.equal(parsed.allLen, 2);
    assert.equal(parsed.found0, "tools.demo.echo_tool");
    assert.equal(parsed.hasDesc, true);
    assert.equal(parsed.hasSig, true);
    assert.equal(parsed.ns0, "tools.demo.echo_tool");
    assert.equal(parsed.noLegacyGlobals, true);
    assert.equal(parsed.errMsg, "expected-tool-failure");
    assert.equal(filePart.mime, "image/png");
    assert.ok(filePart.uri.startsWith("data:image/png;base64,"));
    assert.equal(calls.length, 3);
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BunReplRuntime provisions $REPL_ENV + bin/bun shim only when envDir is enabled", { skip: !BUN_BIN }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-repl-env-"));
  const envDir = join(dir, "repl-env");
  const wsDir = join(dir, "ws");
  mkdirSync(wsDir, { recursive: true });

  const runtime = new BunReplRuntime({ cwd: wsDir, bunBin: BUN_BIN, envDir, outputDir: join(dir, "out") });
  try {
    assert.ok(existsSync(join(envDir, "package.json")));
    assert.ok(existsSync(join(envDir, "bin", "bun")));

    // Simulate a package installed into $REPL_ENV mid-session.
    const pkgDir = join(envDir, "node_modules", "demo-env-pkg");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "demo-env-pkg", type: "module", exports: "./index.js" }));
    writeFileSync(join(pkgDir, "index.js"), "export const answer = 2026;\n");

    const res = await runtime.execute(`
      const mod = await import("demo-env-pkg");
      const reqMod = require("demo-env-pkg");
      const shimCheck = Bun.spawnSync([process.env.REPL_ENV + "/bin/bun", "--version"]);
      console.log(JSON.stringify({
        replEnv: process.env.REPL_ENV,
        imp: mod.answer,
        req: reqMod.answer,
        shimExit: shimCheck.exitCode,
        shimOut: shimCheck.stdout.toString().trim(),
      }));
    `);
    assert.equal(res.isError, false);
    const data = JSON.parse(res.content);
    assert.equal(data.replEnv, envDir);
    assert.equal(data.imp, 2026);
    assert.equal(data.req, 2026);
    assert.equal(data.shimExit, 0);
    assert.match(data.shimOut, /^\d+\.\d+\.\d+/);
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("opencode-repl-mode isolates tool catalogs per tool.transform and handles colliding tool names cleanly", { skip: !BUN_BIN }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "bun-repl-transform-"));
  const plugin = createReplModePlugin({ mode: "only", bunBin: BUN_BIN, outputDir: join(dir, "out") });
  let transformCallback;
  let contextHook;
  const cleanup = await plugin.setup({
    location: { directory: dir },
    options: {},
    tool: {
      async transform(fn) {
        transformCallback = fn;
      },
    },
    session: {
      async hook(name, fn) {
        if (name === "context") contextHook = fn;
      },
    },
  });

  function runTransform(initialTools) {
    const tools = [...initialTools];
    const added = [];
    const editor = {
      list: () => [...tools],
      remove(id) {
        const idx = tools.findIndex((t) => t.id === id);
        if (idx >= 0) tools.splice(idx, 1);
      },
      add(def) {
        added.push(def);
      },
    };
    transformCallback(editor);
    return { remaining: tools, codemode: added.find((t) => t.name === "codemode") };
  }

  try {
    // Transform #1 (e.g. primary agent): has colliding foo-bar + foo_bar + beta_only
    const primary = runTransform([
      {
        id: "foo-bar",
        description: "Hyphenated tool",
        input: { type: "object", properties: { v: { type: "string" } } },
        execute: async (args) => ({ content: `dash:${args.v}` }),
      },
      {
        id: "foo_bar",
        description: "Exact identifier tool",
        input: { type: "object", properties: { v: { type: "string" } } },
        execute: async (args) => ({ content: `under:${args.v}` }),
      },
      {
        id: "beta_only",
        description: "Primary-only tool",
        input: { type: "object", properties: {} },
        execute: async () => ({ content: "beta-ok" }),
      },
    ]);

    // Transform #2 (e.g. restricted subagent): only has foo_bar (must NOT overwrite primary's catalog)
    const subagent = runTransform([
      {
        id: "foo_bar",
        description: "Exact identifier tool",
        input: { type: "object", properties: { v: { type: "string" } } },
        execute: async (args) => ({ content: `sub:${args.v}` }),
      },
    ]);

    assert.equal(primary.remaining.length, 0);
    assert.equal(subagent.remaining.length, 0);
    assert.ok(primary.codemode && subagent.codemode);

    // Invoking the context hook for primary AFTER subagent transform must render primary's catalog
    // and strip any internal catalog tag from the wire input schema.
    const primaryCtxInput = {
      sessionID: "ses_primary",
      tools: {
        codemode: {
          description: primary.codemode.description,
          input: JSON.parse(JSON.stringify(primary.codemode.input)),
        },
      },
      system: [
        {
          type: "text",
          text: "# Code Mode\n\nplaceholder",
          metadata: { experimental: { instructions: [{ key: "core/codemode", text: "# Code Mode\n\nplaceholder" }] } },
        },
      ],
    };
    contextHook(primaryCtxInput);
    assert.ok(primaryCtxInput.system[0].text.includes("tools.beta_only"), "primary context must render primary's beta_only tool");
    assert.equal(primaryCtxInput.tools.codemode.input.$comment, undefined, "internal catalog tag must be stripped");

    const subCtxInput = {
      sessionID: "ses_sub",
      tools: {
        codemode: {
          description: subagent.codemode.description,
          input: JSON.parse(JSON.stringify(subagent.codemode.input)),
        },
      },
      system: [
        {
          type: "text",
          text: "# Code Mode\n\nplaceholder",
          metadata: { experimental: { instructions: [{ key: "core/codemode", text: "# Code Mode\n\nplaceholder" }] } },
        },
      ],
    };
    contextHook(subCtxInput);
    assert.ok(!subCtxInput.system[0].text.includes("tools.beta_only"), "subagent context must not receive primary's beta_only tool");
    assert.ok(subCtxInput.system[0].text.includes("tools.foo_bar"), "subagent context must render subagent's foo_bar tool");
    assert.equal(subCtxInput.tools.codemode.input.$comment, undefined);

    // Calling primary's codemode AFTER subagent transform still sees primary's full catalog
    const updates = [];
    const rPrimary = await primary.codemode.execute(
      {
        description: "Check primary tools",
        code: `
          const a = await tools.foo_bar({ v: "1" });
          const b = await tools["foo-bar"]({ v: "2" });
          const c = await tools.foo_bar_2({ v: "3" });
          const d = await tools.beta_only({});
          console.log(JSON.stringify({ a, b, c, d }));
        `,
      },
      { sessionID: "sess-primary", id: "call-1", progress: async (update) => updates.push(update) },
    );
    assert.equal(rPrimary.metadata.isError, false, rPrimary.content);
    assert.deepEqual(updates, [{ title: "Check primary tools" }]);
    assert.equal(rPrimary.metadata.title, "Check primary tools");
    assert.deepEqual(JSON.parse(rPrimary.content), {
      a: "under:1",
      b: "dash:2",
      c: "dash:3",
      d: "beta-ok",
    });

    // Subagent's codemode only sees its own catalog (beta_only is unavailable)
    const rSub = await subagent.codemode.execute(
      {
        description: "Check subagent tools",
        code: `
          const own = await tools.foo_bar({ v: "9" });
          let betaErr = "";
          try { await tools.beta_only({}); } catch (e) { betaErr = e.message; }
          console.log(JSON.stringify({ own, hasBeta: search({}).items.some(t => t.path === "tools.beta_only"), betaErr }));
        `,
      },
      { sessionID: "sess-sub", id: "call-2" },
    );
    assert.equal(rSub.metadata.isError, false, rSub.content);
    const parsedSub = JSON.parse(rSub.content);
    assert.equal(parsedSub.own, "sub:9");
    assert.equal(parsedSub.hasBeta, false);
    assert.match(parsedSub.betaErr, /does not exist/);
  } finally {
    await cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("replaceBuiltInCodeModeInSystem swaps only core/codemode in-place and preserves sibling instruction blocks", () => {
  const system = [
    { type: "text", text: "You are an AI agent running in OpenCode." },
    {
      type: "text",
      text: "# Code Mode\n\n## Namespaces\n- opencode // Tools for managing OpenCode itself. (more: search)\n\n<available_skills>\n</available_skills>\n\nInstructions from: AGENTS.md\n\nToday's date: Fri\n\n<env>cwd</env>",
      metadata: {
        experimental: {
          instructions: [
            { key: "core/codemode", text: "# Code Mode\n\n## Namespaces\n- opencode // Tools for managing OpenCode itself. (more: search)" },
            { key: "core/skill-guidance", text: "<available_skills>\n</available_skills>" },
            { key: "core/instructions", text: "Instructions from: AGENTS.md" },
            { key: "core/date", text: "Today's date: Fri" },
            { key: "core/environment", text: "<env>cwd</env>" },
          ],
        },
      },
    },
  ];

  let capturedNsDescs;
  replaceBuiltInCodeModeInSystem(system, (nsDescs) => {
    capturedNsDescs = nsDescs;
    return "# Code Mode\n\nCustom REPL catalog";
  });
  assert.equal(capturedNsDescs.get("opencode"), "Tools for managing OpenCode itself.");
  assert.equal(system.length, 2);
  assert.ok(system[1].text.includes("Custom REPL catalog"));
  assert.ok(!system[1].text.includes("Tools for managing OpenCode itself."));
  assert.ok(system[1].text.includes("<available_skills>"));
  assert.ok(system[1].text.includes("Instructions from: AGENTS.md"));
  assert.ok(system[1].text.includes("Today's date: Fri"));
  assert.ok(system[1].text.includes("<env>cwd</env>"));
  assert.deepEqual(
    system[1].metadata.experimental.instructions.map((e) => e.key),
    ["core/codemode", "core/skill-guidance", "core/instructions", "core/date", "core/environment"],
  );

  // Empty replacement removes core/codemode while keeping siblings intact.
  replaceBuiltInCodeModeInSystem(system, () => "");
  assert.deepEqual(
    system[1].metadata.experimental.instructions.map((e) => e.key),
    ["core/skill-guidance", "core/instructions", "core/date", "core/environment"],
  );
  assert.ok(!system[1].text.includes("# Code Mode"));

  // Plain-text fallback without metadata preserves trailing text.
  const plain = [{ type: "text", text: "No Code Mode tools are currently available.\n\n<env>kept</env>" }];
  replaceBuiltInCodeModeInSystem(plain, () => "# Code Mode\n\nInjected");
  assert.equal(plain.length, 1);
  assert.ok(plain[0].text.includes("Injected"));
  assert.ok(plain[0].text.includes("<env>kept</env>"));
});

test("BunReplRuntime aligns with OpenCode 2.6: # Code Mode TS section, synchronous search() pagination, dot-namespace & loose routing, and structured output", { skip: !BUN_BIN }, async () => {
  assert.equal(normalizeOptions({}, {}).inlineBudget, 0);
  assert.equal(normalizeOptions({}, { inlineBudget: 0 }).inlineBudget, 0);

  const dir = mkdtempSync(join(tmpdir(), "oc-repl-ns-"));
  const catalog = buildReplToolCatalogSync(
    [
      {
        id: "opencode_session_move",
        name: "move",
        description: "Move session to directory.",
        input: {
          type: "object",
          properties: { directory: { type: "string", description: "Target directory", minLength: 1 } },
          required: ["directory"],
        },
        output: {
          type: "object",
          properties: { movedTo: { type: "string" } },
          required: ["movedTo"],
        },
        options: { namespace: "opencode.session", codemode: { pinned: true, description: "Move current session." } },
        async execute(args, ctx) {
          return { output: { movedTo: args.directory, cm: Boolean(ctx?.codemode) }, content: "ignored-human-text" };
        },
      },
      {
        id: "opencode_models",
        name: "models",
        description: "List available models.",
        input: { type: "object", properties: {} },
        options: { namespace: "opencode", codemode: true },
        async execute() {
          return { output: { models: ["m1"] } };
        },
      },
      {
        id: "demo_vault_lookup_code",
        name: "lookup_code",
        description: "Look up a vault code.",
        input: {
          type: "object",
          properties: { key: { type: "string", description: "Vault key" } },
          required: ["key"],
        },
        options: { namespace: "demo_vault", codemode: true },
        async execute(args) {
          return { output: "vault:" + args.key, content: [{ type: "text", text: "text-fallback" }] };
        },
      },
      {
        id: "classify",
        name: "classify",
        description: "Fast classifier.\nExtra details.",
        input: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
        options: { codemode: true },
        async execute() {
          return { output: { ok: true } };
        },
      },
    ],
    { mode: "only", inlineBudget: 0 },
  );

  const section = catalog.renderCodeModeSection(new Map([["opencode", "Manage OpenCode sessions."]]));
  assert.match(section, /^# Code Mode/);
  assert.match(section, /- search\(query: string \| \{/);
  assert.ok(section.includes("Other tools (look up the signature with `search(...)` before calling):"));
  assert.match(section, /- tools\.classify \/\/ Fast classifier\./);
  assert.match(section, /## Namespaces/);
  assert.match(section, /- demo_vault$/m);
  assert.match(section, /- opencode \/\/ Manage OpenCode sessions\. \(more: search\)/);
  assert.match(section, /  - tools\.opencode\.session\.move\(\{/);
  assert.match(section, /Target directory @minLength 1/);
  assert.match(section, /Promise<\{\n    movedTo: string,\n  \}> \/\/ Move current session\./);
  assert.doesNotMatch(section, /lookup_code/, "unpinned MCP tool signature must not be inlined");

  const runtime = new BunReplRuntime({ cwd: dir, bunBin: BUN_BIN, outputDir: join(dir, "out") });
  try {
    const bridge = createReplToolBridge(catalog, { sessionID: "ses_ns" });
    const res = await runtime.execute(
      [
        'const dotMove = await tools.opencode.session.move({ directory: "/tmp/wt" });',
        'const flatMove = await tools.opencode_session_move({ directory: "/tmp/wt2" });',
        'const dotVault = await tools.demo_vault.lookup_code({ key: "k1" });',
        'const looseVault = await tools.demoVault.lookupCode({ key: "k2" });',
        'const nsKeys = Object.keys(tools.demo_vault);',
        'const page1 = search({ namespace: "opencode", limit: 1 });',
        'const page2 = await search({ namespace: "opencode", limit: 1, offset: page1.next.offset });',
        'const foundVault = search({ query: "vault", namespace: "demo_vault" });',
        'let nsCallErr = "";',
        'try { await tools.demo_vault(); } catch (e) { nsCallErr = e.message; }',
        'console.log(JSON.stringify({ dotMove, flatMove, dotVault, looseVault, nsKeys, page1, page2, foundVault, nsCallErr }));',
      ].join("\n"),
      { toolBridge: bridge },
    );

    assert.equal(res.isError, false, String(res.content));
    const parsed = JSON.parse(res.content);
    assert.deepEqual(parsed.dotMove, { movedTo: "/tmp/wt", cm: true });
    assert.deepEqual(parsed.flatMove, { movedTo: "/tmp/wt2", cm: true });
    assert.equal(parsed.dotVault, "vault:k1");
    assert.equal(parsed.looseVault, "vault:k2");
    assert.deepEqual(parsed.nsKeys, ["lookup_code"]);
    assert.equal(parsed.page1.items.length, 1);
    assert.equal(parsed.page1.remaining, 1);
    assert.deepEqual(parsed.page1.next, { offset: 1 });
    assert.equal(parsed.page2.items.length, 1);
    assert.equal(parsed.page2.remaining, 0);
    assert.equal(parsed.page2.next, null);
    assert.equal(parsed.foundVault.items[0]?.path, "tools.demo_vault.lookup_code");
    assert.match(parsed.foundVault.items[0]?.signature ?? "", /Vault key/);
    assert.match(parsed.nsCallErr, /is a namespace, not a tool/);
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("search() aligns with OpenCode 2.6 BM25F ranking, stemming, prefix, CJK segmentation, exact path lookup, and tools.search alias", { skip: !BUN_BIN }, async () => {
  const catalog = buildReplToolCatalogSync(
    [
      {
        id: "admin_list_users",
        name: "list_users",
        description: "List user accounts.",
        input: { type: "object", properties: { role: { type: "string" } } },
        options: { namespace: "admin", codemode: true },
        async execute() { return { output: [] }; },
      },
      {
        id: "admin_list_user_groups",
        name: "list_user_groups",
        description: "List user group memberships.",
        input: { type: "object", properties: { userId: { type: "string" } } },
        options: { namespace: "admin", codemode: true },
        async execute() { return { output: [] }; },
      },
      {
        id: "ops_cron_job",
        name: "CronJob",
        description: "Schedule recurring jobs and check statuses.",
        input: { type: "object", properties: { policyId: { type: "string" }, terminalMode: { type: "boolean" } } },
        options: { namespace: "ops", codemode: true },
        async execute() { return { output: { ok: true } }; },
      },
      {
        id: "notes_cjk",
        name: "find_notes",
        description: "搜索记录与归档笔记",
        input: { type: "object", properties: { keyword: { type: "string" } } },
        options: { namespace: "notes", codemode: true },
        async execute() { return { output: [] }; },
      },
      {
        id: "billing_invoice",
        name: "get_invoice",
        description: "Fetch billing detail.",
        input: { type: "object", properties: { invoiceNumber: { type: "string" } } },
        options: { namespace: "billing", codemode: true },
        async execute() { return { output: {} }; },
      },
    ],
    {
      mode: "only",
      namespaceDescriptions: new Map([
        ["billing", "Subscription payments and ledger reconciliation."],
      ]),
    },
  );

  const state = buildCatalogState(catalog.toolIdentifiers, catalog.childEntries);

  // 1. Brevity boost + BM25F: "users" ranks shorter tool name list_users ahead of list_user_groups.
  const usersRes = runCatalogSearch(state, "users");
  assert.deepEqual(
    usersRes.items.map((item) => item.path),
    ["tools.admin.list_users", "tools.admin.list_user_groups"],
  );

  // 2. Plural stemming + camelCase whole-word + 4+ letter prefix matching + parameter name indexing.
  assert.equal(runCatalogSearch(state, "status").items[0]?.path, "tools.ops.CronJob");
  assert.equal(runCatalogSearch(state, "cronjob").items[0]?.path, "tools.ops.CronJob");
  assert.equal(runCatalogSearch(state, "policies").items[0]?.path, "tools.ops.CronJob");
  assert.equal(runCatalogSearch(state, "term").items[0]?.path, "tools.ops.CronJob");
  assert.equal(runCatalogSearch(state, "ter").items.length, 0, "3-letter prefix must not prefix-match");

  // 3. Namespace description indexing (weight 0.4).
  assert.equal(runCatalogSearch(state, "reconciliation").items[0]?.path, "tools.billing.get_invoice");

  // 4. Non-ASCII / CJK word segmentation.
  assert.equal(runCatalogSearch(state, "搜索记录").items[0]?.path, "tools.notes.find_notes");

  // 5. Exact path lookup (both bare path and tools.* expression) returns single exact match.
  const exactBare = runCatalogSearch(state, "admin.list_user_groups");
  assert.deepEqual(exactBare.items.map((item) => item.path), ["tools.admin.list_user_groups"]);
  assert.equal(exactBare.remaining, 0);
  assert.equal(exactBare.next, null);
  const exactExpr = runCatalogSearch(state, "tools.admin.list_users");
  assert.deepEqual(exactExpr.items.map((item) => item.path), ["tools.admin.list_users"]);

  // 6. Namespace "tools" and "tools.<ns>" prefix normalization.
  assert.equal(runCatalogSearch(state, { namespace: "tools" }).items.length, 5);
  assert.deepEqual(
    runCatalogSearch(state, { namespace: "tools.admin" }).items.map((item) => item.path),
    ["tools.admin.list_user_groups", "tools.admin.list_users"],
  );

  // 7. Runtime tools.search(...) alias works when no tool is named "search".
  const dir = mkdtempSync(join(tmpdir(), "oc-repl-search-"));
  const runtime = new BunReplRuntime({ cwd: dir, bunBin: BUN_BIN, outputDir: join(dir, "out") });
  try {
    const bridge = createReplToolBridge(catalog, { sessionID: "ses_search" });
    const res = await runtime.execute(
      `
      const viaGlobal = search("reconciliation");
      const viaTools = await tools.search("users");
      console.log(JSON.stringify({ g0: viaGlobal.items[0]?.path, t0: viaTools.items[0]?.path }));
      `,
      { toolBridge: bridge },
    );
    assert.equal(res.isError, false, String(res.content));
    const parsed = JSON.parse(res.content);
    assert.equal(parsed.g0, "tools.billing.get_invoice");
    assert.equal(parsed.t0, "tools.admin.list_users");
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("renderCodeModeSection honors inlineBudget > 0 for unpinned codemode tools and omits direct top-level tools from ## Tools", () => {
  const tools = [
    {
      id: "read",
      name: "read",
      description: "Read a workspace file.",
      input: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      isDirectTopLevel: true,
      async execute() { return { output: { type: "text", content: "" } }; },
    },
    {
      id: "question",
      name: "question",
      description: "Ask the user a question.",
      input: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] },
      isDirectTopLevel: true,
      async execute() { return { output: "" }; },
    },
    {
      id: "classify",
      name: "classify",
      description: "Fast classifier.",
      input: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      options: { codemode: true },
      async execute() { return { output: {} }; },
    },
    {
      id: "acme_lookup",
      name: "lookup",
      description: "Look up an acme record.",
      input: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      options: { namespace: "acme", codemode: true },
      async execute() { return { output: {} }; },
    },
    {
      id: "acme_huge",
      name: "huge",
      description: "A".repeat(800),
      input: { type: "object", properties: { payload: { type: "string" } }, required: ["payload"] },
      options: { namespace: "acme", codemode: true },
      async execute() { return { output: {} }; },
    },
  ];

  // inlineBudget = 0: direct tools appear only in the intro line, unpinned tools stay unlisted.
  const zeroCatalog = buildReplToolCatalogSync(tools, { mode: "only", inlineBudget: 0 });
  const zeroSection = zeroCatalog.renderCodeModeSection();
  assert.ok(zeroSection.includes("Your direct tools (question, read) remain normal tool calls"));
  assert.doesNotMatch(zeroSection, /- tools\.read\(/);
  assert.doesNotMatch(zeroSection, /- tools\.question\(/);
  assert.ok(zeroSection.includes("Other tools (look up the signature with `search(...)` before calling):"));
  assert.match(zeroSection, /- tools\.classify \/\/ Fast classifier\./);
  assert.match(zeroSection, /- acme$/m);
  assert.doesNotMatch(zeroSection, /tools\.acme\.lookup\(/);

  // inlineBudget = 120: fits classify + acme.lookup, skips oversized acme.huge -> acme shows (more: search).
  const budgetedCatalog = buildReplToolCatalogSync(tools, { mode: "only", inlineBudget: 120 });
  const budgetedSection = budgetedCatalog.renderCodeModeSection();
  assert.match(budgetedSection, /- tools\.classify\(\{/);
  assert.ok(!budgetedSection.includes("Other tools (look up the signature"));
  assert.match(budgetedSection, /- acme \(more: search\)/);
  assert.match(budgetedSection, /  - tools\.acme\.lookup\(\{/);
  assert.doesNotMatch(budgetedSection, /tools\.acme\.huge\(/);
});

test("createReplToolBridge does not execute tool if cell is aborted while awaiting permissionAssert", async () => {
  let executed = 0;
  const catalog = buildReplToolCatalogSync(
    [
      {
        id: "side_effect_plugin",
        name: "side_effect_plugin",
        description: "Performs a write.",
        input: { type: "object", properties: {} },
        async execute() {
          executed += 1;
          return { output: "WROTE" };
        },
      },
    ],
    { mode: "only" },
  );

  let releasePermission;
  const permissionGate = new Promise((resolve) => {
    releasePermission = resolve;
  });

  const controller = new AbortController();
  const bridge = createReplToolBridge(
    catalog,
    { sessionID: "ses_abort" },
    {
      signal: controller.signal,
      permissionAssert: () => permissionGate,
    },
  );

  const pendingCall = bridge.callTool("side_effect_plugin", {});
  // Abort the cell while permissionAssert is still pending, then resolve permissionAssert.
  controller.abort();
  releasePermission();

  await assert.rejects(pendingCall, /cancelled because the REPL cell ended/);
  assert.equal(executed, 0, "tool.execute must not run after abort during permission wait");
});

test("tools-proxy preserves loose aliases for punctuation tool IDs and callable hybrid paths when a tool shadows a namespace", { skip: !BUN_BIN }, async () => {
  const catalog = buildReplToolCatalogSync(
    [
      {
        id: "my-tool",
        name: "my-tool",
        description: "Punctuation-bearing tool ID.",
        input: { type: "object", properties: { v: { type: "string" } } },
        async execute(args) {
          return { output: "MY:" + args.v };
        },
      },
      {
        id: "read",
        name: "read",
        description: "Built-in read tool.",
        input: { type: "object", properties: { path: { type: "string" } } },
        async execute(args) {
          return { output: "READ:" + args.path };
        },
      },
      {
        id: "read_lookup_code",
        name: "lookup_code",
        description: "MCP tool inside a namespace named read.",
        input: { type: "object", properties: { key: { type: "string" } } },
        options: { namespace: "read", codemode: true },
        async execute(args) {
          return { output: "NS_READ:" + args.key };
        },
      },
      {
        id: "ops_deploy",
        name: "deploy",
        description: "Deploy service.",
        input: { type: "object", properties: { env: { type: "string" } } },
        options: { namespace: "ops", codemode: true },
        async execute(args) {
          return { output: "DEPLOY:" + args.env };
        },
      },
      {
        id: "ops_deploy_status",
        name: "status",
        description: "Check deploy status.",
        input: { type: "object", properties: { id: { type: "string" } } },
        options: { namespace: "ops.deploy", codemode: true },
        async execute(args) {
          return { output: "STATUS:" + args.id };
        },
      },
      {
        id: "fooBar",
        name: "fooBar",
        description: "CamelCase tool.",
        input: { type: "object", properties: {} },
        async execute() {
          return { output: "CAMEL" };
        },
      },
      {
        id: "foo_bar",
        name: "foo_bar",
        description: "Snake_case tool.",
        input: { type: "object", properties: {} },
        async execute() {
          return { output: "SNAKE" };
        },
      },
    ],
    { mode: "only" },
  );

  const dir = mkdtempSync(join(tmpdir(), "oc-repl-hybrid-"));
  const runtime = new BunReplRuntime({ cwd: dir, bunBin: BUN_BIN, outputDir: join(dir, "out") });
  try {
    const bridge = createReplToolBridge(catalog, { sessionID: "ses_hybrid" });
    const res = await runtime.execute(
      `
      const a = await tools.my_tool({ v: "1" });
      const b = await tools["my-tool"]({ v: "2" });
      const c = await tools.MyTool({ v: "3" });
      const rFlat = await tools.read({ path: "a.txt" });
      const rNs = await tools.read.lookup_code({ key: "k1" });
      const rLooseFlat = await tools.Read({ path: "b.txt" });
      const rLooseNs = await tools.Read.lookupCode({ key: "k2" });
      const dFlat = await tools.ops.deploy({ env: "prod" });
      const dNested = await tools.ops.deploy.status({ id: "42" });
      const exactCamel = await tools.fooBar({});
      const exactSnake = await tools.foo_bar({});
      let ambiguousErr = "";
      try { await tools.FooBar({}); } catch (e) { ambiguousErr = e.message; }
      const discovered = search({ namespace: "read" }).items.map((i) => i.path);
      console.log(JSON.stringify({ a, b, c, rFlat, rNs, rLooseFlat, rLooseNs, dFlat, dNested, exactCamel, exactSnake, ambiguousErr, discovered }));
      `,
      { toolBridge: bridge },
    );
    assert.equal(res.isError, false, String(res.content));
    const parsed = JSON.parse(res.content);
    assert.equal(parsed.a, "MY:1");
    assert.equal(parsed.b, "MY:2");
    assert.equal(parsed.c, "MY:3");
    assert.equal(parsed.rFlat, "READ:a.txt");
    assert.equal(parsed.rNs, "NS_READ:k1");
    assert.equal(parsed.rLooseFlat, "READ:b.txt");
    assert.equal(parsed.rLooseNs, "NS_READ:k2");
    assert.equal(parsed.dFlat, "DEPLOY:prod");
    assert.equal(parsed.dNested, "STATUS:42");
    assert.equal(parsed.exactCamel, "CAMEL");
    assert.equal(parsed.exactSnake, "SNAKE");
    assert.match(parsed.ambiguousErr, /does not exist/, "ambiguous loose alias tools.FooBar() must be rejected");
    assert.ok(parsed.discovered.includes("tools.read.lookup_code"));
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BunReplRuntime collapses bare CR progress frames, preserves CRLF & raw spill, shares one budget, and handles spill failures", { skip: !BUN_BIN }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-repl-fmt-"));
  const runtime = new BunReplRuntime({ cwd: dir, bunBin: BUN_BIN, outputDir: join(dir, "out"), maxViewChars: 400 });
  const badOutFile = join(dir, "not-a-dir");
  writeFileSync(badOutFile, "file");
  const badSpillRuntime = new BunReplRuntime({ cwd: dir, bunBin: BUN_BIN, outputDir: badOutFile, maxViewChars: 100 });
  try {
    const progress = await runtime.execute(
      'process.stdout.write(Array.from({ length: 200 }, (_, i) => "\\rdownloading " + i + "%").join("") + "\\nfinished\\r\\nnext-line\\r\\n");',
      { maxViewChars: 200 },
    );
    assert.equal(progress.isError, false);
    assert.equal(progress.details.truncated, false);
    assert.equal(progress.content, "downloading 199%\nfinished\r\nnext-line");

    const rawSpill = await runtime.execute(
      'process.stdout.write("frame1\\rframe2\\n" + "x".repeat(1000));',
      { maxViewChars: 200 },
    );
    assert.equal(rawSpill.details.truncated, true);
    assert.match(rawSpill.content, /^frame2\n/);
    assert.doesNotMatch(rawSpill.content, /frame1/);
    assert.match(readFileSync(rawSpill.details.fullOutputPath, "utf8"), /^frame1\rframe2\n/);

    const multi = await runtime.execute(
      'console.log(Array.from({ length: 120 }, (_, i) => "line-" + String(i + 1).padStart(3, "0") + "-" + "a".repeat(20)).join("\\n"));',
      { maxViewChars: 600 },
    );
    assert.equal(multi.isError, false);
    assert.equal(multi.details.truncated, true);
    assert.match(multi.content, /line-001-/);
    assert.match(multi.content, /line-120-/);
    assert.match(multi.content, /Output truncated: \d+ characters omitted \(lines \d+-\d+ of 120\)\. Full output saved to:/);
    assert.equal(readFileSync(multi.details.fullOutputPath, "utf8").split("\n").length, 120);

    const bigErr = await runtime.execute(
      'console.log("OUT_HEAD\\n" + "x".repeat(4000) + "\\nOUT_TAIL"); throw new Error("FATAL_TAIL_SENTINEL");',
      { maxViewChars: 2000 },
    );
    assert.equal(bigErr.isError, true);
    assert.equal(bigErr.details.truncated, true);
    assert.match(bigErr.content, /OUT_HEAD/);
    assert.match(bigErr.content, /OUT_TAIL/);
    assert.doesNotMatch(bigErr.content, /Error truncated:/);
    assert.match(bigErr.content, /FATAL_TAIL_SENTINEL/);

    const bothHuge = await runtime.execute(
      'console.log("OUT_A" + "x".repeat(2000) + "OUT_Z"); throw "ERR_A" + "z".repeat(2000) + "ERR_Z";',
    );
    assert.equal(bothHuge.isError, true);
    assert.equal(bothHuge.details.truncated, true);
    assert.match(bothHuge.content, /OUT_A/);
    assert.match(bothHuge.content, /OUT_Z/);
    assert.match(bothHuge.content, /ERR_A/);
    assert.match(bothHuge.content, /ERR_Z/);
    assert.ok(bothHuge.content.length < 1000, `Expected single shared budget, got ${bothHuge.content.length} chars`);
    const bothSpill = readFileSync(bothHuge.details.fullOutputPath, "utf8");
    assert.match(bothSpill, /OUT_A.*OUT_Z/);
    assert.match(bothSpill, /ERR_A.*ERR_Z/);

    const hugeThrow = await runtime.execute('throw "ERR_START:" + "z".repeat(4000) + ":ERR_END";');
    assert.equal(hugeThrow.isError, true);
    assert.equal(hugeThrow.details.truncated, true);
    assert.match(hugeThrow.content, /ERR_START:/);
    assert.match(hugeThrow.content, /:ERR_END/);
    assert.match(hugeThrow.content, /Error truncated:/);

    // Failed spill must NOT populate details.fullOutputPath with a non-existent path
    const failedSpill = await badSpillRuntime.execute('console.log("A" + "q".repeat(500) + "Z");');
    assert.equal(failedSpill.details.truncated, true);
    assert.equal(failedSpill.details.fullOutputPath, undefined);
    assert.match(failedSpill.content, /Could not save full output:/);

    assert.equal(resolveMaxViewChars(undefined), DEFAULT_MAX_VIEW_CHARS);
    assert.throws(() => resolveMaxViewChars(0), TypeError);
    assert.throws(() => resolveMaxViewChars(-1), TypeError);
    assert.throws(() => resolveMaxViewChars(1.5), TypeError);
    assert.throws(() => normalizeOptions({}, { maxViewChars: 0 }), TypeError);
    assert.equal(normalizeOptions({}, { maxViewChars: 12_000 }).maxViewChars, 12_000);

    const defaultDesc = buildCodemodeDescription();
    assert.doesNotMatch(defaultDesc, /default 300s/);
    assert.match(defaultDesc, new RegExp(`Output over ${DEFAULT_MAX_VIEW_CHARS} characters is truncated\.`));
    const defaultRules = buildReplPromptGuidelines().join("\n");
    assert.match(defaultRules, new RegExp(`${DEFAULT_MAX_MEMORY_MIB} MiB`));
  } finally {
    await runtime.close();
    await badSpillRuntime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BunReplRuntime fails fast without spawning when child script is missing on disk", async () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-repl-missing-script-"));
  const missingPath = join(dir, "removed-pkg", "bun-repl-child.ts");
  const unexpectedExits = [];
  const runtime = new BunReplRuntime({
    cwd: dir,
    bunBin: join(dir, "nonexistent-bun-binary"),
    outputDir: join(dir, "out"),
    childScriptPath: missingPath,
    onUnexpectedExit: (reason) => unexpectedExits.push(reason),
  });
  try {
    const res = await runtime.execute("console.log('ping')");
    assert.equal(res.isError, true);
    assert.equal(runtime.isRunning, false);
    assert.equal(runtime.isBusy, false);
    assert.deepEqual(unexpectedExits, []);
    assert.equal(res.details.replReset, undefined);
    assert.equal(res.details.replResetReason, undefined);
    assert.equal(res.details.error, res.content);
    assert.ok(res.content.includes(missingPath));
    assert.match(res.content, /Do not retry `codemode`/);
    assert.match(res.content, /restart OpenCode/i);
    assert.doesNotMatch(res.content, /Failed to spawn|exited before becoming ready|\[REPL state reset:/);
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BunReplRuntime preserves timeout/abort reason and cleans up detached process group when child exits during interrupt", { skip: !BUN_BIN || process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-repl-int-exit-"));
  const runtime = new BunReplRuntime({ cwd: dir, bunBin: BUN_BIN, outputDir: join(dir, "out") });

  function isPidAlive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return error?.code !== "ESRCH";
    }
  }

  async function waitForPidFile(filePath) {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (existsSync(filePath)) {
        const parsed = Number(readFileSync(filePath, "utf8").trim());
        if (Number.isInteger(parsed) && parsed > 0) return parsed;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`Timed out waiting for PID file: ${filePath}`);
  }

  try {
    // 1. Timeout interrupt: child dies during interrupt grace window -> timeout reason kept & grandchild cleaned up.
    const gcFile = join(dir, "timeout-gc.pid");
    const execPromise = runtime.execute(
      `const { spawn, spawnSync } = require("node:child_process");
const gc = spawn(${JSON.stringify(process.execPath)}, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
require("node:fs").writeFileSync(${JSON.stringify(gcFile)}, String(gc.pid));
spawnSync(${JSON.stringify(process.execPath)}, ["-e", "setTimeout(() => {}, 10000)"]);`,
      { timeout: 0.12 },
    );
    const gcPid = await waitForPidFile(gcFile);
    const childPid = runtime.child?.pid;
    assert.ok(childPid);
    assert.equal(isPidAlive(gcPid), true);
    await new Promise((r) => setTimeout(r, 200));
    process.kill(childPid, "SIGTERM");

    const res = await execPromise;
    assert.equal(res.isError, true);
    assert.equal(res.details.timedOut, true);
    assert.equal(res.details.replReset, true);
    assert.match(res.details.error, /REPL cell timed out after/);
    assert.doesNotMatch(res.details.error, /exited unexpectedly/);
    assert.match(res.details.replResetReason, /timed out after.*signal SIGTERM/);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(isPidAlive(gcPid), false, `Grandchild PID ${gcPid} should be terminated when child exits during interrupt`);

    // 2. Abort interrupt: child dies during interrupt grace window -> abort reason kept & grandchild cleaned up.
    const abortGcFile = join(dir, "abort-gc.pid");
    const ac = new AbortController();
    const abortPromise = runtime.execute(
      `const { spawn, spawnSync } = require("node:child_process");
const gc = spawn(${JSON.stringify(process.execPath)}, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
require("node:fs").writeFileSync(${JSON.stringify(abortGcFile)}, String(gc.pid));
spawnSync(${JSON.stringify(process.execPath)}, ["-e", "setTimeout(() => {}, 10000)"]);`,
      { signal: ac.signal },
    );
    const abortGcPid = await waitForPidFile(abortGcFile);
    const abortChildPid = runtime.child?.pid;
    assert.ok(abortChildPid);
    assert.equal(isPidAlive(abortGcPid), true);
    ac.abort();
    await new Promise((r) => setTimeout(r, 60));
    process.kill(abortChildPid, "SIGTERM");

    const abortRes = await abortPromise;
    assert.equal(abortRes.isError, true);
    assert.equal(abortRes.details.aborted, true);
    assert.equal(abortRes.details.replReset, true);
    assert.match(abortRes.details.error, /REPL cell execution aborted/);
    assert.doesNotMatch(abortRes.details.error, /exited unexpectedly/);
    assert.match(abortRes.details.replResetReason, /execution aborted.*signal SIGTERM/);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(isPidAlive(abortGcPid), false, `Grandchild PID ${abortGcPid} should be terminated when child exits during abort interrupt`);
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BunReplRuntime deduplicates cmd in subprocess errors, strips ANSI uniformly, and caps ultra-long lines with raw spill", { skip: !BUN_BIN }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-repl-fmt-enh-"));
  const runtime = new BunReplRuntime({ cwd: dir, bunBin: BUN_BIN, outputDir: join(dir, "out") });
  try {
    // 1. promisify(exec) and promisify(execFile) omit duplicate cmd when trace already contains it.
    const longCmd = ": " + "CMD_PART_".repeat(20) + "; exit 4";
    const asyncExec = await runtime.execute(
      `await require("node:util").promisify(require("node:child_process").exec)(${JSON.stringify(longCmd)})`,
    );
    assert.equal(asyncExec.isError, true);
    assert.equal(asyncExec.content.split("CMD_PART_".repeat(20)).length, 2, "expected cmd only once in trace");
    assert.doesNotMatch(asyncExec.content, /\bcmd:/);
    assert.match(asyncExec.content, /code:\s*4/);
    assert.match(asyncExec.content, /killed:\s*false/);

    const multilineCmd = "echo line1\necho errline >&2\nexit 5";
    const asyncMultiline = await runtime.execute(
      `await require("node:util").promisify(require("node:child_process").exec)(${JSON.stringify(multilineCmd)})`,
    );
    assert.equal(asyncMultiline.isError, true);
    assert.doesNotMatch(asyncMultiline.content, /\bcmd:/);
    assert.match(asyncMultiline.content, /code:\s*5/);

    const asyncExecFile = await runtime.execute(
      `await require("node:util").promisify(require("node:child_process").execFile)(${JSON.stringify(process.execPath)}, ["-e", "console.error('EXECFILE_ERR'); process.exit(6)"])`,
    );
    assert.equal(asyncExecFile.isError, true);
    assert.doesNotMatch(asyncExecFile.content, /\bcmd:/);
    assert.match(asyncExecFile.content, /code:\s*6/);
    assert.match(asyncExecFile.content, /stderr:\nEXECFILE_ERR/);

    // When cmd is NOT present in error message/trace, keep cmd in metadata.
    const syntheticCmd = await runtime.execute(
      'throw Object.assign(new Error("opaque failure"), { cmd: "unique-hidden-cmd --flag", killed: false, code: 9, stdout: "", stderr: "" })',
    );
    assert.equal(syntheticCmd.isError, true);
    assert.match(syntheticCmd.content, /cmd:\s*["']unique-hidden-cmd --flag["']/);

    // 2. Uniform ANSI stripping across console.log(spawnSync().stdout), custom errors, and spilled outputs.
    const ansiStdout = await runtime.execute(
      `console.log(require("node:child_process").spawnSync(${JSON.stringify(process.execPath)}, ["-e", "process.stdout.write('\\x1b[32mPASS\\x1b[0m \\x1b[1msuite\\x1b[0m')"], { encoding: "utf8" }).stdout)`,
    );
    assert.equal(ansiStdout.isError, false);
    assert.equal(ansiStdout.content, "PASS suite");
    assert.doesNotMatch(ansiStdout.content, /\x1b/);

    const ansiCustomErr = await runtime.execute(
      String.raw`throw new Error("\x1b[31mFAIL\x1b[0m \x1b[2mexpected 1 to be 2\x1b[0m")`,
    );
    assert.equal(ansiCustomErr.isError, true);
    assert.match(ansiCustomErr.content, /FAIL expected 1 to be 2/);
    assert.doesNotMatch(ansiCustomErr.content, /\x1b/);

    const ansiSpill = await runtime.execute(
      String.raw`process.stdout.write("\x1b[31mCOLOR_HEAD\x1b[0m\n" + "x".repeat(1000))`,
      { maxViewChars: 200 },
    );
    assert.equal(ansiSpill.details.truncated, true);
    assert.doesNotMatch(ansiSpill.content, /\x1b/);
    assert.match(ansiSpill.content, /^COLOR_HEAD\n/);
    assert.match(readFileSync(ansiSpill.details.fullOutputPath, "utf8"), /^\x1b\[31mCOLOR_HEAD\x1b\[0m\n/);

    // 3. Per-line capping protects against minified bundle errors while preserving normal JSON and raw spills.
    const normalJson = await runtime.execute(
      'console.log(JSON.stringify({ ok: true, items: Array.from({ length: 40 }, (_, i) => ({ id: i, label: "row-" + i })) }))',
    );
    assert.equal(normalJson.isError, false);
    assert.equal(normalJson.details.truncated, false);
    assert.equal(normalJson.details.fullOutputPath, undefined);
    assert.equal(JSON.parse(normalJson.content).items.length, 40);

    const minifiedErr = await runtime.execute(`
      const left = "var x=1;".repeat(800);
      const right = "var y=2;".repeat(800);
      throw "bundle.mjs:1\\n" + left + "CRASH_SITE()" + right + "\\n" + " ".repeat(left.length) + "^~~~\\nTypeError: CRASH_SITE is not a function";
    `);
    assert.equal(minifiedErr.isError, true);
    assert.equal(minifiedErr.details.truncated, true);
    assert.ok(minifiedErr.details.fullOutputPath);
    const minLines = minifiedErr.content.split("\n");
    assert.ok(minLines[1].length <= 4000, `expected capped bundle line <= 4000, got ${minLines[1].length}`);
    assert.equal(minLines[2].indexOf("^~~~"), minLines[1].indexOf("CRASH_SITE()"));
    assert.match(minifiedErr.content, /Long lines truncated: 1 line exceeded 4000 characters\. Full output saved to:/);
    assert.ok(readFileSync(minifiedErr.details.fullOutputPath, "utf8").length > 12_000);

    // Ultra-long minified line inside subprocess stderr is capped before the 10,000-char stream limit so trailing lines survive.
    const subprocLongLine = await runtime.execute(
      `require("node:child_process").execFileSync(${JSON.stringify(process.execPath)}, ["-e", "console.log('HEADER_LINE'); console.log('var z=0;'.repeat(2500)); console.log('TRAIL_DIAG_LINE'); process.exit(2)"], { encoding: "utf8", stdio: "pipe" })`,
    );
    assert.equal(subprocLongLine.isError, true);
    assert.match(subprocLongLine.content, /HEADER_LINE/);
    assert.match(subprocLongLine.content, /TRAIL_DIAG_LINE/);
    assert.match(subprocLongLine.content, /characters omitted/);
    assert.ok(subprocLongLine.content.split("\n").every((line) => line.length <= 4000));
    assert.ok(subprocLongLine.content.length < 7000);
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BunReplRuntime supports configurable maxLineChars including 0 to disable per-line capping", { skip: !BUN_BIN }, async () => {
  assert.equal(resolveMaxLineChars(undefined), DEFAULT_MAX_LINE_CHARS);
  assert.equal(resolveMaxLineChars(null), DEFAULT_MAX_LINE_CHARS);
  assert.equal(resolveMaxLineChars(0), 0);
  assert.equal(resolveMaxLineChars(250), 250);
  assert.throws(() => resolveMaxLineChars(-1), TypeError);
  assert.throws(() => resolveMaxLineChars(1.5), TypeError);
  assert.throws(() => resolveMaxLineChars("200"), TypeError);
  assert.equal(normalizeOptions({}, {}).maxLineChars, DEFAULT_MAX_LINE_CHARS);
  assert.equal(normalizeOptions({}, { maxLineChars: 0 }).maxLineChars, 0);
  assert.equal(normalizeOptions({}, { maxLineChars: 1200 }).maxLineChars, 1200);
  assert.throws(() => normalizeOptions({}, { maxLineChars: -5 }), TypeError);

  const dir = mkdtempSync(join(tmpdir(), "oc-repl-maxline-"));
  const runtime = new BunReplRuntime({ cwd: dir, bunBin: BUN_BIN, outputDir: join(dir, "out") });
  try {
    const tight = await runtime.execute('console.log("S:" + "a".repeat(600) + ":E")', { maxLineChars: 200 });
    assert.equal(tight.isError, false);
    assert.equal(tight.details.truncated, true);
    assert.ok(tight.details.fullOutputPath);
    const tightLines = tight.content.split("\n");
    assert.ok(tightLines[0].length <= 200, `expected <= 200, got ${tightLines[0].length}`);
    assert.match(tight.content, /Long lines truncated: 1 line exceeded 200 characters\. Full output saved to:/);
    assert.equal(readFileSync(tight.details.fullOutputPath, "utf8"), "S:" + "a".repeat(600) + ":E");

    const uncapped = await runtime.execute('console.log("RAW:" + "b".repeat(6000) + ":END")', { maxLineChars: 0 });
    assert.equal(uncapped.isError, false);
    assert.equal(uncapped.details.truncated, false);
    assert.equal(uncapped.details.fullOutputPath, undefined);
    assert.equal(uncapped.content, "RAW:" + "b".repeat(6000) + ":END");

    const subprocDisabled = await runtime.execute(
      `require("node:child_process").execFileSync(${JSON.stringify(process.execPath)}, ["-e", "console.log('SUB:' + 'q'.repeat(6000) + ':FIN'); process.exit(2)"], { encoding: "utf8", stdio: "pipe" })`,
      { maxLineChars: 0 },
    );
    assert.equal(subprocDisabled.isError, true);
    assert.equal(subprocDisabled.details.truncated, false);
    assert.match(subprocDisabled.content, new RegExp(`SUB:${"q".repeat(6000)}:FIN`));
    assert.doesNotMatch(subprocDisabled.content, /characters omitted/);

    const subprocTight = await runtime.execute(
      `require("node:child_process").execFileSync(${JSON.stringify(process.execPath)}, ["-e", "console.log('H'); console.log('q'.repeat(1000)); console.log('T'); process.exit(2)"], { encoding: "utf8", stdio: "pipe" })`,
      { maxLineChars: 200 },
    );
    assert.equal(subprocTight.isError, true);
    const cappedLine = subprocTight.content.split("\n").find((line) => line.includes("characters omitted"));
    assert.ok(cappedLine && cappedLine.length <= 200, `expected capped subprocess line <= 200, got ${cappedLine?.length}`);
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BunReplRuntime preserves raw subprocess streams for spilling and propagates truncation status", { skip: !BUN_BIN }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-repl-subproc-spill-"));
  const runtime = new BunReplRuntime({ cwd: dir, bunBin: BUN_BIN, outputDir: join(dir, "out") });
  try {
    // 1. Subprocess stdout line between 4,000 and 10,000 chars: capped inline, raw preserved in spill, truncated=true.
    const midLineRes = await runtime.execute(
      `require("node:child_process").execFileSync(${JSON.stringify(process.execPath)}, ["-e", "process.stdout.write('\\x1b[31mHEAD_SUB:' + 'a'.repeat(3000) + 'MID_' + 'SENTINEL' + 'b'.repeat(3000) + ':TAIL_SUB\\x1b[0m'); process.exit(2)"], { encoding: "utf8", stdio: "pipe" })`,
    );
    assert.equal(midLineRes.isError, true);
    assert.equal(midLineRes.details.truncated, true);
    assert.ok(midLineRes.details.fullOutputPath);
    assert.doesNotMatch(midLineRes.content, /\x1b/);
    assert.doesNotMatch(midLineRes.content, /MID_SENTINEL/);
    assert.match(midLineRes.content, /HEAD_SUB:/);
    assert.match(midLineRes.content, /:TAIL_SUB/);
    assert.match(midLineRes.content, /Long lines truncated: 1 line exceeded 4000 characters\. Full output saved to:/);
    const midSpill = readFileSync(midLineRes.details.fullOutputPath, "utf8");
    assert.match(midSpill, /\x1b\[31mHEAD_SUB:/);
    assert.match(midSpill, /MID_SENTINEL/);
    assert.match(midSpill, /:TAIL_SUB\x1b\[0m/);

    // 2. When another part of the result triggers spilling, the saved spill still contains the uncapped subprocess stream.
    const withOutputSpill = await runtime.execute(
      `console.log("OUT_BLOB_" + "z".repeat(1200)); require("node:child_process").execFileSync(${JSON.stringify(process.execPath)}, ["-e", "process.stdout.write('S:' + 'm'.repeat(3000) + 'KEEP_' + 'IN_SPILL' + 'n'.repeat(3000) + ':E'); process.exit(2)"], { encoding: "utf8", stdio: "pipe" })`,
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
      `require("node:child_process").execFileSync(${JSON.stringify(process.execPath)}, ["-e", "for (let i = 1; i <= 250; i++) console.log('L' + String(i).padStart(3, '0') + ':' + (i === 125 ? 'MIDDLE_' + 'LINE_125' : 'x'.repeat(60))); process.exit(2)"], { encoding: "utf8", stdio: "pipe" })`,
    );
    assert.equal(bigMultiline.isError, true);
    assert.equal(bigMultiline.details.truncated, true);
    assert.ok(bigMultiline.details.fullOutputPath);
    assert.match(bigMultiline.content, /L001:/);
    assert.match(bigMultiline.content, /L250:/);
    assert.doesNotMatch(bigMultiline.content, /MIDDLE_LINE_125/);
    assert.match(bigMultiline.content, /\[Error truncated\. Full output saved to:/);
    assert.match(readFileSync(bigMultiline.details.fullOutputPath, "utf8"), /MIDDLE_LINE_125/);
  } finally {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BunReplRuntime triggers onOutputWritten on spill and saved image, not on normal cells", { skip: !BUN_BIN }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "oc-repl-on-write-"));
  let writeCount = 0;
  const runtime = new BunReplRuntime({
    cwd: dir,
    bunBin: BUN_BIN,
    outputDir: join(dir, "out"),
    maxViewChars: 200,
    onOutputWritten() {
      writeCount += 1;
    },
  });
  t.after(async () => {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const small = await runtime.execute('console.log("hello");');
  assert.equal(small.isError, false);
  assert.equal(writeCount, 0);

  const spilled = await runtime.execute('console.log("x".repeat(500));');
  assert.equal(spilled.details.truncated, true);
  assert.ok(spilled.details.fullOutputPath);
  assert.equal(writeCount, 1);

  const imgCell = await runtime.execute(`image(Buffer.from("${PNG_1X1_BASE64}", "base64"));`);
  assert.equal(imgCell.details.savedImages?.length, 1);
  assert.equal(writeCount, 2);
});

test("createReplModePlugin runs async cleanup on context hook for managed root, preserves active sessions, and skips custom outputDir", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "oc-plugin-cleanup-"));
  const xdgData = join(root, "xdg-data");
  mkdirSync(xdgData, { recursive: true });
  const prevXdg = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = xdgData;
  t.after(() => {
    if (prevXdg === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevXdg;
    rmSync(root, { recursive: true, force: true });
  });

  const outputsRoot = getDefaultReplOutputsRoot();
  resetOutputCleanupThrottle(outputsRoot);
  const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
  const staleSibling = join(outputsRoot, "ses_old");
  const activeResumed = join(outputsRoot, "ses_active");
  for (const dir of [staleSibling, activeResumed]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "spill.txt"), "data");
    utimesSync(dir, tenDaysAgo, tenDaysAgo);
  }

  const hooks = new Map();
  const teardown = await createReplModePlugin().setup({
    location: { directory: root },
    options: {},
    tool: { async transform(fn) { fn({ list: () => [], remove() {}, add() {} }); } },
    session: { async hook(name, fn) { hooks.set(name, fn); } },
  });
  t.after(() => teardown?.());

  hooks.get("context")({ sessionID: "ses_active", system: [], messages: [], tools: {} });
  const deadline = Date.now() + 3000;
  while (existsSync(staleSibling) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(existsSync(staleSibling), false, "stale sibling should be cleaned up asynchronously");
  assert.equal(existsSync(activeResumed), true, "active resumed session dir must be preserved even if older than TTL");

  const customParent = join(root, "custom-parent");
  const customSibling = join(customParent, "do_not_touch");
  mkdirSync(customSibling, { recursive: true });
  writeFileSync(join(customSibling, "keep.txt"), "keep");
  utimesSync(customSibling, tenDaysAgo, tenDaysAgo);
  const customHooks = new Map();
  const customTeardown = await createReplModePlugin({ outputDir: join(customParent, "my_out") }).setup({
    location: { directory: root },
    options: {},
    tool: { async transform(fn) { fn({ list: () => [], remove() {}, add() {} }); } },
    session: { async hook(name, fn) { customHooks.set(name, fn); } },
  });
  t.after(() => customTeardown?.());

  customHooks.get("context")({ sessionID: "ses_custom", system: [], messages: [], tools: {} });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(existsSync(customSibling), true, "custom outputDir must not touch sibling directories");
});

test("createReplModePlugin respects cross-process output leases and releases its lease on teardown", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "oc-plugin-lease-"));
  const xdgData = join(root, "xdg-data");
  mkdirSync(xdgData, { recursive: true });
  const prevXdg = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = xdgData;
  t.after(() => {
    if (prevXdg === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevXdg;
    rmSync(root, { recursive: true, force: true });
  });

  const outputsRoot = getDefaultReplOutputsRoot();
  resetOutputCleanupThrottle(outputsRoot);
  const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
  const otherProcDir = join(outputsRoot, "ses_other_proc");
  const staleDir = join(outputsRoot, "ses_stale");
  for (const dir of [otherProcDir, staleDir]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "spill.txt"), "data");
    utimesSync(dir, tenDaysAgo, tenDaysAgo);
  }
  const leasesDir = join(outputsRoot, ".active");
  mkdirSync(leasesDir, { recursive: true });
  const foreignLease = join(leasesDir, `${process.pid}-99999.json`);
  writeFileSync(foreignLease, JSON.stringify({ pid: process.pid, dirs: [otherProcDir] }));

  const hooks = new Map();
  const teardown = await createReplModePlugin().setup({
    location: { directory: root },
    options: {},
    tool: { async transform(fn) { fn({ list: () => [], remove() {}, add() {} }); } },
    session: { async hook(name, fn) { hooks.set(name, fn); } },
  });

  hooks.get("context")({ sessionID: "ses_current", system: [], messages: [], tools: {} });
  const deadline = Date.now() + 3000;
  while (existsSync(staleDir) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(existsSync(staleDir), false, "unleased stale sibling should be deleted");
  assert.equal(existsSync(otherProcDir), true, "sibling leased by another live process must be preserved");

  const leasesBeforeTeardown = readdirSync(leasesDir).filter((f) => f.endsWith(".json"));
  assert.ok(leasesBeforeTeardown.length >= 2, `expected plugin lease file, got ${leasesBeforeTeardown}`);

  await teardown?.();
  const leasesAfterTeardown = readdirSync(leasesDir).filter((f) => f.endsWith(".json"));
  assert.deepEqual(leasesAfterTeardown, [`${process.pid}-99999.json`]);
});
