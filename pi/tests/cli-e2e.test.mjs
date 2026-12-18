import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const PI_PACKAGE_DIR = resolve(fileURLToPath(new URL("..", import.meta.url)));
const MOCK_MCP_SERVER = resolve(fileURLToPath(new URL("./fixtures/mock-mcp-server.mjs", import.meta.url)));

function resolvePiBin() {
	const candidate = process.env.PI_BIN || "pi";
	const res = spawnSync(candidate, ["--version"], { encoding: "utf8", timeout: 5000 });
	return res.status === 0 ? candidate : null;
}

const PI_BIN = resolvePiBin();

function extractSystemPrompt(reqBody) {
	if (typeof reqBody?.instructions === "string" && reqBody.instructions) return reqBody.instructions;
	const parts = [];
	for (const item of reqBody?.input ?? []) {
		if (item?.role !== "system" && item?.role !== "developer") continue;
		if (typeof item.content === "string") {
			parts.push(item.content);
		} else if (Array.isArray(item.content)) {
			for (const block of item.content) {
				if (typeof block?.text === "string") parts.push(block.text);
			}
		}
	}
	return parts.join("\n");
}

/**
 * Start a local mock OpenAI Responses SSE server returning scripted turns.
 * Captures every HTTP request body so tests can assert the exact wire system prompt & tools.
 */
async function startMockResponsesServer(turns) {
	const requests = [];
	let turnIndex = 0;

	const server = http.createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		requests.push(body);

		const spec = turns[turnIndex++] ?? { text: "done" };
		const respId = `resp_${turnIndex}`;

		res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
		const emit = (event) => {
			res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
		};

		emit({ type: "response.created", response: { id: respId, model: body.model, status: "in_progress", output: [] } });

		const outputItems = [];
		if (spec.toolCall) {
			const callItem = {
				type: "function_call",
				id: `fc_${turnIndex}`,
				call_id: `call_${turnIndex}`,
				name: spec.toolCall.name,
				arguments: JSON.stringify(spec.toolCall.args),
				status: "completed",
			};
			emit({
				type: "response.output_item.added",
				output_index: 0,
				item: { ...callItem, arguments: "", status: "in_progress" },
			});
			emit({
				type: "response.function_call_arguments.done",
				output_index: 0,
				item_id: callItem.id,
				arguments: callItem.arguments,
			});
			emit({ type: "response.output_item.done", output_index: 0, item: callItem });
			outputItems.push(callItem);
		} else {
			const text = spec.text ?? "ok";
			const msgItem = {
				type: "message",
				id: `msg_${turnIndex}`,
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text, annotations: [] }],
			};
			emit({
				type: "response.output_item.added",
				output_index: 0,
				item: { ...msgItem, status: "in_progress", content: [] },
			});
			emit({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text });
			emit({ type: "response.output_item.done", output_index: 0, item: msgItem });
			outputItems.push(msgItem);
		}

		emit({
			type: "response.completed",
			response: {
				id: respId,
				model: body.model,
				status: "completed",
				output: outputItems,
				usage: { input_tokens: 100, output_tokens: 25, total_tokens: 125 },
			},
		});
		res.end();
	});

	await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
	const { port } = server.address();
	return {
		baseUrl: `http://127.0.0.1:${port}/v1`,
		requests,
		close: () => new Promise((resolveClose) => server.close(resolveClose)),
	};
}

async function runPiCli({
	turns,
	prompts,
	replMode = "pure",
	mcpServers,
	setupWorkspace,
	extraArgs = [],
}) {
	const root = mkdtempSync(join(tmpdir(), "pi-repl-cli-e2e-"));
	const cwd = join(root, "ws");
	const agentDir = join(root, "agent");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(agentDir, { recursive: true });

	if (setupWorkspace) setupWorkspace(cwd, root);

	const server = await startMockResponsesServer(turns);
	writeFileSync(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				"mock-local": {
					baseUrl: server.baseUrl,
					apiKey: "mock-test-key",
					api: "openai-responses",
					models: [
						{
							id: "mock-model",
							name: "Mock Model",
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 128000,
							maxTokens: 4096,
						},
					],
				},
			},
		}),
		"utf8",
	);

	if (mcpServers) {
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "mcp.json"), JSON.stringify({ mcpServers }), "utf8");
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
		"--provider",
		"mock-local",
		"--model",
		"mock-model",
		"--thinking",
		"off",
		"-e",
		PI_PACKAGE_DIR,
		...(mcpServers ? ["-e", "builtin:mcp", "--approve"] : []),
		"--repl-mode",
		replMode,
		...extraArgs,
		"--",
		...prompts,
	];

	try {
		const result = await new Promise((resolveRun, rejectRun) => {
			const child = spawn(PI_BIN, args, {
				cwd,
				env: {
					...process.env,
					PI_CODING_AGENT_DIR: agentDir,
				},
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
				rejectRun(new Error(`pi CLI timed out.\nstderr:\n${stderr}\nstdout:\n${stdout}`));
			}, 30_000);

			child.on("error", (err) => {
				clearTimeout(timer);
				rejectRun(err);
			});
			child.on("close", (code) => {
				clearTimeout(timer);
				const events = stdout
					.split("\n")
					.map((line) => line.replace(/\r$/, "").trim())
					.filter(Boolean)
					.map((line) => JSON.parse(line));
				resolveRun({ code, events, stdout, stderr });
			});
		});

		return { ...result, requests: server.requests, cwd, root };
	} finally {
		await server.close();
		rmSync(root, { recursive: true, force: true });
	}
}

test(
	"real pi CLI + builtin:mcp stdio server: deduplicates <mcp_servers>, discovers via api(), calls MCP tool, and persists REPL state across prompts",
	{ skip: !PI_BIN && "pi CLI binary not found on PATH" },
	async () => {
		const logRoot = mkdtempSync(join(tmpdir(), "pi-repl-mcp-log-"));
		const mcpLogFile = join(logRoot, "mcp.jsonl");
		const secret = "CLI_E2E_VAULT_42";

		try {
			const run = await runPiCli({
				replMode: "pure",
				mcpServers: {
					demo_vault: {
						command: process.execPath,
						args: [MOCK_MCP_SERVER],
						description: "Demo vault MCP server",
						env: {
							MOCK_MCP_SECRET: secret,
							MOCK_MCP_LOG_FILE: mcpLogFile,
						},
					},
				},
				prompts: ["Turn 1: discover and call demo_vault", "Turn 2: verify REPL persistence"],
				turns: [
					{
						toolCall: {
							name: "codemode",
							args: {
								code: `
var doc = await api("demo_vault");
var fetched = await tools.mcp.demo_vault.lookup_code({ key: "alpha" });
var pid1 = process.pid;
console.log(JSON.stringify({ docHasTool: doc.includes("lookup_code"), fetched }));
`,
							},
						},
					},
					{ text: "turn1 complete" },
					{
						toolCall: {
							name: "codemode",
							args: {
								code: `console.log(JSON.stringify({ fetched, samePid: process.pid === pid1 }));`,
							},
						},
					},
					{ text: "turn2 complete" },
				],
			});

			assert.equal(run.code, 0, `pi exited with ${run.code}:\n${run.stderr}`);
			assert.ok(run.requests.length >= 4, `expected >=4 model requests, got ${run.requests.length}`);

			// Verify wire payload on first turn
			const firstReq = run.requests[0];
			const declaredToolNames = (firstReq.tools ?? []).map((t) => t.name);
			assert.deepEqual(declaredToolNames, ["codemode"]);

			const instructions = extractSystemPrompt(firstReq);
			assert.match(instructions, /<codemode>/);
			assert.match(instructions, /demo_vault/);
			assert.doesNotMatch(instructions, /lookup_code/, "deferred MCP tool schema must not leak into <codemode>");
			assert.doesNotMatch(
				instructions,
				/<mcp_servers>/,
				"builtin:mcp must deduplicate <mcp_servers> when pi-repl-mode populates sections.codemode",
			);

			// Verify tool_execution_end events from JSONL stream
			const toolEnds = run.events.filter((e) => e.type === "tool_execution_end" && e.toolName === "codemode");
			assert.equal(toolEnds.length, 2, "expected 2 codemode tool executions across 2 prompts");
			assert.equal(toolEnds[0].isError, false);
			assert.equal(toolEnds[1].isError, false);

			const out1 = JSON.parse(toolEnds[0].result.content.find((c) => c.type === "text").text);
			assert.equal(out1.docHasTool, true);
			assert.equal(out1.fetched?.content?.[0]?.text, `${secret}:alpha`);

			const out2 = JSON.parse(toolEnds[1].result.content.find((c) => c.type === "text").text);
			assert.equal(out2.fetched?.content?.[0]?.text, `${secret}:alpha`);
			assert.equal(out2.samePid, true, "REPL child process must persist across prompts in the same session");

			// Verify the real stdio MCP server actually received initialize, tools/list, and tools/call
			const mcpLog = readFileSync(mcpLogFile, "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l));
			assert.ok(mcpLog.some((e) => e.method === "initialize"));
			assert.ok(mcpLog.some((e) => e.method === "tools/list"));
			const callEntry = mcpLog.find((e) => e.method === "tools/call");
			assert.ok(callEntry, "expected real stdio MCP server to receive tools/call");
			assert.equal(callEntry.params.name, "lookup_code");
			assert.deepEqual(callEntry.params.arguments, { key: "alpha" });
		} finally {
			rmSync(logRoot, { recursive: true, force: true });
		}
	},
);

test(
	"real pi CLI in mode='only' hides direct builtins from wire tools, inlines them in <codemode>, and routes loose tools.Read",
	{ skip: !PI_BIN && "pi CLI binary not found on PATH" },
	async () => {
		const run = await runPiCli({
			replMode: "only",
			setupWorkspace: (cwd) => {
				writeFileSync(join(cwd, "note.txt"), "HELLO_FROM_ONLY_MODE\n", "utf8");
			},
			prompts: ["Read note.txt using loose tools.Read"],
			turns: [
				{
					toolCall: {
						name: "codemode",
						args: {
							code: `
const content = await tools.Read({ path: "note.txt" });
console.log(content.trim());
`,
						},
					},
				},
				{ text: "read ok" },
			],
		});

		assert.equal(run.code, 0, `pi exited with ${run.code}:\n${run.stderr}`);
		const firstReq = run.requests[0];
		assert.deepEqual(
			(firstReq.tools ?? []).map((t) => t.name),
			["codemode"],
		);
		const instructions = extractSystemPrompt(firstReq);
		assert.match(instructions, /<codemode>/);
		assert.match(instructions, /declare const tools: \{ read\(/);

		const toolEnds = run.events.filter((e) => e.type === "tool_execution_end" && e.toolName === "codemode");
		assert.equal(toolEnds.length, 1);
		assert.equal(toolEnds[0].isError, false);
		const out = toolEnds[0].result.content.find((c) => c.type === "text").text;
		assert.match(out, /HELLO_FROM_ONLY_MODE/);
	},
);

test(
	"real pi CLI + slow-connecting builtin:mcp stdio server: lists pending namespace as connecting and waits transparently on call",
	{ skip: !PI_BIN && "pi CLI binary not found on PATH" },
	async () => {
		const secret = "SLOW_MCP_SECRET_99";
		const run = await runPiCli({
			replMode: "pure",
			mcpServers: {
				slow_vault: {
					command: process.execPath,
					args: [MOCK_MCP_SERVER],
					description: "Slow connecting vault",
					env: {
						MOCK_MCP_SECRET: secret,
						MOCK_MCP_DELAY_MS: "250",
					},
				},
			},
			prompts: ["Call slow_vault right away"],
			turns: [
				{
					toolCall: {
						name: "codemode",
						args: {
							code: `
const doc = await api("slow_vault");
const val = await tools.mcp.slow_vault.lookup_code({ key: "beta" });
console.log(JSON.stringify({ docHasTool: doc.includes("lookup_code"), val }));
`,
						},
					},
				},
				{ text: "slow ok" },
			],
		});

		assert.equal(run.code, 0, `pi exited with ${run.code}:\n${run.stderr}`);
		const instructions = extractSystemPrompt(run.requests[0]);
		assert.match(instructions, /<codemode>/);
		assert.match(instructions, /slow_vault \(connecting:/);
		assert.doesNotMatch(instructions, /<mcp_servers>/);

		const toolEnds = run.events.filter((e) => e.type === "tool_execution_end" && e.toolName === "codemode");
		assert.equal(toolEnds.length, 1);
		assert.equal(toolEnds[0].isError, false);
		const out = JSON.parse(toolEnds[0].result.content.find((c) => c.type === "text").text);
		assert.equal(out.docHasTool, true);
		assert.equal(out.val?.content?.[0]?.text, `${secret}:beta`);
	},
);
