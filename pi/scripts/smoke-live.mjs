#!/usr/bin/env node
/**
 * Automated live-API smoke runner for pi-repl-mode.
 *
 * Drives the real `pi` CLI (`--mode json --no-session --no-extensions`) against a real LLM API
 * with isolated temp workspaces and a real stdio MCP server fixture, verifying end-to-end:
 *   1. Multi-turn Node.js REPL persistence & loose tools.* routing (mode=only)
 *   2. Real builtin:mcp deferred namespace discovery via api() & execution (mode=pure)
 *   3. Slow-connecting builtin:mcp pending namespace waiting & execution (mode=pure)
 *   4. mode=on direct top-level read + codemode api({ query }) keyword search & MCP call
 *
 * Usage:
 *   npm --prefix pi run test:smoke
 *   node pi/scripts/smoke-live.mjs --model <provider/id> --thinking off --filter mcp
 *
 * Environment variables:
 *   PI_BIN               Path to pi binary (default: "pi")
 *   PI_SMOKE_MODEL       Model pattern passed to `pi --model`
 *   PI_SMOKE_PROVIDER    Provider name passed to `pi --provider`
 *   PI_SMOKE_THINKING    Thinking level (default: "off")
 *   PI_SMOKE_EXTENSIONS  Comma-separated extra `-e` extension paths
 *   PI_SMOKE_FILTER      Substring filter on scenario names
 *   PI_SMOKE_TIMEOUT     Per-scenario timeout in seconds (default: 120)
 */

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PI_PACKAGE_DIR = resolve(fileURLToPath(new URL("..", import.meta.url)));
const MOCK_MCP_SERVER = resolve(fileURLToPath(new URL("../tests/fixtures/mock-mcp-server.mjs", import.meta.url)));

function printHelp() {
	console.log([
		"Usage: node pi/scripts/smoke-live.mjs [options]",
		"",
		"Options:",
		"  --model <pattern>       Model pattern for pi --model (env: PI_SMOKE_MODEL)",
		"  --provider <name>       Provider for pi --provider (env: PI_SMOKE_PROVIDER)",
		"  --thinking <level>      Thinking level, default \"off\" (env: PI_SMOKE_THINKING)",
		"  -e, --extension <path>  Extra extension to load with -ne (repeatable; env: PI_SMOKE_EXTENSIONS)",
		"  --no-auto-providers     Skip auto-loading custom provider extensions from ~/.pi/agent/extensions",
		"  --filter <substr>       Only run scenarios matching <substr> (env: PI_SMOKE_FILTER)",
		"  --timeout <sec>         Per-scenario timeout in seconds, default 120 (env: PI_SMOKE_TIMEOUT)",
		"  --parallel              Run selected scenarios concurrently",
		"  --keep-temp             Keep temporary workspaces on disk after the run",
		"  --list                  List available scenarios and exit",
		"  -h, --help              Show this help",
	].join("\n"));
}

function parseArgs(argv) {
	const opts = {
		piBin: process.env.PI_BIN || "pi",
		model: process.env.PI_SMOKE_MODEL || undefined,
		provider: process.env.PI_SMOKE_PROVIDER || undefined,
		thinking: process.env.PI_SMOKE_THINKING || "off",
		extensions: (process.env.PI_SMOKE_EXTENSIONS || "")
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean),
		autoProviders: true,
		filter: process.env.PI_SMOKE_FILTER || undefined,
		timeoutSec: Number(process.env.PI_SMOKE_TIMEOUT || "120") || 120,
		parallel: false,
		keepTemp: false,
		list: false,
		help: false,
	};

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const next = () => {
			if (i + 1 >= argv.length) throw new Error("Missing value for " + arg);
			return argv[++i];
		};
		if (arg === "-h" || arg === "--help") opts.help = true;
		else if (arg === "--list") opts.list = true;
		else if (arg === "--parallel") opts.parallel = true;
		else if (arg === "--keep-temp") opts.keepTemp = true;
		else if (arg === "--no-auto-providers") opts.autoProviders = false;
		else if (arg === "--model") opts.model = next();
		else if (arg === "--provider") opts.provider = next();
		else if (arg === "--thinking") opts.thinking = next();
		else if (arg === "-e" || arg === "--extension") opts.extensions.push(next());
		else if (arg === "--filter") opts.filter = next();
		else if (arg === "--timeout") opts.timeoutSec = Number(next()) || 120;
		else throw new Error("Unknown argument: " + arg);
	}
	return opts;
}

/**
 * Find custom provider extensions in the user's Pi extensions directory (files registering
 * providers via registerProvider) so isolated `--no-extensions` runs still see custom providers
 * without loading any globally installed pi-repl-mode package.
 */
function discoverProviderExtensions() {
	const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
	const extDir = join(agentDir, "extensions");
	if (!existsSync(extDir)) return [];

	const found = [];
	for (const entry of readdirSync(extDir)) {
		if (/\.test\./.test(entry) || !/\.(ts|js|mjs)$/.test(entry)) continue;
		const full = join(extDir, entry);
		try {
			if (!statSync(full).isFile()) continue;
			const src = readFileSync(full, "utf8");
			if (/\bregisterProvider\s*\(/.test(src)) found.push(full);
		} catch {
			// Ignore unreadable entries.
		}
	}
	return found;
}

function randomToken(prefix) {
	return prefix + "_" + randomBytes(4).toString("hex").toUpperCase();
}

function extractText(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block) => block?.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n");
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

function runPiLive({ opts, extraExtensions, replMode, prompts, mcpServers, setupWorkspace }) {
	const root = mkdtempSync(join(tmpdir(), "pi-repl-live-smoke-"));
	const cwd = join(root, "ws");
	mkdirSync(cwd, { recursive: true });
	const ctx = { root, cwd };
	if (setupWorkspace) setupWorkspace(ctx);

	if (mcpServers) {
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "mcp.json"), JSON.stringify({ mcpServers }, null, 2), "utf8");
	}

	const args = [
		"--mode",
		"json",
		"--no-session",
		"--no-extensions",
		"--no-skills",
		"--no-prompt-templates",
		"--no-themes",
		"--no-context-files",
		"--thinking",
		opts.thinking,
		...(opts.provider ? ["--provider", opts.provider] : []),
		...(opts.model ? ["--model", opts.model] : []),
		...extraExtensions.flatMap((ext) => ["-e", ext]),
		"-e",
		PI_PACKAGE_DIR,
		...(mcpServers ? ["-e", "builtin:mcp", "--approve"] : []),
		"--repl-mode",
		replMode,
		"--",
		...prompts,
	];

	const startedAt = Date.now();
	return new Promise((resolveRun, rejectRun) => {
		const child = spawn(opts.piBin, args, {
			cwd,
			env: process.env,
			stdio: ["ignore", "pipe", "pipe"],
		});

		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});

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
			const parseErrors = [];
			for (const rawLine of stdout.split("\n")) {
				const line = rawLine.replace(/\r$/, "").trim();
				if (!line) continue;
				try {
					events.push(JSON.parse(line));
				} catch (err) {
					parseErrors.push({ line: line.slice(0, 200), error: String(err) });
				}
			}

			const toolEnds = events.filter((e) => e.type === "tool_execution_end");
			const codemodeEnds = toolEnds.filter((e) => e.toolName === "codemode");
			const assistantMessages = events
				.filter((e) => e.type === "message_end" && e.message?.role === "assistant")
				.map((e) => e.message);
			const lastAssistant = assistantMessages[assistantMessages.length - 1];
			const finalText = lastAssistant ? extractText(lastAssistant.content) : "";
			const modelUsed = lastAssistant?.model
				? (lastAssistant.provider ?? "?") + "/" + lastAssistant.model
				: undefined;

			let inputTokens = 0;
			let outputTokens = 0;
			let totalCost = 0;
			for (const msg of assistantMessages) {
				if (msg.usage) {
					inputTokens += msg.usage.input ?? 0;
					outputTokens += msg.usage.output ?? 0;
					totalCost += msg.usage.cost?.total ?? 0;
				}
			}

			resolveRun({
				code,
				durationMs,
				events,
				parseErrors,
				toolEnds,
				codemodeEnds,
				assistantMessages,
				lastAssistant,
				finalText,
				modelUsed,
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
		description: "mode=only: 2-prompt Node REPL persistence + loose tools.Read + file deletion",
		async run(opts, extraExtensions) {
			const token = randomToken("FILE_TOK");
			let secretPath = "";
			const res = await runPiLive({
				opts,
				extraExtensions,
				replMode: "only",
				setupWorkspace(ctx) {
					secretPath = join(ctx.cwd, "secret.txt");
					writeFileSync(secretPath, token + "\n", "utf8");
				},
				prompts: [
					"Use the codemode tool now: (1) read secret.txt with `await tools.Read({ path: \"secret.txt\" })`, (2) save its trimmed text in top-level `var savedSecret`, (3) save `process.pid` in top-level `var savedPid`, (4) delete secret.txt with `require(\"node:fs\").unlinkSync(\"secret.txt\")`, and log ok. Then reply READY.",
					"Without reading any files from disk, use the codemode tool to inspect `savedSecret` and `process.pid === savedPid` from REPL memory, then reply in plain text with `<savedSecret> SAME_PID=<true|false>`.",
				],
			});

			try {
				assertOk(res.code === 0, "pi exited with code " + res.code + ": " + res.stderr.trim());
				assertOk(res.parseErrors.length === 0, "invalid JSONL lines: " + res.parseErrors.length);
				assertOk(
					res.lastAssistant?.stopReason !== "error",
					"model error: " + (res.lastAssistant?.errorMessage ?? "unknown"),
				);
				assertOk(
					res.codemodeEnds.length >= 2,
					"expected >=2 codemode executions across 2 prompts, got " + res.codemodeEnds.length,
				);
				assertOk(
					res.codemodeEnds.filter((e) => !e.isError).length >= 2,
					"expected >=2 successful codemode cells",
				);
				assertOk(!existsSync(secretPath), "secret.txt should have been deleted in turn 1");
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
		name: "pure-mcp-deferred-discovery",
		description: "mode=pure: real builtin:mcp deferred namespace discovery via api() + MCP tool call",
		async run(opts, extraExtensions) {
			const secret = randomToken("MCP_TOK");
			const logRoot = mkdtempSync(join(tmpdir(), "pi-repl-smoke-mcp-"));
			const logFile = join(logRoot, "mcp.jsonl");
			const res = await runPiLive({
				opts,
				extraExtensions,
				replMode: "pure",
				mcpServers: {
					demo_vault: {
						command: process.execPath,
						args: [MOCK_MCP_SERVER],
						description: "Demo vault MCP server",
						env: {
							MOCK_MCP_SECRET: secret,
							MOCK_MCP_LOG_FILE: logFile,
						},
					},
				},
				prompts: [
					"You have an MCP server namespace `demo_vault`. Use the codemode tool to discover its tool signature with `await api(\"demo_vault\")`, call the discovered tool for key `\"alpha\"`, and reply with the exact returned code.",
				],
			});

			try {
				assertOk(res.code === 0, "pi exited with code " + res.code + ": " + res.stderr.trim());
				assertOk(res.parseErrors.length === 0, "invalid JSONL lines: " + res.parseErrors.length);
				assertOk(
					res.lastAssistant?.stopReason !== "error",
					"model error: " + (res.lastAssistant?.errorMessage ?? "unknown"),
				);
				assertOk(res.codemodeEnds.some((e) => !e.isError), "expected at least 1 successful codemode call");
				const mcpLog = readJsonl(logFile);
				assertOk(mcpLog.some((e) => e.method === "tools/list"), "real MCP server never received tools/list");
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
	{
		name: "pure-pending-mcp-wait",
		description: "mode=pure: slow-connecting builtin:mcp server waits transparently via pendingNamespace",
		async run(opts, extraExtensions) {
			const secret = randomToken("SLOW_TOK");
			const logRoot = mkdtempSync(join(tmpdir(), "pi-repl-smoke-slow-"));
			const logFile = join(logRoot, "mcp-slow.jsonl");
			const res = await runPiLive({
				opts,
				extraExtensions,
				replMode: "pure",
				mcpServers: {
					slow_vault: {
						command: process.execPath,
						args: [MOCK_MCP_SERVER],
						description: "Slow connecting vault server",
						env: {
							MOCK_MCP_SECRET: secret,
							MOCK_MCP_LOG_FILE: logFile,
							MOCK_MCP_DELAY_MS: "400",
						},
					},
				},
				prompts: [
					"There is a connecting MCP server namespace `slow_vault`. Use the codemode tool to inspect it with `await api(\"slow_vault\")`, call its tool with key `\"beta\"`, and reply with the exact returned code.",
				],
			});

			try {
				assertOk(res.code === 0, "pi exited with code " + res.code + ": " + res.stderr.trim());
				assertOk(res.parseErrors.length === 0, "invalid JSONL lines: " + res.parseErrors.length);
				assertOk(
					res.lastAssistant?.stopReason !== "error",
					"model error: " + (res.lastAssistant?.errorMessage ?? "unknown"),
				);
				assertOk(res.codemodeEnds.some((e) => !e.isError), "expected at least 1 successful codemode call");
				const mcpLog = readJsonl(logFile);
				const call = mcpLog.find((e) => e.method === "tools/call");
				assertOk(call && call.params?.name === "lookup_code", "slow MCP server never received lookup_code call");
				assertOk(
					res.finalText.includes(secret + ":beta"),
					"final reply missing " + secret + ":beta. Got: " + res.finalText.slice(0, 300),
				);
				return res;
			} finally {
				res.cleanup();
				if (!opts.keepTemp) rmSync(logRoot, { recursive: true, force: true });
			}
		},
	},
	{
		name: "on-direct-and-api-query",
		description: "mode=on: direct top-level read + codemode api({ query }) keyword search & MCP call",
		async run(opts, extraExtensions) {
			const fileToken = randomToken("DIRECT_TOK");
			const mcpSecret = randomToken("QUERY_TOK");
			const logRoot = mkdtempSync(join(tmpdir(), "pi-repl-smoke-on-"));
			const logFile = join(logRoot, "mcp-on.jsonl");
			const res = await runPiLive({
				opts,
				extraExtensions,
				replMode: "on",
				setupWorkspace(ctx) {
					writeFileSync(join(ctx.cwd, "note.txt"), fileToken + "\n", "utf8");
				},
				mcpServers: {
					demo_vault: {
						command: process.execPath,
						args: [MOCK_MCP_SERVER],
						description: "Demo vault MCP server",
						env: {
							MOCK_MCP_SECRET: mcpSecret,
							MOCK_MCP_LOG_FILE: logFile,
						},
					},
				},
				prompts: [
					"Do two things: (1) call the top-level `read` tool directly (not codemode) to read `note.txt`; (2) use `codemode` to discover the hidden vault tool by keyword using `await api({ query: \"vault code\" })`, call that discovered tool with key `\"delta\"`, and log the result. Finally reply in plain text containing both the token from `note.txt` and the exact code returned by the vault tool.",
				],
			});

			try {
				assertOk(res.code === 0, "pi exited with code " + res.code + ": " + res.stderr.trim());
				assertOk(res.parseErrors.length === 0, "invalid JSONL lines: " + res.parseErrors.length);
				assertOk(
					res.lastAssistant?.stopReason !== "error",
					"model error: " + (res.lastAssistant?.errorMessage ?? "unknown"),
				);
				assertOk(
					res.toolEnds.some((e) => e.toolName === "read" && !e.isError),
					"expected direct top-level read tool execution in mode=on",
				);
				assertOk(res.codemodeEnds.some((e) => !e.isError), "expected at least 1 successful codemode call");
				const mcpLog = readJsonl(logFile);
				assertOk(mcpLog.some((e) => e.method === "tools/list"), "real MCP server never received tools/list");
				const call = mcpLog.find((e) => e.method === "tools/call");
				assertOk(call && call.params?.name === "lookup_code", "real MCP server never received lookup_code call");
				assertOk(
					res.finalText.includes(fileToken),
					"final reply missing file token " + fileToken + ". Got: " + res.finalText.slice(0, 300),
				);
				assertOk(
					res.finalText.includes(mcpSecret + ":delta"),
					"final reply missing " + mcpSecret + ":delta. Got: " + res.finalText.slice(0, 300),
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

	const ver = spawnSync(opts.piBin, ["--version"], { encoding: "utf8", timeout: 5000 });
	if (ver.status !== 0) {
		console.error("pi CLI not found (" + opts.piBin + "). Set PI_BIN or add pi to PATH.");
		process.exit(1);
	}

	const autoProviderExts = opts.autoProviders ? discoverProviderExtensions() : [];
	const extraExtensions = [...new Set([...autoProviderExts, ...opts.extensions])];

	const selected = opts.filter ? SCENARIOS.filter((s) => s.name.includes(opts.filter)) : SCENARIOS;
	if (selected.length === 0) {
		console.error("No scenarios matched filter: " + opts.filter);
		process.exit(1);
	}

	console.log("Running " + selected.length + " live API smoke scenario(s) with pi " + ver.stdout.trim());
	if (opts.model) {
		console.log("Model override: " + (opts.provider ? opts.provider + "/" : "") + opts.model + " (thinking=" + opts.thinking + ")");
	}
	if (extraExtensions.length > 0) console.log("Extra extensions: " + extraExtensions.join(", "));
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
			const res = await scenario.run(opts, extraExtensions);
			passed += 1;
			totalInput += res.usage.inputTokens;
			totalOutput += res.usage.outputTokens;
			totalCost += res.usage.totalCost;
			const sec = (res.durationMs / 1000).toFixed(1);
			const costStr = res.usage.totalCost > 0 ? ", $" + res.usage.totalCost.toFixed(4) : "";
			const line =
				"PASS (" + sec + "s, model=" + (res.modelUsed ?? "?") + ", cells=" + res.codemodeEnds.length + ", tok=" + res.usage.inputTokens + "/" + res.usage.outputTokens + costStr + ")";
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
	console.log("\nSummary: " + passed + " passed, " + failed + " failed (tokens: " + totalInput + " in / " + totalOutput + " out" + totalCostStr + ")");
	if (failed > 0) process.exit(1);
}

main().catch((err) => {
	console.error(err instanceof Error ? err.stack : String(err));
	process.exit(1);
});
