#!/usr/bin/env node
/**
 * Minimal zero-dependency stdio MCP server fixture for automated E2E and live smoke tests.
 * Speaks standard newline-delimited JSON-RPC 2.0 over stdin/stdout.
 *
 * Env:
 *   MOCK_MCP_SECRET   - token prefix returned by lookup_code (default: "VAULT_SECRET")
 *   MOCK_MCP_LOG_FILE - optional JSONL file path to record received requests
 *   MOCK_MCP_DELAY_MS - optional delay in ms before replying to initialize
 */

import { appendFileSync } from "node:fs";

const SECRET = process.env.MOCK_MCP_SECRET ?? "VAULT_SECRET";
const LOG_FILE = process.env.MOCK_MCP_LOG_FILE;
const DELAY_MS = Number(process.env.MOCK_MCP_DELAY_MS ?? "0") || 0;

function record(entry) {
	if (!LOG_FILE) return;
	appendFileSync(LOG_FILE, `${JSON.stringify({ ts: Date.now(), ...entry })}\n`, "utf8");
}

function send(message) {
	process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id, result) {
	send({ jsonrpc: "2.0", id, result });
}

function replyError(id, code, message) {
	send({ jsonrpc: "2.0", id, error: { code, message } });
}

async function handleMessage(msg) {
	const { id, method, params } = msg;
	record({ method, params });

	// Notifications have no id and expect no reply.
	if (id === undefined || id === null) return;

	if (method === "initialize") {
		if (DELAY_MS > 0) await new Promise((resolve) => setTimeout(resolve, DELAY_MS));
		reply(id, {
			protocolVersion: params?.protocolVersion ?? "2025-03-26",
			capabilities: { tools: {} },
			serverInfo: { name: "mock-demo-vault", version: "1.0.0" },
		});
		return;
	}

	if (method === "ping") {
		reply(id, {});
		return;
	}

	if (method === "tools/list") {
		reply(id, {
			tools: [
				{
					name: "lookup_code",
					description: "Look up a vault code by key.",
					inputSchema: {
						type: "object",
						properties: {
							key: { type: "string", description: "Vault key to look up" },
						},
						required: ["key"],
					},
				},
			],
		});
		return;
	}

	if (method === "tools/call") {
		const name = params?.name;
		const args = params?.arguments ?? {};
		if (name !== "lookup_code") {
			replyError(id, -32601, `Unknown tool: ${name}`);
			return;
		}
		const key = typeof args.key === "string" ? args.key : "";
		reply(id, {
			content: [{ type: "text", text: `${SECRET}:${key}` }],
		});
		return;
	}

	replyError(id, -32601, `Method not found: ${method}`);
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	for (;;) {
		const newlineIdx = buffer.indexOf("\n");
		if (newlineIdx === -1) break;
		const line = buffer.slice(0, newlineIdx).replace(/\r$/, "").trim();
		buffer = buffer.slice(newlineIdx + 1);
		if (!line) continue;
		let parsed;
		try {
			parsed = JSON.parse(line);
		} catch {
			continue;
		}
		void handleMessage(parsed);
	}
});
