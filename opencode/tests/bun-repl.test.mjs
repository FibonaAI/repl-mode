import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunReplRuntime } from "../src/bun-repl.mjs";
import { buildReplToolCatalogSync, createReplToolBridge } from "../src/bridge.mjs";
import { createReplModePlugin } from "../src/index.mjs";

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
      const found = await searchTools("greeting");
      const desc = await describeTool("echo_tool");
      const ns = await describeNamespace("demo");
      let errMsg = "";
      try { await tools.fail_tool({}); } catch (e) { errMsg = e.message; }
      image("tiny.png");
      console.log(JSON.stringify({ a, b, allLen: ALL_TOOLS.length, found0: found[0]?.name, hasDesc: desc.includes("Echo"), hasNs: ns.includes("echo_tool"), errMsg }));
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
    assert.equal(parsed.found0, "echo_tool");
    assert.equal(parsed.hasDesc, true);
    assert.equal(parsed.hasNs, true);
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
  const cleanup = await plugin.setup({
    location: { directory: dir },
    options: {},
    tool: {
      async transform(fn) {
        transformCallback = fn;
      },
    },
    session: {
      async hook() {},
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

    // Calling primary's codemode AFTER subagent transform still sees primary's full catalog
    const rPrimary = await primary.codemode.execute(
      {
        code: `
          const a = await tools.foo_bar({ v: "1" });
          const b = await tools["foo-bar"]({ v: "2" });
          const c = await tools.foo_bar_2({ v: "3" });
          const d = await tools.beta_only({});
          console.log(JSON.stringify({ a, b, c, d }));
        `,
      },
      { sessionID: "sess-primary", id: "call-1" },
    );
    assert.equal(rPrimary.metadata.isError, false, rPrimary.content);
    assert.deepEqual(JSON.parse(rPrimary.content), {
      a: "under:1",
      b: "dash:2",
      c: "dash:3",
      d: "beta-ok",
    });

    // Subagent's codemode only sees its own catalog (beta_only is unavailable)
    const rSub = await subagent.codemode.execute(
      {
        code: `
          const own = await tools.foo_bar({ v: "9" });
          let betaErr = "";
          try { await tools.beta_only({}); } catch (e) { betaErr = e.message; }
          console.log(JSON.stringify({ own, hasBeta: ALL_TOOLS.some(t => t.name === "beta_only"), betaErr }));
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
