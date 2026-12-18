#!/usr/bin/env node
/**
 * Opt-in automated live-API smoke runner for opencode-repl-mode.
 *
 * Drives the real `opencode` v2 CLI (`run --standalone --auto --format json`) against a real LLM API
 * in isolated temp workspaces with a real stdio MCP server fixture, verifying end-to-end:
 *   1. Multi-cell Bun REPL persistence & loose tools.* routing (mode=only)
 *   2. Direct top-level read + codemode BM25F keyword search on MCP + built-in opencode.worktree_list (mode=on)
 *   3. Real stdio MCP server unlisted-namespace discovery & dot-namespace call (mode=pure, inlineBudget=0)
 *
 * Usage:
 *   npm --prefix opencode run test:smoke -- --model openai/gpt-4.1-mini
 *   OPENCODE_BIN=/path/to/opencode node opencode/scripts/smoke-live.mjs --model openai/gpt-4.1-mini --parallel
 *
 * Environment variables:
 *   OPENCODE_BIN                  Path to OpenCode v2 binary (default: "opencode")
 *   OPENCODE_SMOKE_MODEL          Model ref "<provider>/<model>" passed to `opencode run --model`
 *   OPENCODE_SMOKE_BASE_URL       Optional OpenAI-compatible base URL override for the provider
 *   OPENCODE_SMOKE_API_KEY_ENV    Env var name holding the API key when using --base-url (default: "OPENAI_API_KEY")
 *   OPENCODE_SMOKE_FILTER         Substring filter on scenario names
 *   OPENCODE_SMOKE_TIMEOUT        Per-scenario timeout in seconds (default: 120)
 */

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN_DIR = resolve(fileURLToPath(new URL("..", import.meta.url)));
const MOCK_MCP_SERVER = resolve(fileURLToPath(new URL("../tests/fixtures/mock-mcp-server.mjs", import.meta.url)));

function printHelp() {
  console.log([
    "Usage: node opencode/scripts/smoke-live.mjs [options]",
    "",
    "Options:",
    "  --opencode-bin <path>    Path to OpenCode v2 binary (env: OPENCODE_BIN)",
    "  --model <provider/id>    Model ref for opencode run --model (env: OPENCODE_SMOKE_MODEL)",
    "  --base-url <url>         Override provider baseURL (env: OPENCODE_SMOKE_BASE_URL)",
    "  --api-key-env <var>      Env var for API key when overriding provider (default: \"OPENAI_API_KEY\")",
    "  --filter <substr>        Only run scenarios matching <substr> (env: OPENCODE_SMOKE_FILTER)",
    "  --timeout <sec>          Per-scenario timeout in seconds, default 120 (env: OPENCODE_SMOKE_TIMEOUT)",
    "  --parallel               Run selected scenarios concurrently",
    "  --keep-temp              Keep temporary workspaces on disk after the run",
    "  --list                   List available scenarios and exit",
    "  -h, --help               Show this help",
  ].join("\n"));
}

function parseArgs(argv) {
  const opts = {
    opencodeBin: process.env.OPENCODE_BIN || undefined,
    model: process.env.OPENCODE_SMOKE_MODEL || undefined,
    baseUrl: process.env.OPENCODE_SMOKE_BASE_URL || undefined,
    apiKeyEnv: process.env.OPENCODE_SMOKE_API_KEY_ENV || "OPENAI_API_KEY",
    filter: process.env.OPENCODE_SMOKE_FILTER || undefined,
    timeoutSec: Number(process.env.OPENCODE_SMOKE_TIMEOUT || "120") || 120,
    parallel: false,
    keepTemp: false,
    list: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error("Missing value for " + arg);
      return argv[++i];
    };
    if (arg === "-h" || arg === "--help") opts.help = true;
    else if (arg === "--list") opts.list = true;
    else if (arg === "--parallel") opts.parallel = true;
    else if (arg === "--keep-temp") opts.keepTemp = true;
    else if (arg === "--opencode-bin") opts.opencodeBin = next();
    else if (arg === "--model") opts.model = next();
    else if (arg === "--base-url") opts.baseUrl = next();
    else if (arg === "--api-key-env") opts.apiKeyEnv = next();
    else if (arg === "--filter") opts.filter = next();
    else if (arg === "--timeout") opts.timeoutSec = Number(next()) || 120;
    else throw new Error("Unknown argument: " + arg);
  }
  return opts;
}

function resolveOpenCodeBin(explicit) {
  const candidates = [
    explicit,
    "/tmp/oc-cli-263/package/bin/opencode",
    "/tmp/oc-cli-243/package/bin/opencode",
    "opencode",
  ].filter(Boolean);
  for (const bin of candidates) {
    const res = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 5000 });
    if (res.status === 0 && /opencode v2\./i.test(res.stdout + res.stderr)) {
      return { bin, version: (res.stdout + res.stderr).trim() };
    }
  }
  return null;
}

function randomToken(prefix) {
  return prefix + "_" + randomBytes(4).toString("hex").toUpperCase();
}

function readJsonl(filePath) {
  if (!existsSync(filePath)) return [];
  return readFileSync(filePath, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function assertOk(condition, message) {
  if (!condition) throw new Error(message);
}

function loadUserProviders() {
  const userCfgPath = join(homedir(), ".config", "opencode", "opencode.json");
  if (!existsSync(userCfgPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(userCfgPath, "utf8"));
    return parsed && typeof parsed.providers === "object" ? parsed.providers : {};
  } catch {
    return {};
  }
}

function runOpenCodeLive({ bin, opts, pluginOptions, prompt, mcpServers, setupWorkspace }) {
  const root = mkdtempSync(join(tmpdir(), "oc-repl-live-smoke-"));
  const ws = join(root, "ws");
  const xdgConfig = join(root, "xdg-config");
  const xdgData = join(root, "xdg-data");
  const xdgState = join(root, "xdg-state");
  const xdgCache = join(root, "xdg-cache");
  for (const d of [ws, join(xdgConfig, "opencode"), xdgData, xdgState, xdgCache]) {
    mkdirSync(d, { recursive: true });
  }

  const ctx = { root, ws };
  if (setupWorkspace) setupWorkspace(ctx);

  const providers = { ...loadUserProviders() };
  if (opts.baseUrl) {
    const slashIdx = (opts.model || "").indexOf("/");
    const providerId = slashIdx > 0 ? opts.model.slice(0, slashIdx) : "openai";
    const modelId = slashIdx > 0 ? opts.model.slice(slashIdx + 1) : opts.model || "gpt-4.1-mini";
    const apiKey = process.env[opts.apiKeyEnv];
    providers[providerId] = {
      ...(providers[providerId] || {}),
      settings: {
        ...(providers[providerId]?.settings || {}),
        baseURL: opts.baseUrl,
        transport: "http",
        ...(apiKey ? { apiKey } : {}),
      },
      models: {
        ...(providers[providerId]?.models || {}),
        [modelId]: {
          name: modelId,
          limit: { context: 128000, output: 8192 },
          ...(providers[providerId]?.models?.[modelId] || {}),
        },
      },
    };
  }

  const ocCfg = {
    snapshots: false,
    update: "disable",
    share: "disabled",
    automations: false,
    plugins: [{ package: PLUGIN_DIR, options: pluginOptions }],
    tool_output: { max_lines: 50000, max_bytes: 200000 },
    ...(Object.keys(providers).length > 0 ? { providers } : {}),
    ...(mcpServers ? { mcp: { servers: mcpServers } } : {}),
  };
  writeFileSync(join(xdgConfig, "opencode", "opencode.json"), JSON.stringify(ocCfg, null, 2), "utf8");

  const args = [
    "run",
    "--standalone",
    "--auto",
    "--format",
    "json",
    ...(opts.model ? ["--model", opts.model] : []),
    prompt,
  ];

  const startedAt = Date.now();
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(bin, args, {
      cwd: ws,
      env: {
        ...process.env,
        PWD: ws,
        XDG_CONFIG_HOME: xdgConfig,
        XDG_DATA_HOME: xdgData,
        XDG_STATE_HOME: xdgState,
        XDG_CACHE_HOME: xdgCache,
        OPENCODE_DISABLE_PROJECT_CONFIG: "true",
        OPENCODE_CONFIG_PROJECT_DISABLE: "true",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectRun(new Error("Timed out after " + opts.timeoutSec + "s.\nstderr:\n" + stderr.slice(-1500)));
    }, opts.timeoutSec * 1000);

    child.on("error", (err) => {
      clearTimeout(timer);
      rejectRun(err);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      const durationMs = Date.now() - startedAt;
      const events = [];
      for (const rawLine of stdout.split("\n")) {
        const line = rawLine.replace(/\r$/, "").trim();
        if (!line) continue;
        try {
          events.push(JSON.parse(line));
        } catch {
          /* ignore non-JSON diagnostic lines */
        }
      }

      const toolUses = events.filter((e) => e.type === "tool_use" && e.part?.tool === "codemode");
      const textParts = events
        .filter((e) => e.type === "text" && typeof e.part?.text === "string")
        .map((e) => e.part.text);
      const finalText = textParts.join("\n");
      const errors = events.filter((e) => e.type === "error");

      let inputTokens = 0;
      let outputTokens = 0;
      let totalCost = 0;
      for (const ev of events) {
        if (ev.type === "step_finish" && ev.part?.tokens) {
          inputTokens += ev.part.tokens.input ?? 0;
          outputTokens += ev.part.tokens.output ?? 0;
          totalCost += ev.part.cost ?? 0;
        }
      }

      resolveRun({
        code,
        durationMs,
        events,
        toolUses,
        finalText,
        errors,
        usage: { inputTokens, outputTokens, totalCost },
        stderr,
        ctx,
        cleanup: () => {
          if (!opts.keepTemp) rmSync(root, { recursive: true, force: true });
        },
      });
    });
  });
}

const SCENARIOS = [
  {
    name: "only-persistence-loose-tools",
    description: "mode=only: 2 sequential codemode cells verify Bun REPL persistence + loose tools.Read + file deletion",
    async run(bin, opts) {
      const token = randomToken("OC_FILE_TOK");
      let secretPath = "";
      const res = await runOpenCodeLive({
        bin,
        opts,
        pluginOptions: { mode: "only", excludeTools: ["websearch", "webfetch"] },
        setupWorkspace(ctx) {
          secretPath = join(ctx.ws, "secret.txt");
          writeFileSync(secretPath, token + "\n", "utf8");
        },
        prompt:
          "Do this in TWO separate sequential `codemode` tool calls (do NOT combine them into one call): " +
          "(1) First cell: call `const r = await tools.Read({ path: \"secret.txt\" })`, store the trimmed token text (from `r.content`) in top-level `var savedSecret`, store `process.pid` in `var savedPid`, delete `secret.txt` with `require(\"node:fs\").unlinkSync(\"secret.txt\")`, and `console.log(\"STEP1_OK\")`. " +
          "(2) Second cell (after the first returns): without reading any files, log `savedSecret` and `process.pid === savedPid`. " +
          "Finally reply in plain text containing `<savedSecret> SAME_PID=<true|false>`.",
      });

      try {
        assertOk(res.code === 0, "opencode exited with code " + res.code + ": " + res.stderr.trim());
        assertOk(res.errors.length === 0, "opencode emitted error event: " + JSON.stringify(res.errors[0]));
        assertOk(res.toolUses.length >= 2, "expected >=2 codemode calls, got " + res.toolUses.length);
        assertOk(!existsSync(secretPath), "secret.txt should have been deleted in cell 1");
        assertOk(
          res.finalText.includes(token),
          "final reply missing expected token " + token + ". Got: " + res.finalText.slice(0, 300),
        );
        assertOk(
          /SAME_PID\s*=\s*true/i.test(res.finalText),
          "final reply missing SAME_PID=true. Got: " + res.finalText.slice(0, 300),
        );
        return res;
      } finally {
        res.cleanup();
      }
    },
  },
  {
    name: "on-direct-and-codemode-search",
    description: "mode=on: direct top-level read tool + codemode BM25F keyword search on MCP + built-in opencode.worktree_list",
    async run(bin, opts) {
      const fileToken = randomToken("OC_DIRECT_TOK");
      const secret = randomToken("OC_ON_MCP");
      const logRoot = mkdtempSync(join(tmpdir(), "oc-repl-smoke-on-mcp-"));
      const logFile = join(logRoot, "mcp.jsonl");
      const res = await runOpenCodeLive({
        bin,
        opts,
        pluginOptions: { mode: "on", inlineBudget: 0, excludeTools: ["websearch", "webfetch"] },
        setupWorkspace(ctx) {
          writeFileSync(join(ctx.ws, "alpha.txt"), fileToken + "\n", "utf8");
        },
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
        prompt:
          "Do all three steps: " +
          "(1) Call the direct top-level `read` tool (NOT `codemode`) to read `alpha.txt`. " +
          "(2) Call `codemode` to: (a) find the vault lookup tool via keyword search `search(\"vault\")`, call it with `{ key: \"beta\" }`, and (b) call `await tools.opencode.worktree_list()` to get the count of `worktrees.length`, printing both values with `console.log`. " +
          "(3) Reply in plain text containing `<alpha_token> <vault_code> WORKTREES=<count>`.",
      });

      try {
        assertOk(res.code === 0, "opencode exited with code " + res.code + ": " + res.stderr.trim());
        assertOk(res.errors.length === 0, "opencode emitted error event: " + JSON.stringify(res.errors[0]));
        const directReadUsed = res.events.some((e) => e.type === "tool_use" && e.part?.tool === "read");
        assertOk(directReadUsed, "expected direct top-level read tool to be called in mode=on");
        assertOk(res.toolUses.length >= 1, "expected >=1 codemode call");
        const mcpLog = readJsonl(logFile);
        const call = mcpLog.find((e) => e.method === "tools/call");
        assertOk(call && call.params?.name === "lookup_code", "real MCP server never received lookup_code call");
        assertOk(
          res.finalText.includes(fileToken),
          "final reply missing file token " + fileToken + ". Got: " + res.finalText.slice(0, 300),
        );
        assertOk(
          res.finalText.includes(secret + ":beta"),
          "final reply missing " + secret + ":beta. Got: " + res.finalText.slice(0, 300),
        );
        assertOk(
          /WORKTREES\s*=\s*\d+/i.test(res.finalText),
          "final reply missing WORKTREES=<count>. Got: " + res.finalText.slice(0, 300),
        );
        return res;
      } finally {
        res.cleanup();
        if (!opts.keepTemp) rmSync(logRoot, { recursive: true, force: true });
      }
    },
  },
  {
    name: "pure-mcp-discovery-dot-namespace",
    description: "mode=pure, inlineBudget=0: real stdio MCP server unlisted namespace discovery + tools.demo_vault.lookup_code",
    async run(bin, opts) {
      const secret = randomToken("OC_MCP_TOK");
      const logRoot = mkdtempSync(join(tmpdir(), "oc-repl-smoke-mcp-"));
      const logFile = join(logRoot, "mcp.jsonl");
      const res = await runOpenCodeLive({
        bin,
        opts,
        pluginOptions: { mode: "pure", inlineBudget: 0, excludeTools: ["websearch", "webfetch"] },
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
        prompt:
          "You have an unlisted MCP namespace `demo_vault`. Use the `codemode` tool to inspect it with `search({ namespace: \"demo_vault\" })`, call its discovered tool via dot-namespace syntax for key `\"alpha\"`, and reply with the exact returned code.",
      });

      try {
        assertOk(res.code === 0, "opencode exited with code " + res.code + ": " + res.stderr.trim());
        assertOk(res.errors.length === 0, "opencode emitted error event: " + JSON.stringify(res.errors[0]));
        assertOk(res.toolUses.length >= 1, "expected >=1 codemode call");
        const mcpLog = readJsonl(logFile);
        const call = mcpLog.find((e) => e.method === "tools/call");
        assertOk(call && call.params?.name === "lookup_code", "real MCP server never received lookup_code call");
        assertOk(
          res.finalText.includes(secret + ":alpha"),
          "final reply missing " + secret + ":alpha. Got: " + res.finalText.slice(0, 300),
        );
        return res;
      } finally {
        res.cleanup();
        if (!opts.keepTemp) rmSync(logRoot, { recursive: true, force: true });
      }
    },
  },
];

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }
  if (opts.list) {
    for (const s of SCENARIOS) {
      console.log(s.name + "\t" + s.description);
    }
    return;
  }

  const found = resolveOpenCodeBin(opts.opencodeBin);
  if (!found) {
    console.error("OpenCode v2 CLI not found. Set OPENCODE_BIN or pass --opencode-bin.");
    process.exit(1);
  }

  const selected = opts.filter ? SCENARIOS.filter((s) => s.name.includes(opts.filter)) : SCENARIOS;
  if (selected.length === 0) {
    console.error("No scenarios matched filter: " + opts.filter);
    process.exit(1);
  }

  console.log("Running " + selected.length + " live API smoke scenario(s) with " + found.version);
  if (opts.model) console.log("Model: " + opts.model);
  console.log("");

  let passed = 0;
  let failed = 0;
  let totalInput = 0;
  let totalOutput = 0;
  let totalCost = 0;

  async function executeScenario(scenario) {
    const t0 = Date.now();
    if (!opts.parallel) process.stdout.write("[RUN ] " + scenario.name + " ... ");
    try {
      const res = await scenario.run(found.bin, opts);
      passed += 1;
      totalInput += res.usage.inputTokens;
      totalOutput += res.usage.outputTokens;
      totalCost += res.usage.totalCost;
      const sec = (res.durationMs / 1000).toFixed(1);
      const costStr = res.usage.totalCost > 0 ? ", $" + res.usage.totalCost.toFixed(4) : "";
      const line =
        "PASS (" +
        sec +
        "s, cells=" +
        res.toolUses.length +
        ", tok=" +
        res.usage.inputTokens +
        "/" +
        res.usage.outputTokens +
        costStr +
        ")";
      console.log(opts.parallel ? "[PASS] " + scenario.name + " " + line.slice(5) : line);
    } catch (err) {
      failed += 1;
      const sec = ((Date.now() - t0) / 1000).toFixed(1);
      console.log(opts.parallel ? "[FAIL] " + scenario.name + " (" + sec + "s)" : "FAIL (" + sec + "s)");
      console.error("  -> " + (err instanceof Error ? err.message : String(err)));
    }
  }

  if (opts.parallel) {
    await Promise.all(selected.map(executeScenario));
  } else {
    for (const scenario of selected) {
      await executeScenario(scenario);
    }
  }

  const totalCostStr = totalCost > 0 ? ", total cost $" + totalCost.toFixed(4) : "";
  console.log(
    "\nSummary: " +
      passed +
      " passed, " +
      failed +
      " failed (tokens: " +
      totalInput +
      " in / " +
      totalOutput +
      " out" +
      totalCostStr +
      ")",
  );
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack : String(err));
  process.exit(1);
});
