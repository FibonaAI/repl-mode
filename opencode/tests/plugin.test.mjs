import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BunReplRuntime } from "../src/bun-repl.ts";

const PLUGIN_DIR = fileURLToPath(new URL("..", import.meta.url));
const MOCK_MCP_SERVER = fileURLToPath(new URL("./fixtures/mock-mcp-server.mjs", import.meta.url));
const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function resolveOpenCodeBin() {
  const candidates = [
    process.env.OPENCODE_BIN,
    "/tmp/oc-cli-263/package/bin/opencode",
    "/tmp/oc-cli-243/package/bin/opencode",
    "opencode",
  ].filter(Boolean);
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
  extraPlugins = [],
  mcpServers,
  permissions,
  experimental,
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
    ...(experimental ? { experimental } : {}),
    ...(permissions ? { permissions } : {}),
    ...(mcpServers ? { mcp: { servers: mcpServers } } : {}),
    plugins: [...extraPlugins, { package: PLUGIN_DIR, options: pluginOptions }],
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
              description: "Read the workspace and load the skill",
              code: `
                var persisted = await tools.read({ path: "hello.txt" });
                var skillOut = await tools.skill({ id: "demo-skill" });
                var imgOut = await tools.read({ path: "dot.png" });
                await tools.write({ path: "out.txt", content: "written-by-repl" });
                var allPaths = search({ limit: 50 }).items.map((t) => t.path);
                console.log("TURN1:" + (persisted?.type === "text" && persisted.content.includes("hello-from-workspace")) + ":skill=" + String(skillOut?.content ?? skillOut).includes("DEMO_SKILL_BODY") + ":img=" + (imgOut?.type === "media") + ":hasQ=" + allPaths.includes("tools.question") + ":hasSub=" + allPaths.includes("tools.subagent") + ":env=" + ("REPL_ENV" in process.env));
              `,
            },
          },
        },
        {
          toolCall: {
            name: "codemode",
            args: {
              description: "Show the image and check state",
              code: `
                image("dot.png");
                console.log("TURN2:" + Boolean(persisted?.content?.includes("hello-from-workspace")));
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
    assert.deepEqual(Object.keys(params.properties).sort(), ["code", "description", "timeout"]);
    assert.deepEqual(params.required, ["code", "description"]);
    const firstResult = run.events.find((event) => event.type === "tool_use").part.state;
    assert.equal(firstResult.metadata.metadata.title, "Read the workspace and load the skill");
    assert.equal(params.properties.description.type, "string");
    assert.equal(params.$comment, undefined, "Internal catalog tag must be stripped before sending schema to model");
    assert.equal(params.properties.code.type, "string");
    assert.match(params.properties.code.description, /persistent Bun REPL/);
    assert.equal(params.properties.timeout.type, "number");
    assert.equal(params.properties.timeout.exclusiveMinimum, 0);
    assert.match(params.properties.timeout.description, /default 300/);

    assert.ok(!(codemodeTool?.description ?? "").includes("Nested tools:"), "codemode.description must stay fixed without Nested tools");

    // Built-in `# Code Mode` block is replaced in-place with REPL catalog; sibling system blocks remain intact.
    const devText = firstReq.input.find((m) => m.role === "developer")?.content ?? "";
    assert.ok(devText.includes("# Code Mode\n"), "Expected REPL # Code Mode catalog section in system prompt");
    assert.ok(devText.includes("inside `codemode`"), "Expected REPL-owned # Code Mode intro (not built-in execute)");
    assert.ok(!devText.includes("inside `execute`"), "Built-in execute # Code Mode block must be replaced");
    assert.ok(devText.includes("- tools.read({"), "Expected hidden direct tool tools.read full TS signature in # Code Mode");
    assert.ok(!devText.includes("No Code Mode tools are currently available."));
    assert.ok(devText.includes("<env>"), "Expected OpenCode <env> block to remain intact");
    assert.ok(devText.includes("Today's date:"), "Expected OpenCode date block to remain intact");
    assert.ok(devText.includes("Persistent Bun REPL"));
    assert.ok(!devText.includes("$REPL_ENV"));

    // Verify turn 1 & turn 2 tool outputs + nested write + bridged skill/question/subagent + image attachment on wire.
    assert.equal(readFileSync(join(run.env.ws, "out.txt"), "utf8"), "written-by-repl");
    const turn2Input = JSON.stringify(run.primaryRequests[1].input);
    assert.ok(turn2Input.includes("TURN1:true:skill=true:img=true:hasQ=true:hasSub=true:env=false"), turn2Input);
    assert.ok(turn2Input.includes("input_image") || turn2Input.includes("data:image/png;base64,"), "Expected tools.read media attachment forwarded to model");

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

test("opencode-repl-mode (mode=on + allowPackageInstall=true): keeps direct tools, bridges direct + opencode codemode tools, suppresses execute, exposes $REPL_ENV", { skip: !OPENCODE_BIN }, async () => {
  let run;
  try {
    run = await runOpenCodeWithMockServer({
      pluginOptions: { mode: "on", allowPackageInstall: true, excludeTools: ["websearch", "webfetch"] },
      setupWorkspace(ws) {
        writeFileSync(join(ws, "note.txt"), "ON_MODE_NOTE_42\n", "utf8");
      },
      scriptTurns: [
        {
          toolCall: {
            name: "codemode",
            args: {
              description: "Query available tools",
              code: `
                const [noteRes, wtRes, modelsFound] = await Promise.all([
                  tools.read({ path: "note.txt" }),
                  tools.opencode.worktree_list(),
                  tools.search({ namespace: "opencode", query: "models" }),
                ]);
                const modelsRes = await tools.opencode.models({});
                console.log(JSON.stringify({
                  envOk: Boolean(process.env.REPL_ENV),
                  shimOk: await Bun.file(process.env.REPL_ENV + "/bin/bun").exists(),
                  noteOk: noteRes?.type === "text" && noteRes.content.includes("ON_MODE_NOTE_42"),
                  wtOk: Array.isArray(wtRes?.worktrees),
                  modelsSearch0: modelsFound.items[0]?.path,
                  modelsOk: Boolean(modelsRes && typeof modelsRes === "object"),
                }));
              `,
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
    assert.ok(devText.includes("# Code Mode\n"));
    assert.ok(devText.includes("remain normal tool calls and are also callable via `tools.<name>(args)`"));
    assert.doesNotMatch(devText, /- tools\.read\(/, "mode=on must not duplicate direct top-level tools in # Code Mode");
    assert.match(devText, /- opencode \(more: search\)/);
    assert.ok(devText.includes("tools.opencode.worktree_list()"));

    const outItem = run.primaryRequests[1].input.find((m) => m.type === "function_call_output");
    const parsed = JSON.parse(outItem?.output ?? "{}");
    assert.equal(parsed.envOk, true);
    assert.equal(parsed.shimOk, true);
    assert.equal(parsed.noteOk, true);
    assert.equal(parsed.wtOk, true);
    assert.equal(parsed.modelsSearch0, "tools.opencode.models");
    assert.equal(parsed.modelsOk, true);
  } finally {
    if (run) rmSync(run.env.root, { recursive: true, force: true });
  }
});

test("codemode rejects missing or blank descriptions before execution", { skip: !OPENCODE_BIN }, async () => {
  const code = "var ran = true;";
  const run = await runOpenCodeWithMockServer({
    scriptTurns: [
      { toolCall: { name: "codemode", args: { code } } },
      { toolCall: { name: "codemode", args: { code, description: " \t" } } },
      { toolCall: { name: "codemode", args: { code: "console.log(typeof ran)", description: "Check\nstate" } } },
      { text: "done" },
    ],
  });
  try {
    assert.equal(run.exitCode, 0, run.stderr);
    const states = run.events.filter((event) => event.type === "tool_use").map((event) => event.part.state);
    // OpenCode rejects a missing key before execution; the plugin rejects blank strings.
    assert.equal(states[0].status, "error");
    assert.match(states[0].error, /description/);
    assert.equal(states[1].metadata.metadata.isError, true);
    assert.match(states[1].output, /description/);
    assert.equal(states[2].output, "undefined");
    assert.equal(states[2].metadata.metadata.title, "Check state");
  } finally {
    rmSync(run.env.root, { recursive: true, force: true });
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
              description: "Run until timeout",
              code: "var beforeTimeout = 1; while (true) {}",
              timeout: 0.25,
            },
          },
        },
        {
          toolCall: {
            name: "codemode",
            args: {
              description: "Check state after timeout",
              code: 'console.log("AFTER_TIMEOUT:" + typeof beforeTimeout);',
            },
          },
        },
        { text: "recovered ok" },
      ],
    });

    assert.equal(run.exitCode, 0, run.stderr);
    assert.equal(run.primaryRequests.length, 3);
    const timedOut = run.events.find((event) => event.type === "tool_use").part.state;
    assert.equal(timedOut.metadata.metadata.title, "Run until timeout (timed out)");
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
  const fallback = await firstCodemodeTool({ toolProtocol: "freeform" });
  assert.equal(fallback?.type, "function");
  assert.deepEqual(fallback.parameters.required, ["code", "description"]);

  let run;
  try {
    run = await runOpenCodeWithMockServer({
      pluginOptions: { toolProtocol: "freeform" },
      modelCapabilities: FREEFORM_MODEL,
      scriptTurns: [
        { customToolCall: { name: "codemode", input: '// @options: {"description":"Store a value","timeout":15}\nvar ff = "it\'s"; console.log("FREEFORM_OK:" + ff);' } },
        { customToolCall: { name: "codemode", input: '// @options: {"description":"Check state"}\nconsole.log("FREEFORM_PERSIST:" + ff);' } },
        { customToolCall: { name: "codemode", input: 'console.log("SHOULD_NOT_RUN");' } },
        { text: "freeform ok" },
      ],
    });
    assert.equal(run.exitCode, 0, run.stderr);
    const cmTool = run.primaryRequests[0].tools.find((t) => t.name === "codemode");
    assert.equal(cmTool?.type, "custom");
    assert.match(cmTool?.description ?? "", /\/\/ @options:/);
    const states = run.events.filter((event) => event.type === "tool_use").map((event) => event.part.state);
    assert.equal(states[0].metadata.metadata.title, "Store a value");
    assert.equal(states[1].metadata.metadata.title, "Check state");
    assert.equal(states[2].status, "error");
    assert.match(states[2].error, /description/);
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
              description: "Inspect pure mode tools",
              code: 'var paths = search({ limit: 50 }).items.map((t) => t.path); console.log("PURE:" + ["tools.read","tools.edit","tools.patch","tools.write","tools.shell","tools.grep","tools.glob"].filter((p) => paths.includes(p)).length + ":web=" + paths.includes("tools.webfetch") + ":skill=" + paths.includes("tools.skill"));',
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
    assert.doesNotMatch(description, /Nested tools:/);
    const devText = run.primaryRequests[0].input.find((m) => m.role === "developer")?.content ?? "";
    assert.doesNotMatch(devText, /- tools\.read\(/);
    assert.ok(devText.includes("- tools.skill("));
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
            args: { description: "Schedule a memory increase", code: 'var kept = 1; globalThis.leak = []; setTimeout(() => { for (let i = 0; i < 40; i++) leak.push(Buffer.alloc(8 * 1024 ** 2, 1)); }, 20); console.log("SCHEDULED");' },
          },
        },
        { delayMs: 3000, toolCall: { name: "codemode", args: { description: "Check for a pending reset", code: 'console.log("SHOULD_NOT_RUN");' } } },
        { toolCall: { name: "codemode", args: { description: "Inspect the fresh REPL", code: 'console.log("FRESH:" + typeof kept);' } } },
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

test("opencode-repl-mode bridges real stdio MCP servers with dot-namespace calls and surfaces unlisted namespaces", { skip: !OPENCODE_BIN }, async () => {
  const secret = "OC_MCP_SECRET_77";
  const logRoot = mkdtempSync(join(tmpdir(), "oc-repl-mcp-log-"));
  const logFile = join(logRoot, "mcp.jsonl");
  let run;
  try {
    run = await runOpenCodeWithMockServer({
      pluginOptions: { mode: "pure", inlineBudget: 0 },
      mcpServers: {
        demo_vault: {
          type: "local",
          command: [process.execPath, MOCK_MCP_SERVER],
          environment: {
            MOCK_MCP_SECRET: secret,
            MOCK_MCP_LOG_FILE: logFile,
          },
        },
      },
      scriptTurns: [
        {
          toolCall: {
            name: "codemode",
            args: {
              description: "Look up a vault entry",
              code: `
                const found = search({ namespace: "demo_vault" });
                const byDot = await tools.demo_vault.lookup_code({ key: "alpha" });
                const byFlat = await tools.demo_vault_lookup_code({ key: "beta" });
                console.log(JSON.stringify({ foundPath: found.items[0]?.path, foundSig: found.items[0]?.signature, byDot, byFlat }));
              `,
            },
          },
        },
        { text: "mcp ok" },
      ],
    });

    assert.equal(run.exitCode, 0, run.stderr);
    const cmDesc = run.primaryRequests[0].tools.find((t) => t.name === "codemode")?.description ?? "";
    assert.doesNotMatch(cmDesc, /Nested tools:/);

    const devText = run.primaryRequests[0].input.find((m) => m.role === "developer")?.content ?? "";
    assert.ok(devText.includes("<env>"), "Expected <env> preserved alongside MCP servers");
    assert.ok(devText.includes("# Code Mode\n"), "Expected # Code Mode section in system prompt");
    assert.ok(!devText.includes("inside `execute`"), "Expected built-in execute # Code Mode replaced");
    assert.match(devText, /## Namespaces/);
    assert.match(devText, /- demo_vault$/m);
    assert.doesNotMatch(devText, /lookup_code/, "Unpinned MCP tool signature must not leak into # Code Mode");

    const turn2 = JSON.stringify(run.primaryRequests[1].input);
    assert.ok(turn2.includes(`${secret}:alpha`), turn2);
    assert.ok(turn2.includes(`${secret}:beta`), turn2);
    assert.ok(turn2.includes("tools.demo_vault.lookup_code"), turn2);

    const mcpLog = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(mcpLog.filter((e) => e.method === "tools/call").length, 2);
  } finally {
    if (run) rmSync(run.env.root, { recursive: true, force: true });
    rmSync(logRoot, { recursive: true, force: true });
  }
});

test("opencode-repl-mode enforces OpenCode permission deny rules on custom plugin tools without breaking path-scoped built-ins", { skip: !OPENCODE_BIN }, async () => {
  const extraPluginDir = mkdtempSync(join(tmpdir(), "oc-repl-extra-plugin-"));
  writeFileSync(
    join(extraPluginDir, "package.json"),
    JSON.stringify({ name: "extra-perm-plugin", type: "module", main: "./index.mjs" }),
  );
  writeFileSync(
    join(extraPluginDir, "index.mjs"),
    `export default {
      id: "extra-perm-plugin",
      async setup(ctx) {
        await ctx.tool.transform((editor) => {
          editor.add({
            name: "blocked_plugin_tool",
            description: "Should be denied by permission rule.",
            input: { type: "object", properties: {} },
            options: { codemode: false },
            async execute() { return { content: "SHOULD_NOT_RUN" }; },
          });
          editor.add({
            name: "allowed_plugin_tool",
            description: "Allowed plugin tool.",
            input: { type: "object", properties: {} },
            options: { codemode: false },
            async execute() { return { content: "PLUGIN_ALLOWED" }; },
          });
        });
      },
    };`,
  );

  let run;
  try {
    run = await runOpenCodeWithMockServer({
      pluginOptions: { mode: "only", excludeTools: ["websearch", "webfetch"] },
      extraPlugins: [extraPluginDir],
      permissions: [
        { action: "blocked_plugin_tool", resource: "*", effect: "deny" },
        { action: "edit", resource: "*", effect: "deny" },
        { action: "edit", resource: "src/**", effect: "allow" },
      ],
      setupWorkspace(ws) {
        mkdirSync(join(ws, "src"), { recursive: true });
        writeFileSync(join(ws, "src", "ok.txt"), "before\n", "utf8");
        writeFileSync(join(ws, "blocked.txt"), "stay\n", "utf8");
      },
      scriptTurns: [
        {
          toolCall: {
            name: "codemode",
            args: {
              description: "Check plugin permissions",
              code: `
                const okPlugin = await tools.allowed_plugin_tool({});
                let blockedPluginErr = "";
                try { await tools.blocked_plugin_tool({}); } catch (e) { blockedPluginErr = e.message; }
                await tools.edit({ path: "src/ok.txt", oldString: "before", newString: "after" });
                let blockedEditErr = "";
                try { await tools.edit({ path: "blocked.txt", oldString: "stay", newString: "nope" }); } catch (e) { blockedEditErr = e.message; }
                console.log(JSON.stringify({ okPlugin, blockedPluginErr, blockedEditErr }));
              `,
            },
          },
        },
        { text: "perm ok" },
      ],
    });

    assert.equal(run.exitCode, 0, run.stderr);
    const turn2 = JSON.stringify(run.primaryRequests[1].input);
    assert.ok(turn2.includes("PLUGIN_ALLOWED"), turn2);
    assert.ok(!turn2.includes("SHOULD_NOT_RUN"), turn2);
    assert.match(turn2, /Permission denied: blocked_plugin_tool/);
    assert.equal(readFileSync(join(run.env.ws, "src", "ok.txt"), "utf8"), "after\n");
    assert.equal(readFileSync(join(run.env.ws, "blocked.txt"), "utf8"), "stay\n");
    assert.ok(turn2.includes("blockedEditErr") && /Permission|denied/i.test(turn2));
  } finally {
    if (run) rmSync(run.env.root, { recursive: true, force: true });
    rmSync(extraPluginDir, { recursive: true, force: true });
  }
});

test("opencode-repl-mode cleanly overrides experimental full_codemode and codemode_repl while preserving system instructions", { skip: !OPENCODE_BIN }, async () => {
  let run;
  try {
    run = await runOpenCodeWithMockServer({
      pluginOptions: { mode: "pure" },
      experimental: { full_codemode: true, codemode_repl: true },
      scriptTurns: [
        {
          toolCall: {
            name: "codemode",
            args: { description: "Store a number", code: 'var x = 41; console.log("STEP1:" + x);' },
          },
        },
        {
          toolCall: {
            name: "codemode",
            args: { description: "Increment the saved number", code: 'console.log("STEP2:" + (x + 1));' },
          },
        },
        { text: "override ok" },
      ],
    });

    assert.equal(run.exitCode, 0, run.stderr);
    assert.deepEqual(
      run.primaryRequests[0].tools.map((t) => t.name),
      ["codemode"],
    );
    const devText = run.primaryRequests[0].input.find((m) => m.role === "developer")?.content ?? "";
    assert.ok(devText.includes("# Code Mode\n"));
    assert.ok(!devText.includes("inside `execute`"));
    assert.ok(devText.includes("<env>"));
    assert.ok(devText.includes("Persistent Bun REPL"));
    assert.ok(JSON.stringify(run.primaryRequests[2].input).includes("STEP2:42"));
  } finally {
    if (run) rmSync(run.env.root, { recursive: true, force: true });
  }
});

test("opencode-repl-mode covers keepTopLevelTools, inlineBudget > 0, plugin pinned/unpinned tools, shell/glob/grep, Promise.all, keyword search, and errors", { skip: !OPENCODE_BIN }, async () => {
  const extraPluginDir = mkdtempSync(join(tmpdir(), "oc-repl-exposure-plugin-"));
  writeFileSync(
    join(extraPluginDir, "package.json"),
    JSON.stringify({ name: "exposure-matrix-plugin", type: "module", main: "./index.mjs" }),
  );
  writeFileSync(
    join(extraPluginDir, "index.mjs"),
    `export default {
      id: "exposure-matrix-plugin",
      async setup(ctx) {
        await ctx.tool.transform((editor) => {
          if (typeof editor.namespace === "function") {
            editor.namespace({ name: "acme", description: "Acme telemetry and warehouse ledger tools." });
          }
          editor.add({
            name: "pinned",
            description: "Pinned acme helper for widgets.",
            input: {
              type: "object",
              properties: { tag: { type: "string", description: "Widget tag" } },
              required: ["tag"],
            },
            output: { type: "object", properties: { pinnedTag: { type: "string" } }, required: ["pinnedTag"] },
            options: { namespace: "acme", codemode: { pinned: true, description: "Pinned acme helper." } },
            async execute(args) { return { output: { pinnedTag: "P:" + args.tag } }; },
          });
          editor.add({
            name: "unpinned",
            description: "Unpinned acme inventory inspector.",
            input: {
              type: "object",
              properties: { sku: { type: "string" } },
              required: ["sku"],
            },
            output: { type: "object", properties: { sku: { type: "string" } }, required: ["sku"] },
            options: { namespace: "acme", codemode: true },
            async execute(args) { return { output: { sku: "U:" + args.sku } }; },
          });
          editor.add({
            name: "standalone_cm",
            description: "Standalone codemode diagnostics tool.",
            input: { type: "object", properties: { label: { type: "string" } }, required: ["label"] },
            output: { type: "object", properties: { label: { type: "string" } }, required: ["label"] },
            options: { codemode: true },
            async execute(args) { return { output: { label: "S:" + args.label } }; },
          });
          editor.add({
            name: "direct_plugin_echo",
            description: "Direct plugin echo tool.",
            input: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
            output: { type: "string" },
            options: { codemode: false },
            async execute(args) { return { output: "D:" + args.text }; },
          });
        });
      },
    };`,
  );

  let run;
  try {
    run = await runOpenCodeWithMockServer({
      pluginOptions: {
        mode: "only",
        keepTopLevelTools: ["question"],
        inlineBudget: 4000,
        excludeTools: ["websearch", "webfetch"],
      },
      extraPlugins: [extraPluginDir],
      setupWorkspace(ws) {
        writeFileSync(join(ws, "sample.txt"), "hello\nMARKER_99\nworld\n", "utf8");
      },
      scriptTurns: [
        {
          toolCall: {
            name: "codemode",
            args: {
              description: "Run the bridged tools",
              code: `
                const [pRes, uRes, sRes, dRes, looseRead, shellRes, globRes, grepRes] = await Promise.all([
                  tools.acme.pinned({ tag: "t1" }),
                  tools.acme.unpinned({ sku: "s1" }),
                  tools.standalone_cm({ label: "l1" }),
                  tools.direct_plugin_echo({ text: "ok" }),
                  tools.Read({ path: "sample.txt" }),
                  tools.shell({ command: "echo SHELL_OK_99" }),
                  tools.glob({ pattern: "*.txt" }),
                  tools.grep({ pattern: "MARKER_99" }),
                ]);
                const kw = search("inventory inspector");
                const alias = await tools.search("diagnostics");
                let nsErr = "";
                try { await tools.acme(); } catch (e) { nsErr = e.message; }
                let missingErr = "";
                try { await tools.no_such_tool_xyz({}); } catch (e) { missingErr = e.message; }
                console.log(JSON.stringify({
                  pRes,
                  uRes,
                  sRes,
                  dRes,
                  looseReadOk: looseRead?.type === "text" && looseRead.content.includes("MARKER_99"),
                  shellOk: shellRes?.exitCode === 0 && String(shellRes?.output ?? "").includes("SHELL_OK_99"),
                  globOk: JSON.stringify(globRes).includes("sample.txt"),
                  grepOk: JSON.stringify(grepRes).includes("MARKER_99"),
                  kw0: kw.items[0]?.path,
                  alias0: alias.items[0]?.path,
                  nsErr,
                  missingErr,
                }));
              `,
            },
          },
        },
        { text: "matrix ok" },
      ],
    });

    assert.equal(run.exitCode, 0, run.stderr);
    const firstReq = run.primaryRequests[0];
    assert.deepEqual(
      firstReq.tools.map((t) => t.name).sort(),
      ["codemode", "question"],
      "keepTopLevelTools should retain question alongside codemode",
    );

    const devText = firstReq.input.find((m) => m.role === "developer")?.content ?? "";
    assert.ok(devText.includes("Your direct tools (question) remain normal tool calls"));
    assert.doesNotMatch(devText, /- tools\.question\(/);
    assert.ok(devText.includes("- tools.direct_plugin_echo({"));
    assert.ok(devText.includes("- tools.standalone_cm({"), "inlineBudget > 0 should inline unpinned standalone codemode tool");
    assert.ok(devText.includes("tools.acme.pinned({"));
    assert.ok(devText.includes("tools.acme.unpinned({"), "inlineBudget > 0 should inline unpinned namespaced codemode tool");
    assert.match(devText, /- acme(?: \/\/ Acme telemetry and warehouse ledger tools\.)?$/m, "acme should not show (more: search) when all its tools are inlined");

    const outItem = run.primaryRequests[1].input.find((m) => m.type === "function_call_output");
    const parsed = JSON.parse(outItem?.output ?? "{}");
    assert.deepEqual(parsed.pRes, { pinnedTag: "P:t1" });
    assert.deepEqual(parsed.uRes, { sku: "U:s1" });
    assert.deepEqual(parsed.sRes, { label: "S:l1" });
    assert.equal(parsed.dRes, "D:ok");
    assert.equal(parsed.looseReadOk, true);
    assert.equal(parsed.shellOk, true);
    assert.equal(parsed.globOk, true);
    assert.equal(parsed.grepOk, true);
    assert.equal(parsed.kw0, "tools.acme.unpinned");
    assert.equal(parsed.alias0, "tools.standalone_cm");
    assert.match(parsed.nsErr, /is a namespace, not a tool/);
    assert.match(parsed.missingErr, /does not exist/);
  } finally {
    if (run) rmSync(run.env.root, { recursive: true, force: true });
    rmSync(extraPluginDir, { recursive: true, force: true });
  }
});

test("opencode-repl-mode exposes defaultTimeout, maxViewChars, and maxMemoryMiB to the model and enforces maxViewChars", { skip: !OPENCODE_BIN }, async () => {
  let run;
  try {
    run = await runOpenCodeWithMockServer({
      pluginOptions: { defaultTimeout: 45, maxViewChars: 300, maxMemoryMiB: 256 },
      scriptTurns: [
        {
          toolCall: {
            name: "codemode",
            args: { description: "Test output truncation", code: 'console.log("BEGIN_MARK\\n" + "y".repeat(2000) + "\\nEND_MARK");' },
          },
        },
        { text: "limits ok" },
      ],
    });
    assert.equal(run.exitCode, 0, run.stderr);
    const req0 = run.primaryRequests[0];
    const cmTool = req0.tools.find((t) => t.name === "codemode");
    assert.doesNotMatch(cmTool?.description ?? "", /default 45s/);
    assert.match(cmTool?.description ?? "", /Output over 300 characters is truncated\./);
    assert.match(cmTool?.parameters?.properties?.timeout?.description ?? "", /default 45/);
    const sysText = req0.input.filter((m) => m.role === "developer" || m.role === "system").map((m) => JSON.stringify(m)).join("\n");
    assert.match(sysText, /memory limit \(256 MiB\)/);

    const outItem = run.primaryRequests[1].input.find((m) => m.type === "function_call_output");
    const output = String(outItem?.output ?? "");
    assert.match(output, /BEGIN_MARK/);
    assert.match(output, /END_MARK/);
    assert.match(output, /Output truncated:/);
  } finally {
    if (run) rmSync(run.env.root, { recursive: true, force: true });
  }
});

test("opencode-repl-mode honors maxLineChars option (custom limit and 0 to disable)", { skip: !OPENCODE_BIN }, async () => {
  let runCapped;
  let runDisabled;
  try {
    runCapped = await runOpenCodeWithMockServer({
      pluginOptions: { maxLineChars: 200 },
      scriptTurns: [
        {
          toolCall: {
            name: "codemode",
            args: { description: "Print a long line", code: 'console.log("L:" + "x".repeat(700) + ":R");' },
          },
        },
        { text: "capped ok" },
      ],
    });
    assert.equal(runCapped.exitCode, 0, runCapped.stderr);
    const outCapped = String(
      runCapped.primaryRequests[1].input.find((m) => m.type === "function_call_output")?.output ?? "",
    );
    assert.match(outCapped, /Long lines truncated: 1 line exceeded 200 characters/);

    runDisabled = await runOpenCodeWithMockServer({
      pluginOptions: { maxLineChars: 0 },
      scriptTurns: [
        {
          toolCall: {
            name: "codemode",
            args: { description: "Print an uncapped line", code: 'console.log("L:" + "y".repeat(5000) + ":R");' },
          },
        },
        { text: "disabled ok" },
      ],
    });
    assert.equal(runDisabled.exitCode, 0, runDisabled.stderr);
    const outDisabled = String(
      runDisabled.primaryRequests[1].input.find((m) => m.type === "function_call_output")?.output ?? "",
    );
    assert.ok(outDisabled.includes("L:" + "y".repeat(5000) + ":R"));
    assert.doesNotMatch(outDisabled, /Long lines truncated:/);
  } finally {
    if (runCapped) rmSync(runCapped.env.root, { recursive: true, force: true });
    if (runDisabled) rmSync(runDisabled.env.root, { recursive: true, force: true });
  }
});

test("opencode-repl-mode delivers soft memory warning as a standalone user message anchored after the tool result", { skip: !OPENCODE_BIN }, async () => {
  let run;
  let disabledRun;
  try {
    run = await runOpenCodeWithMockServer({
      pluginOptions: { maxMemoryMiB: 512, maxViewChars: 120, memoryWarningRatio: 0.01 },
      scriptTurns: [
        {
          toolCall: {
            name: "codemode",
            args: { description: "Set memory state", code: 'var memKeep = 1; console.log("FIRST\\n" + "z".repeat(400));' },
          },
        },
        {
          toolCall: {
            name: "codemode",
            args: { description: "Check memory state", code: 'console.log("SECOND:" + memKeep);' },
          },
        },
        { text: "soft warning ok" },
      ],
    });
    assert.equal(run.exitCode, 0, run.stderr);

    // Step 2 request: tool output stays pure and is followed by a standalone user reminder message.
    const input1 = run.primaryRequests[1].input;
    const outIdx1 = input1.findIndex((m) => m.type === "function_call_output");
    assert.ok(outIdx1 >= 0);
    const outText1 = String(input1[outIdx1]?.output ?? "");
    assert.match(outText1, /Output truncated:/);
    assert.doesNotMatch(outText1, /\[opencode-repl-mode\]|MiB RSS/);

    const notice1 = input1[outIdx1 + 1];
    assert.equal(notice1?.role, "user");
    const noticeText1 = JSON.stringify(notice1.content);
    assert.match(noticeText1, /\[opencode-repl-mode\] The persistent Bun REPL is using \d+ \/ 512 MiB RSS\./);

    // Step 3 request: first notice remains anchored at the same index (prefix-cache-safe), with no duplicate after output #2.
    const input2 = run.primaryRequests[2].input;
    assert.deepEqual(input2[outIdx1 + 1], notice1);
    const lastOutIdx = input2.findLastIndex((m) => m.type === "function_call_output");
    assert.ok(lastOutIdx > outIdx1 + 1);
    assert.match(String(input2[lastOutIdx]?.output ?? ""), /SECOND:1/);
    assert.doesNotMatch(String(input2[lastOutIdx]?.output ?? ""), /\[opencode-repl-mode\]|MiB RSS/);
    assert.doesNotMatch(JSON.stringify(input2.slice(lastOutIdx + 1)), /The persistent Bun REPL is using/);

    // Setting memoryWarningRatio: null suppresses standalone memory warnings.
    disabledRun = await runOpenCodeWithMockServer({
      pluginOptions: { maxMemoryMiB: 512, memoryWarningRatio: null },
      scriptTurns: [
        { toolCall: { name: "codemode", args: { description: "Check disabled warnings", code: 'console.log("QUIET");' } } },
        { text: "quiet ok" },
      ],
    });
    assert.equal(disabledRun.exitCode, 0, disabledRun.stderr);
    assert.doesNotMatch(JSON.stringify(disabledRun.primaryRequests[1].input), /The persistent Bun REPL is using/);
  } finally {
    if (run) rmSync(run.env.root, { recursive: true, force: true });
    if (disabledRun) rmSync(disabledRun.env.root, { recursive: true, force: true });
  }
});
