import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BunReplRuntime } from "../src/bun-repl.mjs";

const PLUGIN_DIR = fileURLToPath(new URL("..", import.meta.url));
const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function resolveOpenCodeBin() {
  const candidates = [process.env.OPENCODE_BIN, "/tmp/oc-cli-243/package/bin/opencode", "opencode"].filter(Boolean);
  for (const bin of candidates) {
    const res = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 5000 });
    if (res.status === 0 && /opencode v2\./i.test(res.stdout + res.stderr)) return bin;
  }
  return null;
}

const OPENCODE_BIN = resolveOpenCodeBin();

async function runOpenCodeWithMockServer({
  pluginOptions,
  scriptTurns,
  setupWorkspace,
  extraCliArgs = [],
  reuseXdg,
  modelCapabilities,
}) {
  const root = reuseXdg ? reuseXdg.root : mkdtempSync(join(tmpdir(), "oc-repl-plugin-e2e-"));
  const ws = reuseXdg ? reuseXdg.ws : join(root, "ws");
  const xdgConfig = reuseXdg ? reuseXdg.xdgConfig : join(root, "xdg-config");
  const xdgData = reuseXdg ? reuseXdg.xdgData : join(root, "xdg-data");
  const xdgState = reuseXdg ? reuseXdg.xdgState : join(root, "xdg-state");
  const xdgCache = reuseXdg ? reuseXdg.xdgCache : join(root, "xdg-cache");
  for (const d of [ws, join(xdgConfig, "opencode"), xdgData, xdgState, xdgCache]) {
    mkdirSync(d, { recursive: true });
  }
  if (setupWorkspace) setupWorkspace(ws, root);

  let primaryTurn = 0;
  const primaryRequests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const isPrimary = Array.isArray(body.tools) && body.tools.length > 0;

    res.writeHead(200, { "content-type": "text/event-stream" });
    let events;
    if (!isPrimary) {
      events = [
        { type: "response.created", response: { id: "rt", model: body.model, status: "in_progress", output: [] } },
        {
          type: "response.output_item.done",
          output_index: 0,
          item: {
            type: "message",
            id: "mt",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "Test Title", annotations: [] }],
          },
        },
        {
          type: "response.completed",
          response: {
            id: "rt",
            model: body.model,
            status: "completed",
            output: [
              {
                type: "message",
                id: "mt",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: "Test Title", annotations: [] }],
              },
            ],
            usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
          },
        },
      ];
    } else {
      primaryRequests.push(body);
      const spec = scriptTurns[primaryTurn] ?? { text: "done" };
      primaryTurn += 1;
      if (spec.delayMs) await new Promise((r) => setTimeout(r, spec.delayMs));
      const respId = `resp_${primaryTurn}`;
      if (spec.customToolCall) {
        const item = {
          type: "custom_tool_call",
          id: `ctc_${primaryTurn}`,
          call_id: `call_${primaryTurn}`,
          name: spec.customToolCall.name,
          input: spec.customToolCall.input,
        };
        events = [
          { type: "response.created", response: { id: respId, model: body.model, status: "in_progress", output: [] } },
          { type: "response.output_item.done", output_index: 0, item },
          {
            type: "response.completed",
            response: {
              id: respId,
              model: body.model,
              status: "completed",
              output: [item],
              usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
            },
          },
        ];
      } else if (spec.toolCall) {
        const item = {
          type: "function_call",
          id: `fc_${primaryTurn}`,
          call_id: `call_${primaryTurn}`,
          name: spec.toolCall.name,
          arguments: JSON.stringify(spec.toolCall.args),
        };
        events = [
          { type: "response.created", response: { id: respId, model: body.model, status: "in_progress", output: [] } },
          { type: "response.output_item.done", output_index: 0, item },
          {
            type: "response.completed",
            response: {
              id: respId,
              model: body.model,
              status: "completed",
              output: [item],
              usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
            },
          },
        ];
      } else {
        const item = {
          type: "message",
          id: `msg_${primaryTurn}`,
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: spec.text ?? "done", annotations: [] }],
        };
        events = [
          { type: "response.created", response: { id: respId, model: body.model, status: "in_progress", output: [] } },
          { type: "response.output_item.done", output_index: 0, item },
          {
            type: "response.completed",
            response: {
              id: respId,
              model: body.model,
              status: "completed",
              output: [item],
              usage: { input_tokens: 120, output_tokens: 10, total_tokens: 130 },
            },
          },
        ];
      }
    }
    for (const ev of events) res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    res.end();
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;

  const ocCfg = {
    snapshots: false,
    update: "disable",
    share: "disabled",
    automations: false,
    plugins: [{ package: PLUGIN_DIR, options: pluginOptions }],
    tool_output: { max_lines: 50000, max_bytes: 200000 },
    providers: {
      openai: {
        settings: { baseURL: `http://127.0.0.1:${port}/v1`, transport: "http", timeout: 10000 },
        models: {
          "test-model": {
            name: "test-model",
            limit: { context: 128000, output: 4096 },
            ...(modelCapabilities ? { capabilities: modelCapabilities } : {}),
          },
        },
      },
    },
  };
  writeFileSync(join(xdgConfig, "opencode", "opencode.json"), JSON.stringify(ocCfg, null, 2));

  const child = spawn(
    OPENCODE_BIN,
    ["run", "--standalone", "--format", "json", "--auto", "--model", "openai/test-model", ...extraCliArgs, "run test"],
    {
      cwd: ws,
      env: {
        ...process.env,
        PWD: ws,
        OPENAI_API_KEY: "sk-test",
        XDG_CONFIG_HOME: xdgConfig,
        XDG_DATA_HOME: xdgData,
        XDG_STATE_HOME: xdgState,
        XDG_CACHE_HOME: xdgCache,
        OPENCODE_DISABLE_PROJECT_CONFIG: "true",
        OPENCODE_CONFIG_PROJECT_DISABLE: "true",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  const exitCode = await new Promise((r) => child.on("close", r));
  server.close();

  const events = stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);

  return {
    exitCode,
    stdout,
    stderr,
    events,
    primaryRequests,
    env: { root, ws, xdgConfig, xdgData, xdgState, xdgCache },
  };
}

test("opencode-repl-mode (mode=only): collapses all tools into codemode, leaves parallel_tool_calls unset, persists state, bridges tools & image()", { skip: !OPENCODE_BIN }, async () => {
  let run;
  try {
    run = await runOpenCodeWithMockServer({
      pluginOptions: { mode: "only", allowPackageInstall: false, excludeTools: ["websearch", "webfetch"] },
      setupWorkspace(ws, root) {
        writeFileSync(join(ws, "hello.txt"), "hello-from-workspace\n");
        writeFileSync(join(ws, "dot.png"), Buffer.from(PNG_1X1_BASE64, "base64"));
        const skillDir = join(root, "xdg-config", "opencode", "skills", "demo-skill");
        mkdirSync(skillDir, { recursive: true });
        writeFileSync(join(skillDir, "SKILL.md"), "---\nname: demo-skill\ndescription: Demo skill\n---\nDEMO_SKILL_BODY\n");
      },
      scriptTurns: [
        {
          toolCall: {
            name: "codemode",
            args: {
              code: `
                var persisted = await tools.read({ path: "hello.txt" });
                var skillOut = await tools.skill({ id: "demo-skill" });
                await tools.write({ path: "out.txt", content: "written-by-repl" });
                console.log("TURN1:" + persisted.includes("hello-from-workspace") + ":skill=" + String(skillOut).includes("DEMO_SKILL_BODY") + ":hasQ=" + ALL_TOOLS.some((t) => t.name === "question") + ":hasSub=" + ALL_TOOLS.some((t) => t.name === "subagent") + ":env=" + ("REPL_ENV" in process.env));
              `,
            },
          },
        },
        {
          toolCall: {
            name: "codemode",
            args: {
              code: `
                image("dot.png");
                console.log("TURN2:" + persisted.includes("hello-from-workspace"));
              `,
            },
          },
        },
        { text: "all verified" },
      ],
    });

    assert.equal(run.exitCode, 0, run.stderr);
    assert.equal(run.primaryRequests.length, 3);

    const firstReq = run.primaryRequests[0];
    const toolNames = firstReq.tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, ["codemode"]);
    assert.equal(firstReq.parallel_tool_calls, undefined);

    const codemodeTool = firstReq.tools.find((t) => t.name === "codemode");
    const params = codemodeTool?.parameters ?? codemodeTool?.function?.parameters;
    assert.deepEqual(params.required, ["code"]);
    assert.equal(params.properties.code.type, "string");
    assert.match(params.properties.code.description, /persistent Bun REPL/);
    assert.equal(params.properties.timeout.type, "number");
    assert.equal(params.properties.timeout.exclusiveMinimum, 0);
    assert.match(params.properties.timeout.description, /default 300/);

    // Built-in `# Code Mode` prompt block is stripped; our REPL prompt is present without $REPL_ENV guidance.
    const devText = firstReq.input.find((m) => m.role === "developer")?.content ?? "";
    assert.ok(!devText.includes("# Code Mode\n"));
    assert.ok(!devText.includes("No Code Mode tools are currently available."));
    assert.ok(devText.includes("Persistent Bun REPL"));
    assert.ok(!devText.includes("$REPL_ENV"));

    // Verify turn 1 & turn 2 tool outputs + nested write + bridged skill/question/subagent + image block on wire.
    assert.equal(readFileSync(join(run.env.ws, "out.txt"), "utf8"), "written-by-repl");
    const turn2Input = JSON.stringify(run.primaryRequests[1].input);
    assert.ok(turn2Input.includes("TURN1:true:skill=true:hasQ=true:hasSub=true:env=false"));

    const turn3Input = JSON.stringify(run.primaryRequests[2].input);
    assert.ok(turn3Input.includes("TURN2:true"));
    assert.ok(turn3Input.includes("input_image") || turn3Input.includes("data:image/png;base64,"));

    // Now test session resume (`--continue`): new OpenCode process detects prior `codemode` history and injects reset notice!
    const resumed = await runOpenCodeWithMockServer({
      reuseXdg: run.env,
      pluginOptions: { mode: "only", allowPackageInstall: false, excludeTools: ["websearch", "webfetch"] },
      extraCliArgs: ["--continue"],
      scriptTurns: [{ text: "resumed ok" }],
    });
    assert.equal(resumed.exitCode, 0, resumed.stderr);
    assert.equal(resumed.primaryRequests.length, 1);
    const resumedInputs = resumed.primaryRequests[0].input;
    const noticeIdx = resumedInputs.findIndex(
      (m) => m.role === "user" && JSON.stringify(m.content).includes("[opencode-repl-mode] The persistent Bun REPL is fresh"),
    );
    const lastUserIdx = resumedInputs.map((m) => m.role).lastIndexOf("user");
    assert.ok(noticeIdx >= 0, "Expected one-shot reset notice on resumed session");
    assert.ok(noticeIdx < lastUserIdx, "Reset notice should appear before the new user message");
  } finally {
    if (run) rmSync(run.env.root, { recursive: true, force: true });
  }
});

test("opencode-repl-mode (mode=on + allowPackageInstall=true): keeps direct tools, suppresses execute, exposes $REPL_ENV", { skip: !OPENCODE_BIN }, async () => {
  let run;
  try {
    run = await runOpenCodeWithMockServer({
      pluginOptions: { mode: "on", allowPackageInstall: true, excludeTools: ["websearch", "webfetch"] },
      scriptTurns: [
        {
          toolCall: {
            name: "codemode",
            args: {
              code: 'console.log("ENV_OK:" + Boolean(process.env.REPL_ENV) + ":SHIM:" + (await Bun.file(process.env.REPL_ENV + "/bin/bun").exists()));',
            },
          },
        },
        { text: "on mode ok" },
      ],
    });

    assert.equal(run.exitCode, 0, run.stderr);
    const firstReq = run.primaryRequests[0];
    const toolNames = firstReq.tools.map((t) => t.name);
    assert.ok(toolNames.includes("codemode"));
    assert.ok(toolNames.includes("read"));
    assert.ok(toolNames.includes("shell"));
    assert.ok(!toolNames.includes("execute"));
    assert.ok(!toolNames.includes("websearch"));
    assert.equal(firstReq.parallel_tool_calls, undefined);

    const devText = firstReq.input.find((m) => m.role === "developer")?.content ?? "";
    assert.ok(devText.includes("$REPL_ENV"));

    const turn2Input = JSON.stringify(run.primaryRequests[1].input);
    assert.ok(turn2Input.includes("ENV_OK:true:SHIM:true"));
  } finally {
    if (run) rmSync(run.env.root, { recursive: true, force: true });
  }
});

test("opencode-repl-mode enforces per-cell timeout parameter and recovers with fresh REPL", { skip: !OPENCODE_BIN }, async () => {
  let run;
  try {
    run = await runOpenCodeWithMockServer({
      pluginOptions: { mode: "only", allowPackageInstall: false, excludeTools: ["websearch", "webfetch"] },
      scriptTurns: [
        {
          toolCall: {
            name: "codemode",
            args: {
              code: "var beforeTimeout = 1; while (true) {}",
              timeout: 0.25,
            },
          },
        },
        {
          toolCall: {
            name: "codemode",
            args: {
              code: 'console.log("AFTER_TIMEOUT:" + typeof beforeTimeout);',
            },
          },
        },
        { text: "recovered ok" },
      ],
    });

    assert.equal(run.exitCode, 0, run.stderr);
    assert.equal(run.primaryRequests.length, 3);
    const turn2Input = JSON.stringify(run.primaryRequests[1].input);
    assert.match(turn2Input, /timed out/i);
    assert.match(turn2Input, /REPL state reset/);
    const turn3Input = JSON.stringify(run.primaryRequests[2].input);
    assert.ok(turn3Input.includes("AFTER_TIMEOUT:undefined"));
  } finally {
    if (run) rmSync(run.env.root, { recursive: true, force: true });
  }
});

test("opencode-repl-mode toolProtocol: json by default; freeform only where the model catalog allows it", { skip: !OPENCODE_BIN }, async () => {
  const FREEFORM_MODEL = { freeform: ["text", "lark", "regex"] };
  async function firstCodemodeTool(pluginOptions, modelCapabilities) {
    const run = await runOpenCodeWithMockServer({ pluginOptions, modelCapabilities, scriptTurns: [{ text: "ok" }] });
    try {
      assert.equal(run.exitCode, 0, run.stderr);
      return run.primaryRequests[0].tools.find((t) => t.name === "codemode");
    } finally {
      rmSync(run.env.root, { recursive: true, force: true });
    }
  }
  // Default stays JSON even when the model supports freeform.
  assert.equal((await firstCodemodeTool({}, FREEFORM_MODEL))?.type, "function");
  // Opting in without catalog support falls back to JSON; the plugin does not override model capabilities.
  assert.equal((await firstCodemodeTool({ toolProtocol: "freeform" }))?.type, "function");

  let run;
  try {
    run = await runOpenCodeWithMockServer({
      pluginOptions: { toolProtocol: "freeform" },
      modelCapabilities: FREEFORM_MODEL,
      scriptTurns: [
        { customToolCall: { name: "codemode", input: '// @options: {"timeout": 15}\nvar ff = "it\'s"; console.log("FREEFORM_OK:" + ff);' } },
        { customToolCall: { name: "codemode", input: 'console.log("FREEFORM_PERSIST:" + ff);' } },
        { text: "freeform ok" },
      ],
    });
    assert.equal(run.exitCode, 0, run.stderr);
    const cmTool = run.primaryRequests[0].tools.find((t) => t.name === "codemode");
    assert.equal(cmTool?.type, "custom");
    assert.match(cmTool?.description ?? "", /\/\/ @options:/);
    const turn2Input = JSON.stringify(run.primaryRequests[1].input);
    assert.ok(turn2Input.includes("custom_tool_call_output"));
    assert.ok(turn2Input.includes("FREEFORM_OK:it's"));
    assert.ok(JSON.stringify(run.primaryRequests[2].input).includes("FREEFORM_PERSIST:it's"));
  } finally {
    if (run) rmSync(run.env.root, { recursive: true, force: true });
  }
});

test("opencode-repl-mode defaults to mode=pure, which removes built-in file/shell tools from tools.*", { skip: !OPENCODE_BIN }, async () => {
  let run;
  try {
    run = await runOpenCodeWithMockServer({
      pluginOptions: {},
      scriptTurns: [
        {
          toolCall: {
            name: "codemode",
            args: {
              code: 'var names = ALL_TOOLS.map((t) => t.id); console.log("PURE:" + ["read","edit","patch","write","shell","grep","glob"].filter((n) => names.includes(n)).length + ":web=" + names.includes("webfetch") + ":skill=" + names.includes("skill"));',
            },
          },
        },
        { text: "pure ok" },
      ],
    });
    assert.equal(run.exitCode, 0, run.stderr);
    assert.deepEqual(run.primaryRequests[0].tools.map((t) => t.name), ["codemode"]);
    const cmTool = run.primaryRequests[0].tools[0];
    const description = cmTool.description ?? cmTool.function?.description ?? "";
    assert.doesNotMatch(description, /tools\.read\b/);
    const devText = run.primaryRequests[0].input.find((m) => m.role === "developer")?.content ?? "";
    assert.ok(!devText.includes("Prefer `codemode` over chaining"));
    assert.ok(JSON.stringify(run.primaryRequests[1].input).includes("PURE:0:web=true:skill=true"));
  } finally {
    if (run) rmSync(run.env.root, { recursive: true, force: true });
  }
});

test("opencode-repl-mode reports an idle memory reset to the model instead of running the next cell", { skip: !OPENCODE_BIN }, async () => {
  // Bun's idle RSS depends on the workspace's ancestor directories, so size the limit from a sibling probe.
  const probeDir = mkdtempSync(join(tmpdir(), "oc-repl-plugin-e2e-"));
  const probe = new BunReplRuntime({ cwd: probeDir, bunBin: OPENCODE_BIN, outputDir: join(probeDir, "out"), maxMemoryMiB: 1 << 20 });
  const idleMiB = Math.ceil(Number((await probe.execute("console.log(process.memoryUsage().rss)")).content) / 1024 ** 2);
  await probe.close();
  rmSync(probeDir, { recursive: true, force: true });
  const limit = idleMiB + 96;
  let run;
  try {
    run = await runOpenCodeWithMockServer({
      pluginOptions: { maxMemoryMiB: limit },
      scriptTurns: [
        {
          toolCall: {
            name: "codemode",
            args: { code: 'var kept = 1; globalThis.leak = []; setTimeout(() => { for (let i = 0; i < 40; i++) leak.push(Buffer.alloc(8 * 1024 ** 2, 1)); }, 20); console.log("SCHEDULED");' },
          },
        },
        { delayMs: 3000, toolCall: { name: "codemode", args: { code: 'console.log("SHOULD_NOT_RUN");' } } },
        { toolCall: { name: "codemode", args: { code: 'console.log("FRESH:" + typeof kept);' } } },
        { text: "done" },
      ],
    });
    assert.equal(run.exitCode, 0, run.stderr);
    const outputs = run.primaryRequests[2].input.filter((item) => item.type === "function_call_output");
    const resetOutput = JSON.stringify(outputs.at(-1)?.output);
    assert.match(resetOutput, new RegExp(`REPL memory limit exceeded \\(\\d+ MiB RSS, limit ${limit} MiB\\)`));
    assert.match(resetOutput, /This cell was not executed/);
    assert.ok(!resetOutput.includes("SHOULD_NOT_RUN"));
    assert.ok(JSON.stringify(run.primaryRequests[3].input).includes("FRESH:undefined"));
  } finally {
    if (run) rmSync(run.env.root, { recursive: true, force: true });
  }
});
