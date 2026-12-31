import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const EXTENSION_ROOT = resolve(HERE, "..");

const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const TINY_PNG_BYTES = Buffer.from(TINY_PNG_BASE64, "base64");

function resolvePiNodeModules() {
	const candidates = [];
	if (process.env.PI_NODE_MODULES?.trim()) {
		candidates.push(resolve(process.env.PI_NODE_MODULES.trim()));
	}
	candidates.push(join(EXTENSION_ROOT, "node_modules"));

	// Managed Pi CLI install (~/.pi/agent/install/releases/<ver>/node_modules)
	const defaultAgentDir = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
	const currentVersionFile = join(defaultAgentDir, "install", "current-version");
	if (existsSync(currentVersionFile)) {
		const version = readFileSync(currentVersionFile, "utf8").trim();
		if (version) {
			candidates.push(join(defaultAgentDir, "install", "releases", version, "node_modules"));
		}
	}

	for (const candidate of candidates) {
		const codingAgentPath = join(candidate, "@earendil-works/pi-coding-agent/dist/index.js");
		if (existsSync(codingAgentPath)) return candidate;
	}
	return undefined;
}

let cachedPiPackages;
async function loadPiPackages() {
	if (cachedPiPackages) return cachedPiPackages;
	try {
		const [codingAgent, agentCore, ai] = await Promise.all([
			import("@earendil-works/pi-coding-agent"),
			import("@earendil-works/pi-agent-core"),
			import("@earendil-works/pi-ai"),
		]);
		cachedPiPackages = { codingAgent, agentCore, ai };
		return cachedPiPackages;
	} catch {
		/* Fall back to discovering installed Pi packages on disk. */
	}

	const nodeModulesDir = resolvePiNodeModules();
	assert.ok(
		nodeModulesDir,
		"Could not locate @earendil-works/pi-coding-agent. Set PI_NODE_MODULES or install Pi 1.6.0+.",
	);
	const codingAgentPath = join(nodeModulesDir, "@earendil-works/pi-coding-agent/dist/index.js");
	const agentCorePath = join(nodeModulesDir, "@earendil-works/pi-agent-core/dist/index.js");
	const aiPath = join(nodeModulesDir, "@earendil-works/pi-ai/dist/index.js");
	const [codingAgent, agentCore, ai] = await Promise.all([
		import(pathToFileURL(codingAgentPath).href),
		import(pathToFileURL(agentCorePath).href),
		import(pathToFileURL(aiPath).href),
	]);
	cachedPiPackages = { codingAgent, agentCore, ai };
	return cachedPiPackages;
}

function makeAssistantMessage(model, content, stopReason, usage) {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: usage ?? {
			input: 10,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 20,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

function createScriptedStreamFn(ai, steps) {
	const seenContexts = [];
	let stepIndex = 0;
	const streamFn = (model, context) => {
		seenContexts.push(structuredClone(context));
		const step = steps[stepIndex++];
		assert.ok(step, `Unexpected extra LLM call #${stepIndex}`);
		const stream = ai.createAssistantMessageEventStream();
		const msg = makeAssistantMessage(model, step.content, step.stopReason, step.usage);
		queueMicrotask(() => {
			stream.push({ type: "start", partial: msg });
			stream.push({ type: "done", reason: step.stopReason, message: msg });
		});
		return stream;
	};
	return { streamFn, seenContexts };
}

function replayDeclaredTools(messages) {
	const active = new Map();
	for (const message of messages) {
		if (message.role !== "system") continue;
		for (const tool of message.toolsRemoved ?? []) active.delete(tool.name);
		for (const tool of message.toolsAdded ?? []) active.set(tool.name, tool);
	}
	return active;
}

function replayPromptSections(messages) {
	const sections = {};
	for (const message of messages) {
		if (message.role !== "system" || !message.sections) continue;
		for (const [key, value] of Object.entries(message.sections)) {
			if (value === null) delete sections[key];
			else sections[key] = value;
		}
	}
	return sections;
}

function createCallRenderer(codingAgent, extResult) {
	codingAgent.initTheme();
	const def = extResult.extensions.find(e => e.tools.has("codemode")).tools.get("codemode").definition;
	const theme = { fg: (_c, text) => text, bold: text => text };
	return (args, expanded = false) => def.renderCall(args, theme, { expanded, state: {} })
		.render(100).join("\n").replace(/\x1b\[[0-9;]*m/g, "").trim();
}

function messageText(msg) {
	if (!msg) return "";
	if (typeof msg.content === "string") return msg.content;
	if (Array.isArray(msg.content)) {
		return msg.content
			.filter((b) => b?.type === "text")
			.map((b) => b.text)
			.join("\n");
	}
	return "";
}

async function createTestSession(
	t,
	{
		steps = [],
		initialActiveToolNames,
		excludedToolNames,
		sessionManager: existingSessionManager,
		extensionFactories = [],
		includeBuiltinCodemode = true,
		skills = [],
		modelInput = ["text", "image"],
		settings = {},
		useDiskSettings = false,
		flags = {},
		agentDir: existingAgentDir,
		cwd: existingCwd,
		keepRoot = false,
	} = {},
) {
	const { codingAgent, agentCore, ai } = await loadPiPackages();
	const root = mkdtempSync(join(tmpdir(), "pi-repl-ext-test-"));
	const cwd = existingCwd ?? join(root, "workspace");
	const agentDir = existingAgentDir ?? join(root, "agent");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(agentDir, { recursive: true });

	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	const prevReplEnv = process.env.REPL_ENV;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	delete process.env.REPL_ENV;
	t.after(() => {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		if (prevReplEnv === undefined) delete process.env.REPL_ENV;
		else process.env.REPL_ENV = prevReplEnv;
	});

	const additionalSkillPaths = [];
	for (const skill of skills) {
		const skillDir = join(root, "skills", skill.name);
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(
			join(skillDir, "SKILL.md"),
			`---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n\n# ${skill.name}\nInstructions.\n`,
		);
		additionalSkillPaths.push(skillDir);
	}

	const initialSettings = {
		compaction: { enabled: false },
		retry: { enabled: false },
		...settings,
	};
	if (useDiskSettings) {
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify(initialSettings, null, 2));
	}
	const settingsManager = useDiskSettings
		? codingAgent.SettingsManager.create(cwd, agentDir)
		: codingAgent.SettingsManager.inMemory(initialSettings);
	const modelRuntime = await codingAgent.ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		refreshOnCreate: false,
	});
	modelRuntime.registerProvider("test-provider", {
		baseUrl: "https://example.invalid",
		apiKey: "test-key",
		api: "openai-responses",
		models: [
			{
				id: "test-model",
				name: "Test Model",
				reasoning: false,
				input: modelInput,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 4096,
			},
		],
	});
	const model = modelRuntime.getModel("test-provider", "test-model");

	const builtinFactories = includeBuiltinCodemode
		? [{ name: "codemode", factory: codingAgent.createCodemodeExtension(), replaceable: true, builtin: true }]
		: [];

	const resourceLoader = new codingAgent.DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noExtensions: true,
		noSkills: skills.length === 0,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		additionalExtensionPaths: [EXTENSION_ROOT],
		additionalSkillPaths,
		extensionFactories: [...builtinFactories, ...extensionFactories],
	});
	await resourceLoader.reload();

	const extResult = resourceLoader.getExtensions();
	for (const [flagName, flagValue] of Object.entries(flags)) {
		extResult.runtime.flagValues.set(flagName, flagValue);
	}
	const scripted = createScriptedStreamFn(ai, steps);
	let session;
	const agent = new agentCore.Agent({
		initialState: {
			systemPrompt: "",
			model,
			thinkingLevel: "off",
			tools: [],
		},
		convertToLlm: codingAgent.convertToLlm,
		transformContext: async (messages) => {
			const runner = session?.extensionRunner;
			return runner ? runner.emitContext(messages) : messages;
		},
		streamFn: scripted.streamFn,
	});

	const sessionManager = existingSessionManager ?? codingAgent.SessionManager.inMemory(cwd);
	session = new codingAgent.AgentSession({
		agent,
		sessionManager,
		settingsManager,
		cwd,
		resourceLoader,
		modelRuntime,
		initialActiveToolNames,
		excludedToolNames,
	});

	const statuses = new Map();
	const notifications = [];
	await session.bindExtensions({
		mode: "tui",
		uiContext: {
			hasUI: true,
			notify: (message, level) => {
				notifications.push({ message, level });
			},
			setStatus: (key, text) => {
				if (text === undefined) statuses.delete(key);
				else statuses.set(key, text);
			},
			theme: {
				fg: (_color, text) => text,
				bold: (text) => text,
			},
		},
	});

	let cleaned = false;
	const cleanup = async () => {
		if (cleaned) return;
		cleaned = true;
		try {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		} finally {
			session.dispose();
			await modelRuntime.settleCredentialWrites();
			if (!keepRoot) {
				rmSync(root, { force: true, recursive: true });
			}
		}
	};
	t.after(cleanup);

	return {
		root,
		cwd,
		agentDir,
		codingAgent,
		session,
		sessionManager,
		extResult,
		modelRuntime,
		statuses,
		notifications,
		seenContexts: scripted.seenContexts,
		cleanup,
	};
}

test("pi-repl-mode cleanly replaces builtin:codemode, disables $REPL_ENV by default, and adds no extra UI controls", async (t) => {
	const { session, extResult, statuses, agentDir } = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "edit", "write"],
	});

	assert.equal(extResult.errors.length, 0);
	const providers = extResult.extensions.filter((e) => e.tools.has("codemode"));
	assert.equal(providers.length, 1);
	assert.ok(providers[0].path.startsWith(EXTENSION_ROOT));

	// $REPL_ENV is disabled by default (neither created on disk nor exported in env)
	const defaultEnvDir = join(agentDir, "pi-repl-mode", "env");
	assert.equal(process.env.REPL_ENV, undefined);
	assert.equal(existsSync(defaultEnvDir), false);

	// No extra UI controls beyond CLI flags.
	assert.equal(session.extensionRunner.getCommand("repl"), undefined);
	assert.deepEqual([...providers[0].flags.keys()], ["repl-mode", "repl-tool-protocol", "repl-package-install"]);
	assert.equal(statuses.size, 0);

	// Active by default on registration (no defaultTools: ["+codemode"] required)
	assert.equal(session.getActiveToolNames().includes("codemode"), true);
	assert.equal(session.getAllTools().some((tool) => tool.name === "codemode"), true);

	// Can still be disabled cleanly via excludedToolNames (--exclude-tools codemode)
	const excluded = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "edit", "write"],
		excludedToolNames: ["codemode"],
	});
	assert.equal(excluded.session.getActiveToolNames().includes("codemode"), false);

	// Standard JSON tool calling (no freeform Lark grammar attached)
	const def = providers[0].tools.get("codemode").definition;
	assert.equal(def.constrainedSampling, undefined);
});

for (const [label, setting, flag, expected] of [
	["default", undefined, undefined, "function"],
	["settings", "freeform", undefined, "custom"],
	["flag enables", "json", "freeform", "custom"],
	["flag disables", "freeform", "json", "function"],
]) {
	test(`codemode wire protocol: ${label}`, async (t) => {
		const raw = '// @options: {"description":"Check timeout","timeout":0}\r\nconsole.log("literal comment");';
		const plain = '// @options: {"description":"Print two lines"}\nconsole.log("line one");\nconsole.log(\'"quoted"\');';
		const timed = '// @options: {"description":"Wait for timeout","timeout":0.05}\r\nawait new Promise(r => setTimeout(r, 250)); console.log("finished");';
		const { session, seenContexts, modelRuntime } = await createTestSession(t, {
			settings: { replMode: { toolProtocol: setting } },
			flags: flag ? { "repl-tool-protocol": flag } : {},
			steps: [raw, timed, plain].map((code, i) => ({
				content: [{
					type: "toolCall", id: `call-${i}`, name: "codemode",
					arguments: expected === "custom" ? { code } : { code, description: "Test the wire protocol" },
				}],
				stopReason: "toolUse",
			})).concat([{ content: [{ type: "text", text: "done" }], stopReason: "stop" }]),
		});
		await session.prompt("run", { expandPromptTemplates: false });
		const results = session.messages.filter(m => m.role === "toolResult");
		assert.match(messageText(results[0]), expected === "custom" ? /finite positive/ : /literal comment/);
		assert.match(messageText(results[1]), expected === "custom" ? /timed out|timeout/i : /finished/);
		assert.equal(messageText(results[2]), 'line one\n"quoted"');
		for (const capable of [true, false]) {
			let payload;
			const model = { ...session.model, baseUrl: "http://127.0.0.1:1", compat: { supportsOpenAIGrammarTools: capable } };
			await modelRuntime.streamSimple(model, seenContexts.at(-1), { apiKey: "test", onPayload(body) {
				payload = body;
				throw new Error("Captured request before network I/O");
			} }).result();
			const tool = payload?.tools.find(tool => tool.name === "codemode");
			const custom = capable && expected === "custom";
			assert.equal(tool?.type, custom ? "custom" : "function");
			assert.equal(payload.input.some(item => item.type === (custom ? "custom_tool_call_output" : "function_call_output")), true);
			if (custom) {
				assert.match(tool.format.definition, /@options:/);
				assert.ok(payload.input.some(item => item.type === "custom_tool_call" && item.input === plain));
			}
		}
	});
}

test("freeform requires a description and code, and renders the title before the source arrives", async (t) => {
	const invalid = [
		["var ran = true;", /description/],
		['// @options: {"timeout":1}\nvar ran = true;', /description/],
		['// @options: {"description":" "}\nvar ran = true;', /description/],
		['// @options: {"description":"Run","other":true}\nvar ran = true;', /accepts only/],
		['// @options: {"description":"Run"}\n', /JavaScript source/],
	];
	const header = '// @options: {"description":"检查状态","timeout":2}\r\n';
	const code = header + 'console.log(typeof ran);';
	const { session, extResult, codingAgent } = await createTestSession(t, {
		settings: { replMode: { toolProtocol: "freeform" } },
		steps: [
			...[...invalid.map(([source]) => source), code].map((source, i) => ({
				content: [{ type: "toolCall", name: "codemode", id: String(i), arguments: { code: source } }],
				stopReason: "toolUse",
			})),
			{ content: [{ type: "text", text: "done" }], stopReason: "stop" },
		],
	});
	await session.prompt("check freeform headers", { expandPromptTemplates: false });
	const results = session.messages.filter(m => m.role === "toolResult");
	for (const [i, [, pattern]] of invalid.entries()) {
		assert.equal(results[i].isError, true);
		assert.match(messageText(results[i]), pattern);
	}
	assert.equal(messageText(results.at(-1)), "undefined");

	const renderCall = createCallRenderer(codingAgent, extResult);
	const render = (source, expanded) => renderCall({ code: source }, expanded);
	assert.equal(render(header), "codemode 检查状态 (timeout: 2s)");
	assert.equal(render(code), render(header));
	assert.match(render(code, true), /console\.log\(typeof ran\)/);
	assert.doesNotMatch(render(code, true), /@options/);
	assert.match(render(invalid[1][0]), /var ran/);
});

test("replMode.mode='on' keeps built-in & extension tools declared while replacing codemode description with optimized Node REPL prompt", async (t) => {
	const customExt = (pi) => {
		pi.registerTool({
			name: "custom_echo",
			label: "Custom Echo",
			description: "Echo text back.",
			parameters: { type: "object", properties: { msg: { type: "string" } }, required: ["msg"] },
			async execute(_id, params) {
				return { content: [{ type: "text", text: `echo:${params.msg}` }], details: {} };
			},
		});
	};

	const { session, seenContexts } = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "edit", "write", "codemode", "custom_echo"],
		extensionFactories: [customExt],
		settings: { replMode: { mode: "on" } },
		steps: [{ content: [{ type: "text", text: "ok" }], stopReason: "stop" }],
	});

	await session.prompt("hello", { expandPromptTemplates: false });
	const declared = replayDeclaredTools(seenContexts[0].messages);
	assert.equal(declared.has("read"), true);
	assert.equal(declared.has("bash"), true);
	assert.equal(declared.has("edit"), true);
	assert.equal(declared.has("write"), true);
	assert.equal(declared.has("custom_echo"), true);
	assert.equal(declared.has("codemode"), true);

	const codemodeDesc = declared.get("codemode").description;
	assert.match(codemodeDesc, /persistent Node\.js REPL/);
	assert.match(codemodeDesc, /Node\.js runtime \(`process\.execPath`\) is isolated from the workspace/);
	assert.match(codemodeDesc, /subprocesses use the workspace environment/);
	assert.doesNotMatch(codemodeDesc, /- Environment:/);
	assert.doesNotMatch(codemodeDesc, /Promise\.all/);
	assert.match(codemodeDesc, /enters context/i);
	assert.doesNotMatch(codemodeDesc, /default 300s/);
	assert.match(codemodeDesc, /Output over 50000 characters is truncated\./);
	assert.doesNotMatch(codemodeDesc, /\{ \.\.\. \}/);
	assert.doesNotMatch(codemodeDesc, /final expressions are not printed/i);
	assert.doesNotMatch(codemodeDesc, /to disk/i);
	assert.doesNotMatch(codemodeDesc, /REPL_ENV|npm/);
	assert.doesNotMatch(codemodeDesc, /QuickJS|@options|store\(|load\(|text\(|exit\(/);
	assert.match(codemodeDesc, /models\.classify.*models\.generateImages.*codemode\.md.*console\.log\(\).*image\(\)/);
	// Pi 1.10: mode='on' annotates structured-output direct tools (read/bash) and leaves plain-text tools clean
	assert.match(declared.get("bash").description, /Codemode: `tools\.bash\(args\)` resolves to/);
	assert.doesNotMatch(declared.get("custom_echo").description, /Codemode:/);

	const sections = replayPromptSections(seenContexts[0].messages);
	assert.equal(sections.repl_mode, undefined);
	assert.match(sections.rules ?? "", /In `codemode`, work directly in code to solve tasks, build utilities, or compose available tools\./);
	assert.match(sections.rules ?? "", /Work efficiently: handle computation, data processing, multi-step orchestration, and independent async work \(`Promise\.all` \/ `Promise\.allSettled`\) in one cell to avoid unnecessary round trips\./);
	assert.match(sections.rules ?? "", /Use persistent state effectively: bind top-level imports, data, and helpers with `var` \/ `function` so they stay reusable across turns, offload large results to variables or files, and bring only the information you need into context\./);
	assert.doesNotMatch(sections.rules ?? "", /Prefer `codemode` over chaining|use Node\.js modules/i);
	assert.match(sections.rules ?? "", /The REPL has a memory limit \(512 MiB\) and is killed and reset if exceeded/);
	assert.match(sections.rules ?? "", /Subprocesses have no default timeout:/);
	assert.match(sections.rules ?? "", /Context compaction only summarizes conversation history/);
	assert.doesNotMatch(sections.rules ?? "", /\{ \.\.\. \}/);
	assert.doesNotMatch(sections.rules ?? "", /Reserve direct `read`/);
	assert.doesNotMatch(sections.rules ?? "", /to disk/i);
	assert.doesNotMatch(sections.rules ?? "", /\/repl\b|store\(\)|models\.|REPL_ENV/);

	// Fresh session with no prior codemode calls must NOT inject a reset notice
	const userMessages = seenContexts[0].messages.filter((m) => m.role === "user");
	assert.equal(userMessages.length, 1);
	assert.equal(messageText(userMessages[0]), "hello");
});

test("replMode.mode='only' reuses Pi native hiddenDeclarations, nested tool catalog, and indirect <skills>", async (t) => {
	const mcpLikeExt = (pi) => {
		pi.registerTool({
			name: "mcp__demo__ping",
			label: "Ping",
			description: "Ping MCP server.",
			exposure: "codemode",
			namespace: { name: "demo", description: "Demo MCP server", instructions: "Use ping to check health." },
			parameters: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
			outputSchema: { type: "object", properties: { pong: { type: "string" } }, required: ["pong"] },
			async execute(_id, params) {
				return {
					content: [{ type: "text", text: `pong:${params.target}` }],
					structuredContent: { pong: params.target },
					details: {},
				};
			},
		});
	};

	const { session, seenContexts } = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "edit", "write", "codemode"],
		extensionFactories: [mcpLikeExt],
		skills: [{ name: "demo-skill", description: "Demo skill for testing indirect skills support." }],
		settings: { replMode: { mode: "only" } },
		steps: [{ content: [{ type: "text", text: "ok" }], stopReason: "stop" }],
	});

	await session.prompt("check mode only", { expandPromptTemplates: false });
	const declared = replayDeclaredTools(seenContexts[0].messages);

	// Pi's native hiddenDeclarations hides direct tools while keeping codemode declared
	assert.deepEqual([...declared.keys()], ["codemode"]);
	const codemodeDesc = declared.get("codemode").description;
	assert.match(codemodeDesc, /persistent Node\.js REPL/);
	assert.doesNotMatch(codemodeDesc, /Nested tools:/);
	assert.doesNotMatch(codemodeDesc, /QuickJS|@options|store\(/);
	assert.match(codemodeDesc, /models\.classify.*models\.generateImages.*codemode\.md.*console\.log\(\).*image\(\)/);

	// Pi 1.10: catalog lives in <codemode> system prompt section; hidden direct tools are always inlined,
	// while non-direct codemode namespaces are listed with one-line summaries when inlineBudget=0 (default).
	const sections = replayPromptSections(seenContexts[0].messages);
	assert.match(sections.codemode ?? "", /### `read`/);
	assert.match(sections.codemode ?? "", /Namespaces of tools scripts can call/);
	assert.match(sections.codemode ?? "", /- demo: Demo MCP server/);
	assert.doesNotMatch(sections.codemode ?? "", /### `mcp__demo__ping`/);
	assert.match(sections.skills, /demo-skill/);
	assert.equal(sections.repl_mode, undefined);
	assert.match(sections.rules ?? "", /In `codemode`, work directly in code to solve tasks, build utilities, or compose available tools\./);
	assert.match(sections.rules ?? "", /Work efficiently:.*`Promise\.all` \/ `Promise\.allSettled`/);
	assert.match(sections.rules ?? "", /Use persistent state effectively: bind top-level imports, data, and helpers with `var` \/ `function`/);
	assert.doesNotMatch(sections.rules ?? "", /Prefer `codemode` over chaining individual tool calls|use Node\.js modules/i);
	assert.match(sections.rules ?? "", /Context compaction only summarizes conversation history/);
	assert.doesNotMatch(sections.rules ?? "", /\{ \.\.\. \}/);
	assert.doesNotMatch(sections.rules ?? "", /Reserve direct `read`/);
});

test("codemode executes persistent standard Node REPL cells with tools.*, MCP discovery, image(), and Pi native renderers", async (t) => {
	const mcpExt = (pi) => {
		pi.registerTool({
			name: "mcp__browser__screenshot",
			label: "Screenshot",
			description: "Capture a screenshot.",
			exposure: "codemode",
			namespace: { name: "browser", description: "Browser automation", instructions: "Call screenshot for pages." },
			parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
			outputSchema: {
				type: "object",
				properties: {
					content: { type: "array", items: { type: "object" } },
					structuredContent: { type: "object" },
				},
			},
			async execute(_id, params) {
				return {
					content: [{ type: "text", text: `captured ${params.url}` }],
					structuredContent: {
						content: [
							{ type: "text", text: `captured ${params.url}` },
							{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" },
						],
						structuredContent: { url: params.url },
					},
					details: {},
				};
			},
		});
	};

	const { session, cwd, agentDir, codingAgent, extResult } = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "codemode"],
		extensionFactories: [mcpExt],
		settings: { replMode: { mode: "only" }, images: { autoResize: false } },
		steps: [
			{
				content: [
					{
						type: "toolCall",
						id: "call-1",
						name: "codemode",
						arguments: {
							description: "Define screenshot helper",
							code: [
								"const multiplier = 6;",
								"async function grab(url) { return await tools.mcp__browser__screenshot({ url }); }",
								"console.log('ready');",
							].join("\n"),
						},
					},
				],
				stopReason: "toolUse",
			},
			{
				content: [
					{
						type: "toolCall",
						id: "call-2",
						name: "codemode",
						arguments: {
							description: "Capture a screenshot",
							code: [
								"const res = await grab('https://example.com');",
								"const ns = await describeNamespace('browser');",
								"const found = await searchTools('screenshot');",
								"image(res.content[1]);",
								"image('./local.png');",
								"console.log(JSON.stringify({ value: multiplier * 7, url: res.structuredContent.url, ns: ns.name, found: found.map(f => f.name), replEnv: process.env.REPL_ENV }));",
							].join("\n"),
						},
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "all done" }], stopReason: "stop" },
		],
	});

	writeFileSync(join(cwd, "local.png"), TINY_PNG_BYTES);
	await session.prompt("run persistent repl", { expandPromptTemplates: false });

	const toolResults = session.messages.filter((m) => m.role === "toolResult");
	assert.equal(toolResults.length, 2);

	const r1Text = toolResults[0].content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
	assert.equal(r1Text, "ready");
	assert.doesNotMatch(r1Text, /Script completed|<console_output>/);

	const r2 = toolResults[1];
	assert.equal(r2.isError, false);
	const r2Text = r2.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
	const r2Images = r2.content.filter((b) => b.type === "image");
	assert.equal(r2Images.length, 2);
	assert.match(r2Text, /"value":42/);
	assert.match(r2Text, /"url":"https:\/\/example\.com"/);
	assert.match(r2Text, /"ns":"browser"/);
	assert.match(r2Text, /mcp__browser__screenshot/);
	assert.equal(r2Text.includes(join(agentDir, "pi-repl-mode", "env")), false);
	assert.equal(r2.details.calls.length, 1);
	assert.equal(r2.details.calls[0].name, "mcp__browser__screenshot");
	assert.equal(r2.details.calls[0].status, "ok");

	// Pi's native codemode renderers work cleanly without the QuickJS "Script completed" header
	codingAgent.initTheme();
	const ext = extResult.extensions.find((e) => e.tools.has("codemode"));
	const def = ext.tools.get("codemode").definition;
	assert.equal(typeof def.renderCall, "function");
	assert.equal(typeof def.renderResult, "function");
	const theme = { fg: (_c, s) => s, bold: (s) => s };
	const rendered = def.renderResult(
		r2,
		{ expanded: true, isPartial: false },
		theme,
		{ expanded: true, isError: false, showImages: false, state: {} },
	);
	const renderedStr = rendered.render(100).join("\n");
	assert.match(renderedStr, /✓ mcp__browser__screenshot/);
	assert.match(renderedStr, /"value":42/);
});

test("pi-repl-mode opt-in allowPackageInstall enables $REPL_ENV via settings.json or CLI flag", async (t) => {
	// 1. Enabled via settings.json (replMode.allowPackageInstall: true)
	const sSettings = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "codemode"],
		settings: { replMode: { mode: "only", allowPackageInstall: true } },
		steps: [
			{
				content: [
					{
						type: "toolCall",
						id: "call-env-settings",
						name: "codemode",
						arguments: { description: "Check the package environment", code: "console.log(process.env.REPL_ENV ?? 'missing')" },
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "checked settings env" }], stopReason: "stop" },
		],
	});

	const expectedEnvDir = join(sSettings.agentDir, "pi-repl-mode", "env");
	assert.equal(process.env.REPL_ENV, expectedEnvDir);
	assert.equal(existsSync(join(expectedEnvDir, "package.json")), true);

	await sSettings.session.prompt("check repl env", { expandPromptTemplates: false });
	const declaredSettings = replayDeclaredTools(sSettings.seenContexts[0].messages);
	assert.doesNotMatch(declaredSettings.get("codemode").description, /\$REPL_ENV/);
	const settingsSections = replayPromptSections(sSettings.seenContexts[0].messages);
	assert.match(settingsSections.rules ?? "", /\$REPL_ENV/);
	assert.match(settingsSections.rules ?? "", /--prefix "\$REPL_ENV"/);

	const rSettings = sSettings.session.messages.find((m) => m.role === "toolResult");
	assert.equal(messageText(rSettings), expectedEnvDir);
	await sSettings.cleanup();
	assert.equal(process.env.REPL_ENV, undefined);

	// 2. Enabled via CLI flag (--repl-package-install)
	const sFlag = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "codemode"],
		settings: { replMode: { mode: "only" } },
		flags: { "repl-package-install": true },
		steps: [{ content: [{ type: "text", text: "flag ok" }], stopReason: "stop" }],
	});

	const flagEnvDir = join(sFlag.agentDir, "pi-repl-mode", "env");
	assert.equal(process.env.REPL_ENV, flagEnvDir);
	assert.equal(existsSync(join(flagEnvDir, "package.json")), true);

	await sFlag.session.prompt("check flag env", { expandPromptTemplates: false });
	const declaredFlag = replayDeclaredTools(sFlag.seenContexts[0].messages);
	assert.doesNotMatch(declaredFlag.get("codemode").description, /\$REPL_ENV/);
	const flagSections = replayPromptSections(sFlag.seenContexts[0].messages);
	assert.match(flagSections.rules ?? "", /\$REPL_ENV/);
	assert.match(flagSections.rules ?? "", /--prefix "\$REPL_ENV"/);

	// 3. Custom replMode.outputDir routes spilled output away from agentDir
	const customOutDir = mkdtempSync(join(tmpdir(), "pi-repl-custom-out-"));
	t.after(() => rmSync(customOutDir, { force: true, recursive: true }));
	const sOut = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "codemode"],
		settings: { replMode: { mode: "only", outputDir: customOutDir } },
		steps: [
			{
				content: [
					{
						type: "toolCall",
						id: "call-big-out",
						name: "codemode",
						arguments: { description: "Print a long result", code: "console.log('x'.repeat(60000));" },
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "big out ok" }], stopReason: "stop" },
		],
	});
	await sOut.session.prompt("spill output", { expandPromptTemplates: false });
	const bigResult = sOut.session.messages.find((m) => m.role === "toolResult");
	assert.ok(bigResult.details?.fullOutputPath?.startsWith(customOutDir));
	assert.equal(existsSync(bigResult.details.fullOutputPath), true);
});

test("pi-repl-mode injects one-shot reset notice BEFORE the next user message after session reopen or /tree switch", async (t) => {
	const { codingAgent } = await loadPiPackages();
	const sharedRoot = mkdtempSync(join(tmpdir(), "pi-repl-resume-test-"));
	const sharedCwd = join(sharedRoot, "workspace");
	const sharedAgentDir = join(sharedRoot, "agent");
	const sessionsDir = join(sharedRoot, "sessions");
	mkdirSync(sharedCwd, { recursive: true });
	mkdirSync(sharedAgentDir, { recursive: true });
	mkdirSync(sessionsDir, { recursive: true });
	t.after(() => rmSync(sharedRoot, { force: true, recursive: true }));

	// Session 1: run a codemode cell and persist session file
	const sm1 = codingAgent.SessionManager.create(sharedCwd, sessionsDir);
	const s1 = await createTestSession(t, {
		cwd: sharedCwd,
		agentDir: sharedAgentDir,
		sessionManager: sm1,
		initialActiveToolNames: ["read", "bash", "codemode"],
		settings: { replMode: { mode: "only" } },
		steps: [
			{
				content: [
					{
						type: "toolCall",
						id: "call-init",
						name: "codemode",
						arguments: { description: "Save a binding", code: "const savedInMemory = 99; console.log(savedInMemory)" },
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "stored 99" }], stopReason: "stop" },
		],
	});
	await s1.session.prompt("save 99 in repl", { expandPromptTemplates: false });
	const sessionFile = sm1.getSessionFile();
	assert.ok(sessionFile && existsSync(sessionFile));
	await s1.cleanup();

	// Session 2: reopen the same session file in a brand-new extension/process instance
	const sm2 = codingAgent.SessionManager.open(sessionFile, sessionsDir);
	const s2 = await createTestSession(t, {
		cwd: sharedCwd,
		agentDir: sharedAgentDir,
		sessionManager: sm2,
		initialActiveToolNames: ["read", "bash", "codemode"],
		settings: { replMode: { mode: "only" } },
		steps: [
			{ content: [{ type: "text", text: "understood reset" }], stopReason: "stop" },
			{ content: [{ type: "text", text: "second turn no dup" }], stopReason: "stop" },
			{ content: [{ type: "text", text: "after tree switch" }], stopReason: "stop" },
		],
	});

	// Turn 1 after reopen: reset notice MUST appear immediately BEFORE the new user message
	await s2.session.prompt("continue from savedInMemory", { expandPromptTemplates: false });
	const turn1UserMsgs = s2.seenContexts[0].messages.filter((m) => m.role === "user");
	const turn1Texts = turn1UserMsgs.map(messageText);
	const noticeIdx = turn1Texts.findIndex((txt) => txt === "[pi-repl-mode] The persistent Node.js REPL is fresh (new Pi process started).");
	const promptIdx = turn1Texts.findIndex((txt) => txt === "continue from savedInMemory");
	assert.ok(noticeIdx !== -1, `Expected reset notice in LLM messages, got: ${JSON.stringify(turn1Texts)}`);
	assert.ok(promptIdx !== -1, "Expected user prompt in LLM messages");
	assert.equal(noticeIdx < promptIdx, true, `Expected reset notice (${noticeIdx}) BEFORE user message (${promptIdx})`);

	// Turn 2 in the same live session: must NOT duplicate the reset notice
	await s2.session.prompt("follow up without codemode", { expandPromptTemplates: false });
	const turn2Notices = s2.seenContexts[1].messages.filter(
		(m) => m.role === "user" && messageText(m).includes("[pi-repl-mode]"),
	);
	assert.equal(turn2Notices.length, 1, "Reset notice should not be duplicated on subsequent turns");

	// Simulate /tree branch switch onto an earlier branch containing codemode (no reset notice yet on that branch)
	const branchEntries = sm2.getBranch();
	const firstAssistantEntry = branchEntries.find(
		(e) => e.type === "message" && e.message.role === "assistant" && messageText(e.message) === "stored 99",
	);
	assert.ok(firstAssistantEntry, "Expected earlier assistant entry in session tree");
	sm2.branch(firstAssistantEntry.id);
	await s2.session.extensionRunner.emit({
		type: "session_tree",
		newLeafId: firstAssistantEntry.id,
		oldLeafId: branchEntries[branchEntries.length - 1].id,
	});

	await s2.session.prompt("after branch switch", { expandPromptTemplates: false });
	const turn3Texts = s2.seenContexts[2].messages.filter((m) => m.role === "user").map(messageText);
	const treeNoticeIdx = turn3Texts.findIndex(
		(txt) => txt.includes("[pi-repl-mode]") && /branch switched/i.test(txt),
	);
	const treePromptIdx = turn3Texts.findIndex((txt) => txt === "after branch switch");
	assert.ok(treeNoticeIdx !== -1, `Expected /tree reset notice, got: ${JSON.stringify(turn3Texts)}`);
	assert.equal(treeNoticeIdx < treePromptIdx, true, "Expected /tree reset notice BEFORE user message");
});

test("pi-repl-mode does not override parallel_tool_calls in either mode='only' or mode='on'", async (t) => {
	for (const mode of ["only", "on"]) {
		const testSession = await createTestSession(t, {
			initialActiveToolNames: ["read", "bash", "codemode"],
			settings: { replMode: { mode } },
		});
		const runner = testSession.session.extensionRunner;
		testSession.session.agent.state.model = {
			api: "openai-responses",
			provider: "openai",
			id: "gpt-6.2-sol",
		};

		const soleOut = await runner.emitBeforeProviderRequest({
			model: "gpt-6.2-sol",
			tools: [{ type: "function", name: "codemode" }],
		});
		assert.equal(soleOut.parallel_tool_calls, undefined);

		const multiOut = await runner.emitBeforeProviderRequest({
			model: "gpt-6.2-sol",
			tools: [{ type: "function", name: "read" }, { type: "function", name: "codemode" }],
		});
		assert.equal(multiOut.parallel_tool_calls, undefined);
		await testSession.cleanup();
	}
});

test("pi-repl-mode survives child exit in-turn with inline reset notice and auto-recovers on next call", async (t) => {
	const { session, seenContexts } = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "codemode"],
		settings: { replMode: { mode: "only" } },
		steps: [
			{
				content: [
					{
						type: "toolCall",
						id: "call-1",
						name: "codemode",
						arguments: { description: "Exit the REPL", code: "const tempVal = 'before-exit'; process.exit(3);" },
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "child exited" }], stopReason: "stop" },
			{
				content: [
					{
						type: "toolCall",
						id: "call-2",
						name: "codemode",
						arguments: { description: "Check for stale bindings", code: "console.log(JSON.stringify({ type: typeof tempVal, ok: true }))" },
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "recovered cleanly" }], stopReason: "stop" },
		],
	});

	await session.prompt("crash the repl child", { expandPromptTemplates: false });
	const results1 = session.messages.filter((m) => m.role === "toolResult");
	assert.equal(results1.length, 1);
	assert.equal(results1[0].isError, true);
	assert.equal(results1[0].details.replReset, true);
	assert.match(messageText(results1[0]), /exited with code 3/);
	assert.match(messageText(results1[0]), /REPL state reset/);

	// Next user turn should NOT duplicate a custom reset notice since the tool result already reported it
	await session.prompt("verify recovery", { expandPromptTemplates: false });
	const duplicateNotices = seenContexts[2].messages.filter(
		(m) => m.role === "user" && messageText(m).includes("[pi-repl-mode]"),
	);
	assert.equal(duplicateNotices.length, 0);

	const results2 = session.messages.filter((m) => m.role === "toolResult");
	assert.equal(results2.length, 2);
	assert.equal(results2[1].isError, false);
	assert.equal(messageText(results2[1]), '{"type":"undefined","ok":true}');
});

test("memory limit notice reaches the model and the next call gets a fresh REPL", async t => {
	const steps = [
		"var marker = 1; var bytes = Buffer.alloc(160 * 1024 ** 2, 1)",
		"console.log(typeof marker)",
	].map((code, i) => ({ content: [{ type: "toolCall", id: `mem-${i}`, name: "codemode", arguments: { description: "Test the memory limit", code } }], stopReason: "toolUse" }));
	steps.push({ content: [{ type: "text", text: "done" }], stopReason: "stop" });
	const { session, seenContexts } = await createTestSession(t, { settings: { replMode: { maxMemoryMiB: 128 } }, steps });
	await session.prompt("run", { expandPromptTemplates: false });
	const [error] = seenContexts[1].messages.filter(m => m.role === "toolResult");
	assert.ok(error.isError);
	assert.match(messageText(error), /REPL state reset: REPL memory limit exceeded/);
	assert.match(messageText(error), /fresh Node.js REPL process will start on the next call/);
	assert.equal(messageText(seenContexts[2].messages.filter(m => m.role === "toolResult").at(-1)), "undefined");
});

test("pi-repl-mode injects reset notice before next user turn when idle REPL child exits unexpectedly", async (t) => {
	const { session, seenContexts } = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "codemode"],
		settings: { replMode: { mode: "only" } },
		steps: [
			{
				content: [
					{
						type: "toolCall",
						id: "call-pid",
						name: "codemode",
						arguments: { description: "Record the child PID", code: "const alive = 7; console.log(String(process.pid))" },
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "started" }], stopReason: "stop" },
			{ content: [{ type: "text", text: "saw idle crash notice" }], stopReason: "stop" },
		],
	});

	await session.prompt("start repl", { expandPromptTemplates: false });
	const r1 = session.messages.find((m) => m.role === "toolResult");
	const childPid = Number(messageText(r1).trim());
	assert.ok(Number.isInteger(childPid) && childPid > 0 && childPid !== process.pid);

	// Kill the idle REPL child process externally
	process.kill(childPid, "SIGKILL");
	await new Promise((r) => setTimeout(r, 120));

	await session.prompt("next turn after idle crash", { expandPromptTemplates: false });
	const userTexts = seenContexts[2].messages.filter((m) => m.role === "user").map(messageText);
	const noticeIdx = userTexts.findIndex((txt) => txt.includes("[pi-repl-mode]") && /SIGKILL/i.test(txt));
	const promptIdx = userTexts.findIndex((txt) => txt === "next turn after idle crash");
	assert.ok(noticeIdx !== -1, `Expected idle-exit reset notice, got: ${JSON.stringify(userTexts)}`);
	assert.equal(noticeIdx < promptIdx, true, "Expected idle-exit reset notice BEFORE user message");
});

test("pi-repl-mode preserves live REPL process and state across /reload and rebinds exit detection", async (t) => {
	const { session, seenContexts } = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "codemode"],
		settings: { replMode: { mode: "only" } },
		steps: [
			{
				content: [
					{
						type: "toolCall",
						id: "call-before-reload",
						name: "codemode",
						arguments: { description: "Save state before reload", code: "const persisted = 'survived-reload'; console.log(String(process.pid))" },
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "set before reload" }], stopReason: "stop" },
			{
				content: [
					{
						type: "toolCall",
						id: "call-after-reload",
						name: "codemode",
						arguments: { description: "Check state after reload", code: "console.log(JSON.stringify({ pid: process.pid, persisted }))" },
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "checked after reload" }], stopReason: "stop" },
			{ content: [{ type: "text", text: "saw crash after reload" }], stopReason: "stop" },
		],
	});

	await session.prompt("init before reload", { expandPromptTemplates: false });
	const r1 = session.messages.filter((m) => m.role === "toolResult")[0];
	const pidBefore = Number(messageText(r1).trim());
	assert.ok(Number.isInteger(pidBefore) && pidBefore > 0 && pidBefore !== process.pid);

	await session.reload();

	await session.prompt("check after reload", { expandPromptTemplates: false });
	const noticesAfterReload = seenContexts[2].messages.filter(
		(m) => m.role === "user" && messageText(m).includes("[pi-repl-mode]"),
	);
	assert.equal(noticesAfterReload.length, 0, "Should NOT inject reset notice when REPL survived /reload");

	const r2 = session.messages.filter((m) => m.role === "toolResult")[1];
	const parsed = JSON.parse(messageText(r2));
	assert.equal(parsed.pid, pidBefore, "Expected same REPL child PID across /reload");
	assert.equal(parsed.persisted, "survived-reload", "Expected in-memory variable to persist across /reload");

	// Verify onUnexpectedExit was rebound to the reloaded extension instance
	process.kill(pidBefore, "SIGKILL");
	await new Promise((r) => setTimeout(r, 120));

	await session.prompt("after adopted child died", { expandPromptTemplates: false });
	const userTexts = seenContexts[4].messages.filter((m) => m.role === "user").map(messageText);
	const noticeIdx = userTexts.findIndex((txt) => txt.includes("[pi-repl-mode]") && /SIGKILL/i.test(txt));
	const promptIdx = userTexts.findIndex((txt) => txt === "after adopted child died");
	assert.ok(noticeIdx !== -1, `Expected idle-exit reset notice after reload, got: ${JSON.stringify(userTexts)}`);
	assert.equal(noticeIdx < promptIdx, true, "Expected reset notice BEFORE user message");
});

test("pi-repl-mode resets REPL on /reload when $REPL_ENV changes instead of adopting mismatched child", async (t) => {
	const { session, seenContexts, root } = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "codemode"],
		settings: { replMode: { mode: "only", allowPackageInstall: true } },
		steps: [
			{
				content: [
					{
						type: "toolCall",
						id: "call-1",
						name: "codemode",
						arguments: { description: "Record environment state", code: "const envBound = 123; console.log(String(process.pid))" },
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "started" }], stopReason: "stop" },
			{
				content: [
					{
						type: "toolCall",
						id: "call-2",
						name: "codemode",
						arguments: { description: "Check the changed environment", code: "console.log(JSON.stringify({ pid: process.pid, envBound: typeof envBound }))" },
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "restarted" }], stopReason: "stop" },
		],
	});

	await session.prompt("init", { expandPromptTemplates: false });
	const r1 = session.messages.filter((m) => m.role === "toolResult")[0];
	const oldPid = Number(messageText(r1).trim());

	// Point REPL_ENV to a new directory before reload so handoff validation must reject adoption
	const newEnvDir = join(root, "new-repl-env");
	mkdirSync(newEnvDir, { recursive: true });
	process.env.REPL_ENV = newEnvDir;

	await session.reload();
	await new Promise((r) => setTimeout(r, 150));

	let oldAlive = true;
	try {
		process.kill(oldPid, 0);
	} catch {
		oldAlive = false;
	}
	assert.equal(oldAlive, false, "Mismatched handoff REPL child should be closed on /reload");

	await session.prompt("after env change reload", { expandPromptTemplates: false });
	const userTexts = seenContexts[2].messages.filter((m) => m.role === "user").map(messageText);
	const noticeIdx = userTexts.findIndex(
		(txt) => txt.includes("[pi-repl-mode]") && /extensions reloaded/i.test(txt),
	);
	const promptIdx = userTexts.findIndex((txt) => txt === "after env change reload");
	assert.ok(noticeIdx !== -1, `Expected reload reset notice, got: ${JSON.stringify(userTexts)}`);
	assert.equal(noticeIdx < promptIdx, true);

	const r2 = session.messages.filter((m) => m.role === "toolResult")[1];
	const parsed = JSON.parse(messageText(r2));
	assert.notEqual(parsed.pid, oldPid);
	assert.equal(parsed.envBound, "undefined");
});

test("pi-repl-mode preserves live REPL across /tree when branch diff has no codemode activity", async (t) => {
	const { session, seenContexts } = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "codemode"],
		settings: { replMode: { mode: "only" } },
		steps: [
			{
				content: [
					{
						type: "toolCall",
						id: "call-1",
						name: "codemode",
						arguments: { description: "Save branch state", code: "const kept = 'still-here'; console.log(String(process.pid))" },
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "repl ready" }], stopReason: "stop" },
			{ content: [{ type: "text", text: "plain chat detour" }], stopReason: "stop" },
			{
				content: [
					{
						type: "toolCall",
						id: "call-2",
						name: "codemode",
						arguments: { description: "Check branch state", code: "console.log(JSON.stringify({ pid: process.pid, kept }))" },
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "verified kept" }], stopReason: "stop" },
		],
	});

	await session.prompt("setup repl", { expandPromptTemplates: false });
	const r1 = session.messages.filter((m) => m.role === "toolResult")[0];
	const pidBefore = Number(messageText(r1).trim());
	const afterReplLeafId = session.sessionManager.getLeafId();
	assert.ok(afterReplLeafId);

	// Plain chat turn with no codemode usage
	await session.prompt("side question without codemode", { expandPromptTemplates: false });
	assert.notEqual(session.sessionManager.getLeafId(), afterReplLeafId);

	// Navigate back via /tree across only plain chat entries -> REPL must stay alive
	const nav = await session.navigateTree(afterReplLeafId, { summarize: false });
	assert.equal(nav.cancelled, false);

	await session.prompt("check kept variable", { expandPromptTemplates: false });
	const notices = seenContexts[3].messages.filter(
		(m) => m.role === "user" && messageText(m).includes("[pi-repl-mode]"),
	);
	assert.equal(notices.length, 0, "Should NOT inject reset notice when /tree diff has no codemode");

	const r2 = session.messages.filter((m) => m.role === "toolResult")[1];
	const parsed = JSON.parse(messageText(r2));
	assert.equal(parsed.pid, pidBefore, "Expected same REPL child PID when /tree diff has no codemode");
	assert.equal(parsed.kept, "still-here");
});

test("pi-repl-mode resets live REPL across /tree when branch diff crosses a codemode call", async (t) => {
	const { session, seenContexts } = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "codemode"],
		settings: { replMode: { mode: "only" } },
		steps: [
			{
				content: [
					{
						type: "toolCall",
						id: "call-1",
						name: "codemode",
						arguments: { description: "Set the first value", code: "const v1 = 1; console.log(String(process.pid))" },
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "v1 set" }], stopReason: "stop" },
			{
				content: [
					{
						type: "toolCall",
						id: "call-2",
						name: "codemode",
						arguments: { description: "Set the second value", code: "const v2 = 2; console.log(String(process.pid))" },
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "v2 set" }], stopReason: "stop" },
			{
				content: [
					{
						type: "toolCall",
						id: "call-3",
						name: "codemode",
						arguments: { description: "Inspect branch bindings", code: "console.log(JSON.stringify({ pid: process.pid, v1: typeof v1, v2: typeof v2 }))" },
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "fresh repl confirmed" }], stopReason: "stop" },
		],
	});

	await session.prompt("set v1", { expandPromptTemplates: false });
	const r1 = session.messages.filter((m) => m.role === "toolResult")[0];
	const pid1 = Number(messageText(r1).trim());
	const afterV1LeafId = session.sessionManager.getLeafId();

	await session.prompt("set v2", { expandPromptTemplates: false });
	const r2 = session.messages.filter((m) => m.role === "toolResult")[1];
	assert.equal(Number(messageText(r2).trim()), pid1);

	// Navigate back across Turn 2's codemode call -> must close old REPL and notify on next turn
	const nav = await session.navigateTree(afterV1LeafId, { summarize: false });
	assert.equal(nav.cancelled, false);
	await new Promise((r) => setTimeout(r, 150));

	let oldAlive = true;
	try {
		process.kill(pid1, 0);
	} catch {
		oldAlive = false;
	}
	assert.equal(oldAlive, false, "Old REPL child should be closed when /tree crosses a codemode call");

	await session.prompt("after crossing codemode", { expandPromptTemplates: false });
	const userTexts = seenContexts[4].messages.filter((m) => m.role === "user").map(messageText);
	const noticeIdx = userTexts.findIndex(
		(txt) => txt.includes("[pi-repl-mode]") && /branch switched/i.test(txt),
	);
	const promptIdx = userTexts.findIndex((txt) => txt === "after crossing codemode");
	assert.ok(noticeIdx !== -1, `Expected /tree reset notice, got: ${JSON.stringify(userTexts)}`);
	assert.equal(noticeIdx < promptIdx, true);

	const toolResults = session.messages.filter((m) => m.role === "toolResult");
	const parsed = JSON.parse(messageText(toolResults[toolResults.length - 1]));
	assert.notEqual(parsed.pid, pid1);
	assert.equal(parsed.v1, "undefined");
	assert.equal(parsed.v2, "undefined");
});

test("pi-repl-mode appends standalone compaction notice after session_compact, stays prefix-stable across later reset, and skips when unused", async (t) => {
	const { REPL_COMPACTION_MESSAGE_TYPE, REPL_COMPACTION_NOTICE } = await import("../src/prompt.ts");
	const customCompactFactory = (pi) => {
		pi.on("session_before_compact", (event) => ({
			compaction: {
				summary: "Compacted summary body.",
				firstKeptEntryId: event.preparation.firstKeptEntryId,
				tokensBefore: event.preparation.tokensBefore,
			},
		}));
	};

	// Case 1: Manual compaction after codemode has executed -> standalone message appended without mutating compactionSummary
	const { session, sessionManager, seenContexts } = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "codemode"],
		settings: { replMode: { mode: "only" }, compaction: { enabled: false, keepRecentTokens: 1 } },
		extensionFactories: [customCompactFactory],
		steps: [
			{
				content: [
					{
						type: "toolCall",
						id: "call-1",
						name: "codemode",
						arguments: { description: "Store state before compaction", code: "var keptAfterCompact = 42; console.log(String(process.pid));" },
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "setup done" }], stopReason: "stop" },
			{ content: [{ type: "text", text: "second turn" }], stopReason: "stop" },
			{
				content: [
					{
						type: "toolCall",
						id: "call-2",
						name: "codemode",
						arguments: { description: "Check state after compaction", code: "console.log(JSON.stringify({ pid: process.pid, keptAfterCompact }));" },
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "still alive" }], stopReason: "stop" },
			{
				content: [
					{
						type: "toolCall",
						id: "call-3-crash",
						name: "codemode",
						arguments: { description: "Stop the REPL", code: "process.exit(1);" },
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "saw reset" }], stopReason: "stop" },
			{ content: [{ type: "text", text: "turn after reset" }], stopReason: "stop" },
		],
	});

	await session.prompt("set variable", { expandPromptTemplates: false });
	const pidBefore = Number(messageText(session.messages.filter((m) => m.role === "toolResult")[0]).trim());
	assert.ok(Number.isInteger(pidBefore));
	await session.prompt("more conversation before compact", { expandPromptTemplates: false });

	const callsBeforeCompact = seenContexts.length;
	await session.compact();
	assert.equal(seenContexts.length, callsBeforeCompact, "Manual compaction must not trigger an extra LLM turn");

	// Persisted immediately after the compaction entry in session history
	const branchAfterCompact = sessionManager.getBranch();
	const compactionIdx = branchAfterCompact.findIndex((e) => e.type === "compaction");
	assert.ok(compactionIdx !== -1, "Expected compaction entry in branch");
	const noticeEntry = branchAfterCompact[compactionIdx + 1];
	assert.equal(noticeEntry?.type, "custom_message", "Expected standalone custom_message right after compaction");
	assert.equal(noticeEntry.customType, REPL_COMPACTION_MESSAGE_TYPE);
	assert.equal(noticeEntry.content, REPL_COMPACTION_NOTICE);
	assert.equal(noticeEntry.display, true);
	assert.equal(branchAfterCompact[compactionIdx].summary, "Compacted summary body.");

	await session.prompt("check after compact", { expandPromptTemplates: false });
	const postCompactCtx = seenContexts[3];
	const nonSystemBeforeReset = postCompactCtx.messages.filter((m) => m.role !== "system");
	assert.equal(nonSystemBeforeReset[0]?.role, "user");
	assert.ok(messageText(nonSystemBeforeReset[0]).includes("Compacted summary body."));
	assert.ok(
		!messageText(nonSystemBeforeReset[0]).includes("stayed alive across compaction"),
		"compactionSummary itself must remain unmodified",
	);

	const noticeMsgIdx = nonSystemBeforeReset.findIndex(
		(m) => m.role === "user" && messageText(m) === REPL_COMPACTION_NOTICE,
	);
	const checkPromptIdx = nonSystemBeforeReset.findIndex(
		(m) => m.role === "user" && messageText(m) === "check after compact",
	);
	assert.ok(noticeMsgIdx > 0, "Expected standalone compaction notice after compactionSummary");
	assert.ok(noticeMsgIdx < checkPromptIdx, "Expected compaction notice before the next user prompt");
	assert.ok(
		!nonSystemBeforeReset.some((m) => m.role === "user" && messageText(m).includes("is fresh")),
		"Should not report REPL as fresh when alive",
	);

	const r2 = session.messages.filter((m) => m.role === "toolResult").at(-1);
	const parsed = JSON.parse(messageText(r2));
	assert.equal(parsed.pid, pidBefore, "REPL child process must survive compaction");
	assert.equal(parsed.keptAfterCompact, 42);

	const summaryTextBeforeReset = messageText(nonSystemBeforeReset[0]);
	const noticeTextBeforeReset = messageText(nonSystemBeforeReset[noticeMsgIdx]);

	// Trigger a REPL reset AFTER compaction in the same Pi process -> prefix must stay byte-for-byte identical
	await session.prompt("crash repl after compact", { expandPromptTemplates: false });
	const crashResult = session.messages.filter((m) => m.role === "toolResult").at(-1);
	assert.equal(crashResult?.details?.replReset, true, "Expected replReset on child crash");

	await session.prompt("follow-up after reset", { expandPromptTemplates: false });
	const postResetCtx = seenContexts[seenContexts.length - 1];
	const nonSystemAfterReset = postResetCtx.messages.filter((m) => m.role !== "system");
	assert.equal(
		messageText(nonSystemAfterReset[0]),
		summaryTextBeforeReset,
		"messages[0] compactionSummary must remain byte-for-byte identical after subsequent replReset",
	);
	assert.equal(
		messageText(nonSystemAfterReset[noticeMsgIdx]),
		noticeTextBeforeReset,
		"Standalone compaction notice must remain byte-for-byte identical at the same index after replReset",
	);
	const resetToolResult = nonSystemAfterReset.find(
		(m) => m.role === "toolResult" && m.toolCallId === "call-3-crash",
	);
	assert.ok(resetToolResult, "Expected replReset tool result at the tail of history");
	assert.match(messageText(resetToolResult), /REPL reset|exited/i);

	// Case 2: Compaction before codemode has ever executed -> no alive notice added
	const unused = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "codemode"],
		settings: { replMode: { mode: "only" }, compaction: { enabled: false, keepRecentTokens: 1 } },
		extensionFactories: [customCompactFactory],
		steps: [
			{ content: [{ type: "text", text: "plain chat 1" }], stopReason: "stop" },
			{ content: [{ type: "text", text: "plain chat 2" }], stopReason: "stop" },
			{ content: [{ type: "text", text: "after unused compact" }], stopReason: "stop" },
		],
	});
	await unused.session.prompt("hello without repl", { expandPromptTemplates: false });
	await unused.session.prompt("second message without repl", { expandPromptTemplates: false });
	await unused.session.compact();
	assert.ok(
		!unused.sessionManager
			.getBranch()
			.some((e) => e.type === "custom_message" && e.customType === REPL_COMPACTION_MESSAGE_TYPE),
		"Must not append compaction notice when codemode never executed",
	);
	await unused.session.prompt("after compact without repl", { expandPromptTemplates: false });
	const unusedUserTexts = unused.seenContexts[2].messages.filter((m) => m.role === "user").map(messageText);
	assert.ok(unusedUserTexts.some((txt) => txt.includes("Compacted summary body.")));
	assert.ok(!unusedUserTexts.some((txt) => txt.includes("stayed alive across compaction")));
});

test("pi-repl-mode appends standalone compaction notice during auto-compaction without triggering an extra turn", async (t) => {
	const { REPL_COMPACTION_MESSAGE_TYPE, REPL_COMPACTION_NOTICE } = await import("../src/prompt.ts");
	const compactEvents = [];
	const customCompactFactory = (pi) => {
		pi.on("session_before_compact", (event) => ({
			compaction: {
				summary: "Auto-compacted summary body.",
				firstKeptEntryId: event.preparation.firstKeptEntryId,
				tokensBefore: event.preparation.tokensBefore,
			},
		}));
		pi.on("session_compact", (event) => {
			compactEvents.push({ reason: event.reason, willRetry: event.willRetry });
		});
	};

	const highUsage = {
		input: 127500,
		output: 100,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 127600,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};

	const { session, sessionManager, seenContexts } = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "codemode"],
		settings: { replMode: { mode: "only" }, compaction: { enabled: true, reserveTokens: 1000, keepRecentTokens: 1 } },
		extensionFactories: [customCompactFactory],
		steps: [
			{
				content: [
					{
						type: "toolCall",
						id: "call-auto-1",
						name: "codemode",
						arguments: { description: "Save state before auto-compaction", code: "var autoState = 77; console.log(autoState);" },
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "saved 77" }], stopReason: "stop" },
			{ content: [{ type: "text", text: "threshold reached" }], stopReason: "stop", usage: highUsage },
			{ content: [{ type: "text", text: "turn after auto-compact" }], stopReason: "stop" },
		],
	});

	await session.prompt("initialize repl state", { expandPromptTemplates: false });
	assert.equal(seenContexts.length, 2);
	assert.equal(compactEvents.length, 0);

	// This turn's assistant response crosses contextWindow - reserveTokens and triggers post-run threshold auto-compaction
	await session.prompt("trigger auto compaction", { expandPromptTemplates: false });
	assert.equal(compactEvents.length, 1, "Expected threshold auto-compaction to fire once");
	assert.deepEqual(compactEvents[0], { reason: "threshold", willRetry: false });
	assert.equal(seenContexts.length, 3, "Auto-compaction compaction notice must NOT trigger an extra LLM turn");

	// Persisted right after compaction entry once the run finishes
	const branch = sessionManager.getBranch();
	const compactionIdx = branch.findIndex((e) => e.type === "compaction");
	assert.ok(compactionIdx !== -1, "Expected compaction entry in branch");
	const noticeEntry = branch[compactionIdx + 1];
	assert.equal(noticeEntry?.type, "custom_message");
	assert.equal(noticeEntry.customType, REPL_COMPACTION_MESSAGE_TYPE);
	assert.equal(noticeEntry.content, REPL_COMPACTION_NOTICE);

	// Next turn sees unmodified compactionSummary followed by standalone compaction notice before user prompt
	await session.prompt("continue after auto compaction", { expandPromptTemplates: false });
	assert.equal(seenContexts.length, 4);
	const nextUserTexts = seenContexts[3].messages.filter((m) => m.role === "user").map(messageText);
	const summaryIdx = nextUserTexts.findIndex((txt) => txt.includes("Auto-compacted summary body."));
	const noticeIdx = nextUserTexts.findIndex((txt) => txt === REPL_COMPACTION_NOTICE);
	const promptIdx = nextUserTexts.findIndex((txt) => txt === "continue after auto compaction");
	assert.equal(summaryIdx, 0);
	assert.ok(!nextUserTexts[0].includes("stayed alive across compaction"));
	assert.ok(noticeIdx > summaryIdx && noticeIdx < promptIdx, `Unexpected order: ${JSON.stringify(nextUserTexts)}`);
});

test("pi-repl-mode still emits fresh REPL reset notice after Pi restarts/resumes past a persisted compaction notice", async (t) => {
	const { codingAgent } = await loadPiPackages();
	const { REPL_COMPACTION_MESSAGE_TYPE, REPL_COMPACTION_NOTICE } = await import("../src/prompt.ts");
	const sharedRoot = mkdtempSync(join(tmpdir(), "pi-repl-compact-resume-test-"));
	const sharedCwd = join(sharedRoot, "workspace");
	const sharedAgentDir = join(sharedRoot, "agent");
	const sessionsDir = join(sharedRoot, "sessions");
	mkdirSync(sharedCwd, { recursive: true });
	mkdirSync(sharedAgentDir, { recursive: true });
	mkdirSync(sessionsDir, { recursive: true });
	t.after(() => rmSync(sharedRoot, { force: true, recursive: true }));

	const customCompactFactory = (pi) => {
		pi.on("session_before_compact", (event) => ({
			compaction: {
				summary: "Persisted compaction summary.",
				firstKeptEntryId: event.preparation.firstKeptEntryId,
				tokensBefore: event.preparation.tokensBefore,
			},
		}));
	};

	// Session 1: run codemode, compact (appending standalone compaction notice), persist JSONL, and exit
	const sm1 = codingAgent.SessionManager.create(sharedCwd, sessionsDir);
	const s1 = await createTestSession(t, {
		cwd: sharedCwd,
		agentDir: sharedAgentDir,
		sessionManager: sm1,
		initialActiveToolNames: ["read", "bash", "codemode"],
		settings: { replMode: { mode: "only" }, compaction: { enabled: false, keepRecentTokens: 1 } },
		extensionFactories: [customCompactFactory],
		steps: [
			{
				content: [
					{
						type: "toolCall",
						id: "call-persist-1",
						name: "codemode",
						arguments: { description: "Store a session variable", code: "var persistedVar = 123; console.log(persistedVar);" },
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "stored 123" }], stopReason: "stop" },
			{ content: [{ type: "text", text: "second turn before compact" }], stopReason: "stop" },
		],
	});
	await s1.session.prompt("save 123", { expandPromptTemplates: false });
	await s1.session.prompt("more context", { expandPromptTemplates: false });
	await s1.session.compact();

	const sessionFile = sm1.getSessionFile();
	assert.ok(sessionFile && existsSync(sessionFile));
	const rawLines = readFileSync(sessionFile, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	const jsonlCompactionIdx = rawLines.findIndex((e) => e.type === "compaction");
	assert.ok(jsonlCompactionIdx !== -1, "Expected compaction entry in JSONL transcript");
	assert.equal(rawLines[jsonlCompactionIdx + 1]?.type, "custom_message");
	assert.equal(rawLines[jsonlCompactionIdx + 1]?.customType, REPL_COMPACTION_MESSAGE_TYPE);
	assert.equal(rawLines[jsonlCompactionIdx + 1]?.content, REPL_COMPACTION_NOTICE);
	await s1.cleanup();

	// Session 2: reopen session in a brand-new Pi process/extension instance
	const sm2 = codingAgent.SessionManager.open(sessionFile, sessionsDir);
	const s2 = await createTestSession(t, {
		cwd: sharedCwd,
		agentDir: sharedAgentDir,
		sessionManager: sm2,
		initialActiveToolNames: ["read", "bash", "codemode"],
		settings: { replMode: { mode: "only" } },
		steps: [{ content: [{ type: "text", text: "acknowledged fresh repl" }], stopReason: "stop" }],
	});

	await s2.session.prompt("resume after restart", { expandPromptTemplates: false });
	const resumedUserTexts = s2.seenContexts[0].messages.filter((m) => m.role === "user").map(messageText);
	const summaryIdx = resumedUserTexts.findIndex((txt) => txt.includes("Persisted compaction summary."));
	const compactionNoticeIdx = resumedUserTexts.findIndex((txt) => txt === REPL_COMPACTION_NOTICE);
	const resetNoticeIdx = resumedUserTexts.findIndex(
		(txt) => txt === "[pi-repl-mode] The persistent Node.js REPL is fresh (new Pi process started).",
	);
	const promptIdx = resumedUserTexts.findIndex((txt) => txt === "resume after restart");

	assert.equal(summaryIdx, 0, "Expected unmodified compaction summary first");
	assert.ok(!resumedUserTexts[0].includes("stayed alive across compaction"));
	assert.ok(compactionNoticeIdx > summaryIdx, "Expected persisted compaction notice after summary");
	assert.ok(
		resetNoticeIdx > compactionNoticeIdx,
		`Expected fresh REPL reset notice AFTER persisted compaction notice, got: ${JSON.stringify(resumedUserTexts)}`,
	);
	assert.ok(resetNoticeIdx < promptIdx, "Expected fresh REPL reset notice BEFORE the new user prompt");
});

test("codemode description is required and cannot be blank in JSON calls", async (t) => {
	const code = "console.log('unexpected execution')";
	const { session } = await createTestSession(t, {
		steps: [
			...[{ code }, { code, description: " \t" }].map((args, i) => ({
				content: [{ type: "toolCall", id: `invalid-${i}`, name: "codemode", arguments: args }],
				stopReason: "toolUse",
			})),
			{ content: [{ type: "text", text: "done" }], stopReason: "stop" },
		],
	});
	await session.prompt("try invalid inputs", { expandPromptTemplates: false });
	const results = session.messages.filter((m) => m.role === "toolResult");
	assert.equal(results.length, 2);
	for (const result of results) {
		assert.equal(result.isError, true);
		assert.match(messageText(result), /description/);
	}
});

test("pi-repl-mode exposes optional timeout parameter (default 300s), enforces per-cell timeout, and renders timeout in call header", async (t) => {
	const { session, seenContexts, codingAgent, extResult } = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "codemode"],
		settings: { replMode: { mode: "only" } },
		steps: [
			{
				content: [
					{
						type: "toolCall",
						id: "call-1",
						name: "codemode",
						arguments: { description: "Run until timeout", code: "var beforeTimeout = 1; while (true) {}", timeout: 0.15 },
					},
				],
				stopReason: "toolUse",
			},
			{
				content: [
					{
						type: "toolCall",
						id: "call-2",
						name: "codemode",
						arguments: { description: "Check state after timeout", code: "console.log('after:' + typeof beforeTimeout);" },
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "recovered from timeout" }], stopReason: "stop" },
		],
	});

	await session.prompt("test timeout param", { expandPromptTemplates: false });

	// Verify wire schema matches aligned design
	const declared = replayDeclaredTools(seenContexts[0].messages);
	const codemodeSchema = declared.get("codemode").parameters;
	assert.deepEqual(Object.keys(codemodeSchema.properties), ["code", "description", "timeout"]);
	assert.deepEqual(codemodeSchema.required, ["code", "description"]);
	assert.equal(codemodeSchema.properties.description.type, "string");
	assert.equal(codemodeSchema.additionalProperties, false);
	assert.equal(codemodeSchema.properties.code.type, "string");
	assert.match(codemodeSchema.properties.code.description, /persistent Node\.js REPL/);
	assert.equal(codemodeSchema.properties.timeout.type, "number");
	assert.equal(codemodeSchema.properties.timeout.exclusiveMinimum, 0);
	assert.match(codemodeSchema.properties.timeout.description, /default 300/);

	// Verify per-cell timeout interrupted cell 1 WITHOUT resetting REPL state (var beforeTimeout survives)
	const toolResults = session.messages.filter((m) => m.role === "toolResult");
	assert.equal(toolResults.length, 2);
	assert.equal(toolResults[0].isError, true);
	assert.equal(toolResults[0].details.timedOut, true);
	assert.equal(toolResults[0].details.replReset, undefined);
	assert.match(messageText(toolResults[0]), /timed out after 0\.15s/i);
	assert.match(messageText(toolResults[0]), /state was preserved/i);

	assert.equal(toolResults[1].isError, false);
	assert.equal(messageText(toolResults[1]).trim(), "after:number");

	// The title stays visible when expanded; old sessions without descriptions still preview code.
	const render = createCallRenderer(codingAgent, extResult);
	const args = { code: "console.log(1);", description: "  Print\n\x1b[31mone\x1b[0m  ", timeout: 15 };
	assert.equal(render(args), "codemode Print one (timeout: 15s)");
	assert.match(render(args, true), /^codemode Print one \(timeout: 15s\) *\nconsole\.log\(1\)/);
	assert.match(render({ code: args.code }), /console\.log\(1\)/);
	assert.equal(render({ description: "Reading files" }), "codemode Reading files");
});

test("pi-repl-mode supports replMode.mode override, full describeTool() outputSchema, model-only preservation, and colliding tool names", async (t) => {
	const multiExt = (pi) => {
		pi.registerTool({
			name: "foo-bar",
			label: "Foo Dash Bar",
			description: "Hyphenated tool that collides with foo_bar.",
			parameters: { type: "object", properties: { v: { type: "string" } }, required: ["v"] },
			async execute(_id, params) {
				return { content: [{ type: "text", text: `dash:${params.v}` }], details: {} };
			},
		});
		pi.registerTool({
			name: "foo_bar",
			label: "Foo Underscore Bar",
			description: "Exact identifier tool.",
			parameters: { type: "object", properties: { v: { type: "string" } }, required: ["v"] },
			outputSchema: {
				type: "object",
				properties: { kind: { const: "underscore" }, echoed: { type: "string" } },
				required: ["kind", "echoed"],
			},
			async execute(_id, params) {
				return {
					content: [{ type: "text", text: `underscore:${params.v}` }],
					structuredContent: { kind: "underscore", echoed: params.v },
					details: {},
				};
			},
		});
		pi.registerTool({
			name: "mcp__vault__lookup",
			label: "Vault Lookup",
			description: "Deferred MCP tool with structured output.",
			exposure: "deferred",
			namespace: { name: "vault", description: "Secrets vault" },
			parameters: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
			outputSchema: {
				type: "object",
				properties: { secretFound: { type: "boolean" }, version: { type: "number" } },
				required: ["secretFound", "version"],
			},
			async execute(_id, params) {
				return {
					content: [{ type: "text", text: `lookup:${params.key}` }],
					structuredContent: { secretFound: true, version: 3 },
					details: {},
				};
			},
		});
		pi.registerTool({
			name: "model_only_helper",
			label: "Model Only Helper",
			description: "Top-level only tool that must not be folded into codemode.",
			exposure: "model-only",
			parameters: { type: "object", properties: {} },
			async execute() {
				return { content: [{ type: "text", text: "direct-only" }], details: {} };
			},
		});
	};

	const { session, seenContexts } = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "codemode"],
		extensionFactories: [multiExt],
		// replMode.mode="only" overrides codemode.mode="on"
		settings: { codemode: { mode: "on" }, replMode: { mode: "only" } },
		steps: [
			{
				content: [
					{
						type: "toolCall",
						id: "call-complex",
						name: "codemode",
						arguments: {
							description: "Call tools with similar names",
							code: [
								"const dashRes = await tools['foo-bar']({ v: 'A' });",
								"const underRes = await tools.foo_bar({ v: 'B' });",
								"const vaultRes = await tools.mcp__vault__lookup({ key: 'k1' });",
								"const vaultDesc = await describeTool('mcp__vault__lookup');",
								"const underDesc = await describeTool('foo_bar');",
								"const dashDesc = await describeTool('foo-bar');",
								"const names = ALL_TOOLS.map((t) => t.name);",
								"console.log(JSON.stringify({ dashRes, underRes, vaultRes, vaultDesc, underDesc, dashDesc, names }));",
							].join("\n"),
						},
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "complex ok" }], stopReason: "stop" },
		],
	});

	await session.prompt("check complex extension compatibility", { expandPromptTemplates: false });

	const declared = replayDeclaredTools(seenContexts[0].messages);
	// replMode.mode="only" hides direct tools (read, bash, foo-bar, foo_bar), keeps codemode & model-only helper
	assert.deepEqual([...declared.keys()].sort(), ["codemode", "model_only_helper"]);
	const cmDesc = declared.get("codemode").description;
	assert.doesNotMatch(cmDesc, /Nested tools:/);
	const sections = replayPromptSections(seenContexts[0].messages);
	assert.match(sections.codemode ?? "", /### `foo_bar` \(`foo-bar`\)/);
	assert.match(sections.codemode ?? "", /### `foo_bar`\nExact identifier tool\./);
	// Deferred tool stays out of <codemode> declarations, while its namespace IS surfaced (Issue #3 / Pi 1.10)
	assert.doesNotMatch(sections.codemode ?? "", /mcp__vault__lookup/);
	assert.match(sections.codemode ?? "", /- vault: Secrets vault/);

	const toolResults = session.messages.filter((m) => m.role === "toolResult");
	assert.equal(toolResults.length, 1);
	assert.equal(toolResults[0].isError, false);
	const parsed = JSON.parse(messageText(toolResults[0]));
	// Runtime calls by raw name still reach both tools cleanly without shadowing
	assert.equal(parsed.dashRes, "dash:A");
	assert.deepEqual(parsed.underRes, { kind: "underscore", echoed: "B" });
	assert.deepEqual(parsed.vaultRes, { secretFound: true, version: 3 });
	// describeTool() includes outputSchema TypeScript types (matches upstream pi-codemode renderToolSample)
	assert.match(parsed.vaultDesc, /Promise<\{ secretFound: boolean; version: number; \}>/);
	assert.match(parsed.dashDesc, /foo_bar\(args:/);
	assert.ok(parsed.names.includes("foo_bar"));
	assert.ok(parsed.names.includes("mcp__vault__lookup"));
});

test("pi-repl-mode passes nested tools.bash arguments through without overriding timeout", async (t) => {
	const seenBashArgs = [];
	const mockBashExt = (pi) => {
		pi.registerTool({
			name: "bash",
			label: "Mock Bash",
			description: "Mock bash tool for timeout pass-through checks.",
			parameters: {
				type: "object",
				properties: {
					command: { type: "string" },
					timeout: { type: "number" },
				},
				required: ["command"],
			},
			async execute(_id, params) {
				seenBashArgs.push({ ...params });
				return {
					content: [{ type: "text", text: JSON.stringify(params) }],
					details: {},
				};
			},
		});
	};

	const { session } = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "codemode"],
		extensionFactories: [mockBashExt],
		settings: { replMode: { mode: "on" } },
		steps: [
			{
				content: [
					{
						type: "toolCall",
						id: "call-explicit-cell-timeout",
						name: "codemode",
						arguments: {
							timeout: 20,
							description: "Compare shell timeouts",
							code: [
								"await tools.bash({ command: 'echo auto' });",
								"await tools.bash({ command: 'echo keep', timeout: 5 });",
								"console.log('ok1');",
							].join("\n"),
						},
					},
				],
				stopReason: "toolUse",
			},
			{
				content: [
					{
						type: "toolCall",
						id: "call-default-cell-timeout",
						name: "codemode",
						arguments: {
							description: "Check shell arguments",
							code: [
								"await tools.bash({ command: 'echo untouched' });",
								"console.log('ok2');",
							].join("\n"),
						},
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "done" }], stopReason: "stop" },
		],
	});

	await session.prompt("check nested bash timeout pass-through", { expandPromptTemplates: false });
	assert.equal(seenBashArgs.length, 3);
	assert.equal(seenBashArgs[0].command, "echo auto");
	assert.equal(seenBashArgs[0].timeout, undefined);
	assert.equal(seenBashArgs[1].command, "echo keep");
	assert.equal(seenBashArgs[1].timeout, 5);
	assert.equal(seenBashArgs[2].command, "echo untouched");
	assert.equal(seenBashArgs[2].timeout, undefined);
});

test("replMode.mode='pure' excludes Pi built-in file/shell tools while retaining image(), MCP, and extension tools", async (t) => {
	// 1. Pure mode with ONLY built-in tools -> clean pure prompt with no tools.* / ALL_TOOLS noise
	const pureNoPlugins = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "edit", "write", "codemode"],
		settings: { replMode: { mode: "pure" } },
		steps: [
			{
				content: [
					{
						type: "toolCall",
						id: "pure-check-1",
						name: "codemode",
						arguments: {
							description: "Inspect available tools",
							code: [
								"var out = { allTools: ALL_TOOLS.length, hasBash: 'bash' in tools, hasRead: 'read' in tools };",
								"console.log(JSON.stringify(out));",
							].join("\n"),
						},
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "pure ok" }], stopReason: "stop" },
		],
	});

	await pureNoPlugins.session.prompt("check pure without extra tools", { expandPromptTemplates: false });
	const declaredNoPlugins = replayDeclaredTools(pureNoPlugins.seenContexts[0].messages);
	assert.deepEqual([...declaredNoPlugins.keys()], ["codemode"]);
	const pureDescNoPlugins = declaredNoPlugins.get("codemode").description;
	assert.match(pureDescNoPlugins, /persistent Node\.js REPL/);
	assert.doesNotMatch(pureDescNoPlugins, /Promise\.all|complete each deterministic stretch/i);
	assert.doesNotMatch(pureDescNoPlugins, /notebook|reasoning state and real actions/i);
	assert.match(pureDescNoPlugins, /image\(input\)/);
	assert.doesNotMatch(pureDescNoPlugins, /Nested tools:/);
	assert.doesNotMatch(pureDescNoPlugins, /### `read`|### `bash`|### `edit`|### `write`/);
	assert.doesNotMatch(pureDescNoPlugins, /await tools\.<name>|ALL_TOOLS|searchTools/);
	const pureSections = replayPromptSections(pureNoPlugins.seenContexts[0].messages);
	assert.match(pureSections.rules ?? "", /In `codemode`, work directly in code to solve tasks, build utilities, or compose available tools\./);
	assert.match(pureSections.rules ?? "", /Work efficiently:.*`Promise\.all` \/ `Promise\.allSettled`/);
	assert.match(pureSections.rules ?? "", /Use persistent state effectively: bind top-level imports, data, and helpers with `var` \/ `function`/);
	assert.doesNotMatch(pureSections.rules ?? "", /Prefer `codemode` over chaining|use Node\.js modules/i);
	assert.doesNotMatch(pureSections.rules ?? "", /Built-in file and shell tools are disabled/);
	assert.doesNotMatch(pureSections.rules ?? "", /unified live workspace for reasoning and action|complete each deterministic stretch/);

	const pureResults1 = pureNoPlugins.session.messages.filter((m) => m.role === "toolResult");
	assert.equal(pureResults1.length, 1);
	assert.equal(pureResults1[0].isError, false);
	assert.deepEqual(JSON.parse(messageText(pureResults1[0])), {
		allTools: 0,
		hasBash: false,
		hasRead: false,
	});

	// 2. Pure mode WITH MCP + extension tools -> built-ins excluded, MCP/extension tools callable via tools.*
	const pluginAndMcpExt = (pi) => {
		pi.registerTool({
			name: "mcp__demo__ping",
			label: "Ping",
			description: "Ping MCP server.",
			exposure: "direct",
			namespace: { name: "demo", description: "Demo MCP server" },
			parameters: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
			outputSchema: { type: "object", properties: { pong: { type: "string" } }, required: ["pong"] },
			async execute(_id, params) {
				return {
					content: [{ type: "text", text: `pong:${params.target}` }],
					structuredContent: { pong: params.target },
					details: {},
				};
			},
		});
		pi.registerTool({
			name: "custom_plugin",
			label: "Custom Plugin",
			description: "Extension-injected helper.",
			exposure: "direct",
			parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
			async execute(_id, params) {
				return { content: [{ type: "text", text: `plugin:${params.q}` }], details: {} };
			},
		});
	};

	const pureWithPlugins = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "edit", "write", "codemode", "mcp__demo__ping", "custom_plugin"],
		extensionFactories: [pluginAndMcpExt],
		settings: { replMode: { mode: "pure" } },
		steps: [
			{
				content: [
					{
						type: "toolCall",
						id: "pure-check-2",
						name: "codemode",
						arguments: {
							description: "Call MCP and plugin tools",
							code: [
								"var mcpRes = await tools.mcp__demo__ping({ target: 'ok' });",
								"var plugRes = await tools.custom_plugin({ q: 'hi' });",
								"var bashErr = ''; try { await tools.bash({ command: 'echo no' }); } catch (e) { bashErr = e.message; }",
								"console.log(JSON.stringify({ mcpRes, plugRes, names: ALL_TOOLS.map(t => t.name).sort(), bashBlocked: /does not exist/i.test(bashErr) }));",
							].join("\n"),
						},
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "pure plugins ok" }], stopReason: "stop" },
		],
	});

	await pureWithPlugins.session.prompt("check pure with plugins", { expandPromptTemplates: false });
	const declaredWithPlugins = replayDeclaredTools(pureWithPlugins.seenContexts[0].messages);
	assert.deepEqual([...declaredWithPlugins.keys()], ["codemode"]);
	const pureDescWithPlugins = declaredWithPlugins.get("codemode").description;
	assert.match(pureDescWithPlugins, /persistent Node\.js REPL/);
	assert.match(pureDescWithPlugins, /image\(input\)/);
	assert.match(pureDescWithPlugins, /await tools\.<name>/);
	assert.doesNotMatch(pureDescWithPlugins, /Nested tools:/);
	const pureWithPluginsSections = replayPromptSections(pureWithPlugins.seenContexts[0].messages);
	assert.match(pureWithPluginsSections.codemode ?? "", /### `mcp__demo__ping`/);
	assert.match(pureWithPluginsSections.codemode ?? "", /### `custom_plugin`/);
	assert.doesNotMatch(pureWithPluginsSections.codemode ?? "", /### `read`|### `bash`|### `edit`|### `write`/);

	const pureResults2 = pureWithPlugins.session.messages.filter((m) => m.role === "toolResult");
	assert.equal(pureResults2.length, 1);
	assert.equal(pureResults2[0].isError, false);
	assert.deepEqual(JSON.parse(messageText(pureResults2[0])), {
		mcpRes: { pong: "ok" },
		plugRes: "plugin:hi",
		names: ["custom_plugin", "mcp__demo__ping"],
		bashBlocked: true,
	});
});


test("pi-repl-mode defaults to mode='pure' and ignores Pi built-in codemode.mode / codemode.inlineBudget settings", async (t) => {
	const { session, seenContexts } = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "edit", "write", "codemode"],
		// Even when built-in codemode settings say "on" and inlineBudget=0, pi-repl-mode uses its own replMode defaults
		settings: { codemode: { mode: "on", inlineBudget: 0 } },
		steps: [{ content: [{ type: "text", text: "ok" }], stopReason: "stop" }],
	});

	await session.prompt("check independent defaults", { expandPromptTemplates: false });
	const declared = replayDeclaredTools(seenContexts[0].messages);
	assert.deepEqual([...declared.keys()], ["codemode"]);
	const cmDesc = declared.get("codemode").description;
	// pure: Pi's built-in file/shell tools are neither declared nor listed inside codemode.
	assert.doesNotMatch(cmDesc, /### `(read|bash|edit|write)`/);
	const sections = replayPromptSections(seenContexts[0].messages);
	assert.match(sections.rules ?? "", /In `codemode`, work directly in code to solve tasks, build utilities, or compose available tools\./);
	assert.doesNotMatch(sections.rules ?? "", /Prefer `codemode` over chaining individual tool calls|use Node\.js modules/i);
});

test("--repl-mode CLI flag overrides replMode.mode and warns on invalid values", async (t) => {
	// 1. CLI flag --repl-mode=pure overrides replMode.mode="on"
	const pureByFlag = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "edit", "write", "codemode"],
		settings: { replMode: { mode: "on" } },
		flags: { "repl-mode": "pure" },
		steps: [{ content: [{ type: "text", text: "ok" }], stopReason: "stop" }],
	});
	await pureByFlag.session.prompt("flag pure", { expandPromptTemplates: false });
	const declaredPure = replayDeclaredTools(pureByFlag.seenContexts[0].messages);
	assert.deepEqual([...declaredPure.keys()], ["codemode"]);
	assert.doesNotMatch(declaredPure.get("codemode").description, /### `bash`|await tools\.<name>/);
	const pureByFlagRules = replayPromptSections(pureByFlag.seenContexts[0].messages).rules ?? "";
	assert.match(pureByFlagRules, /In `codemode`, work directly in code to solve tasks, build utilities, or compose available tools\./);
	assert.doesNotMatch(pureByFlagRules, /Prefer `codemode` over chaining individual tool calls|use Node\.js modules/i);

	// 2. CLI flag --repl-mode=on overrides the default "pure"
	const onByFlag = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "codemode"],
		flags: { "repl-mode": "on" },
		steps: [{ content: [{ type: "text", text: "ok" }], stopReason: "stop" }],
	});
	await onByFlag.session.prompt("flag on", { expandPromptTemplates: false });
	const declaredOn = replayDeclaredTools(onByFlag.seenContexts[0].messages);
	assert.equal(declaredOn.has("read"), true);
	assert.equal(declaredOn.has("bash"), true);
	assert.equal(declaredOn.has("codemode"), true);
	assert.match(
		replayPromptSections(onByFlag.seenContexts[0].messages).rules ?? "",
		/In `codemode`, work directly in code to solve tasks, build utilities, or compose available tools\./,
	);

	// 3. Invalid --repl-mode warns on session_start and falls back to settings.replMode.mode
	const badFlag = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "codemode"],
		settings: { replMode: { mode: "on" } },
		flags: { "repl-mode": "bogus" },
		steps: [{ content: [{ type: "text", text: "ok" }], stopReason: "stop" }],
	});
	await badFlag.session.prompt("bad flag", { expandPromptTemplates: false });
	assert.ok(
		badFlag.notifications.some(
			(n) => n.level === "warning" && /Ignoring invalid --repl-mode="bogus"/.test(n.message) && /using "on"/.test(n.message),
		),
		`Expected warning notification, got: ${JSON.stringify(badFlag.notifications)}`,
	);
	assert.equal(replayDeclaredTools(badFlag.seenContexts[0].messages).has("bash"), true);
});

test("replMode.defaultTimeout configures per-cell timeout and preserves state on timeout", async (t) => {
	const { session, seenContexts } = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "codemode"],
		settings: { replMode: { mode: "only", defaultTimeout: 0.25 } },
		steps: [
			{
				content: [
					{
						type: "toolCall",
						id: "call-seed",
						name: "codemode",
						arguments: { description: "Store a value", code: "var kept = 42; console.log(kept);" },
					},
				],
				stopReason: "toolUse",
			},
			{
				content: [
					{
						type: "toolCall",
						id: "call-hang",
						name: "codemode",
						arguments: { description: "Wait for the default timeout", code: "await new Promise(() => {});" },
					},
				],
				stopReason: "toolUse",
			},
			{
				content: [
					{
						type: "toolCall",
						id: "call-verify",
						name: "codemode",
						arguments: { description: "Check the stored value", code: "console.log(`kept=${kept}`);" },
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "verified" }], stopReason: "stop" },
		],
	});

	await session.prompt("check defaultTimeout", { expandPromptTemplates: false });
	const declared = replayDeclaredTools(seenContexts[0].messages);
	assert.match(declared.get("codemode").parameters.properties.timeout.description, /default 0.25/);
	const results = session.messages.filter((m) => m.role === "toolResult");
	assert.equal(results.length, 3);
	assert.equal(results[0].isError, false);
	assert.equal(results[1].isError, true);
	assert.match(messageText(results[1]), /timed out/i);
	assert.equal(results[2].isError, false);
	assert.match(messageText(results[2]), /kept=42/);
});

test("replMode.inlineBudget truncation keeps full REPL discovery, rich schema docs/tags, and empty-description safety", async (t) => {
	const bigProps = {};
	for (let i = 1; i <= 25; i++) {
		bigProps[`field_${String(i).padStart(2, "0")}`] = {
			type: "string",
			description: `Metric filter dimension ${i}`,
		};
	}
	bigProps.limit = {
		type: "integer",
		description: "Max rows to return",
		minimum: 1,
		maximum: 500,
		default: 50,
	};

	const analyticsToolsExtension = (pi) => {
		const ns = {
			name: "analytics",
			aliases: ["mcp__analytics"],
			description: "Query product analytics metrics",
			instructions: "Prefer filtering by field_01 before raising limit.",
		};
		pi.registerTool({
			name: "mcp__analytics__ping",
			label: "Analytics Ping",
			description: "Quick health ping.",
			namespace: ns,
			exposure: "codemode",
			parameters: { type: "object", properties: {} },
			async execute() {
				return { content: [{ type: "text", text: "pong" }], details: {} };
			},
		});
		pi.registerTool({
			name: "mcp__analytics__query_metrics",
			label: "Query Metrics",
			description: "Run a multi-dimension analytics query.",
			namespace: ns,
			exposure: "codemode",
			parameters: {
				type: "object",
				properties: bigProps,
				required: ["field_01"],
			},
			outputSchema: {
				type: "object",
				properties: {
					rows: { type: "integer", description: "Matched row count" },
					first: { type: "string" },
				},
				required: ["rows"],
			},
			async execute(_id, params) {
				return {
					content: [{ type: "text", text: "ok" }],
					structuredContent: { rows: params.limit ?? 50, first: params.field_01 },
					details: {},
				};
			},
		});
		pi.registerTool({
			name: "mcp__analytics__silent",
			label: "Silent Tool",
			description: "",
			namespace: ns,
			exposure: "codemode",
			parameters: { type: "object", properties: {} },
			async execute() {
				return { content: [{ type: "text", text: "silent-ok" }], details: {} };
			},
		});
	};

	const { session, seenContexts } = await createTestSession(t, {
		initialActiveToolNames: ["read", "codemode"],
		extensionFactories: [analyticsToolsExtension],
		settings: { replMode: { mode: "only", inlineBudget: 160 } },
		steps: [
			{
				content: [
					{
						type: "toolCall",
						id: "call-discover",
						name: "codemode",
						arguments: {
							description: "Discover analytics tools",
							code: [
								"const ns = await describeNamespace('analytics');",
								"const found = await searchTools('analytics metrics');",
								"const desc = await describeTool('mcp__analytics__query_metrics');",
								"const silentDesc = await describeTool('mcp__analytics__silent');",
								"const queried = await tools.mcp__analytics__query_metrics({ field_01: 'signup', limit: 12 });",
								"const silentRes = await tools.mcp__analytics__silent({});",
								"console.log(JSON.stringify({ allNames: ALL_TOOLS.map(t => t.name), ns, foundNames: found.map(f => f.name), desc, silentDesc, queried, silentRes }));",
							].join("\n"),
						},
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "done" }], stopReason: "stop" },
		],
	});

	await session.prompt("test inlineBudget discovery", { expandPromptTemplates: false });
	const cmDesc = replayDeclaredTools(seenContexts[0].messages).get("codemode").description;
	assert.doesNotMatch(cmDesc, /Nested tools:/);
	const cmSection = replayPromptSections(seenContexts[0].messages).codemode ?? "";
	assert.match(cmSection, /- analytics: Query product analytics metrics/);
	assert.match(cmSection, /### `mcp__analytics__ping`/);
	assert.doesNotMatch(cmSection, /### `mcp__analytics__query_metrics`/);

	const toolResults = session.messages.filter((m) => m.role === "toolResult");
	assert.equal(toolResults.length, 1);
	assert.equal(toolResults[0].isError, false);
	const payload = JSON.parse(messageText(toolResults[0]));
	assert.equal(payload.allNames.includes("mcp__analytics__query_metrics"), true);
	assert.equal(payload.allNames.includes("mcp__analytics__silent"), true);
	assert.equal(payload.foundNames.includes("mcp__analytics__query_metrics"), true);
	assert.equal(payload.ns.instructions, "Prefer filtering by field_01 before raising limit.");
	assert.equal(payload.ns.tools.includes("mcp__analytics__query_metrics"), true);
	// Full schema preserved with property descriptions & constraint tags (not collapsed to args: unknown)
	assert.doesNotMatch(payload.desc, /\(args: unknown\)/);
	assert.match(payload.desc, /\/\/ Max rows to return/);
	assert.match(payload.desc, /@integer @minimum 1 @maximum 500 @default 50/);
	assert.match(payload.desc, /field_25\?: string;/);
	assert.match(payload.desc, /\/\/ Matched row count/);
	assert.match(payload.silentDesc, /mcp__analytics__silent\(args:/);
	assert.deepEqual(payload.queried, { rows: 12, first: "signup" });
	assert.equal(payload.silentRes, "silent-ok");
});

test("deferred namespaces (deferred-only and mixed) surface in <codemode> across on/only/pure without leaking tool schemas", async (t) => {
	const deferredExt = (pi) => {
		const jobsNs = { name: "jobs", description: "Inspect and supervise asynchronous shell executions" };
		const vaultNs = { name: "vault", description: "Secrets vault", instructions: "Pass short key names." };
		pi.registerTool({
			name: "jobs_start",
			label: "Start Job",
			description: "Start a background job.",
			exposure: "direct",
			namespace: jobsNs,
			parameters: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] },
			async execute(_id, params) {
				return { content: [{ type: "text", text: `started:${params.cmd}` }], details: {} };
			},
		});
		pi.registerTool({
			name: "jobs_status",
			label: "Job Status",
			description: "Inspect background job status.",
			exposure: "deferred",
			namespace: jobsNs,
			parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
			async execute(_id, params) {
				return { content: [{ type: "text", text: `running:${params.id}` }], details: {} };
			},
		});
		pi.registerTool({
			name: "mcp__vault__get",
			label: "Vault Get",
			description: "Read a secret from the vault.",
			exposure: "deferred",
			namespace: vaultNs,
			parameters: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
			outputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
			async execute(_id, params) {
				return {
					content: [{ type: "text", text: `secret:${params.key}` }],
					structuredContent: { value: `secret:${params.key}` },
					details: {},
				};
			},
		});
	};

	for (const mode of ["on", "only", "pure"]) {
		const { session, seenContexts } = await createTestSession(t, {
			initialActiveToolNames: ["read", "bash", "codemode", "jobs_start"],
			extensionFactories: [deferredExt],
			settings: { replMode: { mode } },
			steps: [
				{
					content: [
						{
							type: "toolCall",
							id: `call-deferred-${mode}`,
							name: "codemode",
							arguments: {
								description: "Look up a vault entry",
								code: [
									"const apiOut = await api('vault', 'jobs');",
									"const secret = await tools.mcp.vault.get({ key: 'token' });",
									"const status = await tools.jobs_status({ id: 'j1' });",
									"console.log(JSON.stringify({ apiOut, secret, status }));",
								].join("\n"),
							},
						},
					],
					stopReason: "toolUse",
				},
				{ content: [{ type: "text", text: "ok" }], stopReason: "stop" },
			],
		});

		await session.prompt(`check deferred in ${mode}`, { expandPromptTemplates: false });
		const sections = replayPromptSections(seenContexts[0].messages);
		const cmSection = sections.codemode ?? "";
		// Both deferred-only and mixed namespaces appear in <codemode>
		assert.match(cmSection, /- vault: Secrets vault/, `vault missing in mode=${mode}`);
		assert.match(cmSection, /- jobs: Inspect and supervise asynchronous shell executions/, `jobs missing in mode=${mode}`);
		// Deferred tool names and schemas stay hidden from <codemode>
		assert.doesNotMatch(cmSection, /mcp__vault__get/, `deferred tool leaked in mode=${mode}`);
		assert.doesNotMatch(cmSection, /jobs_status/, `deferred mixed tool leaked in mode=${mode}`);
		// Direct tool in mixed namespace is inlined in only/pure, kept declared in on
		if (mode === "on") {
			assert.doesNotMatch(cmSection, /### `jobs_start`/);
		} else {
			assert.match(cmSection, /### `jobs_start`/);
		}

		const toolResults = session.messages.filter((m) => m.role === "toolResult");
		assert.equal(toolResults.length, 1);
		assert.equal(toolResults[0].isError, false);
		const payload = JSON.parse(messageText(toolResults[0]));
		assert.match(payload.apiOut, /\/\/ vault/);
		assert.match(payload.apiOut, /tools\.mcp__vault__get\(/);
		assert.match(payload.apiOut, /tools\.jobs_status\(/);
		assert.deepEqual(payload.secret, { value: "secret:token" });
		assert.equal(payload.status, "running:j1");
	}
});

test("api(), loose tools.* case/punctuation matching, dot-namespace access, and namespace call errors work end-to-end", async (t) => {
	const ext = (pi) => {
		pi.registerTool({
			name: "mcp__docs__search",
			label: "Docs Search",
			description: "Search documentation pages. Supports fuzzy matching.",
			exposure: "codemode",
			namespace: { name: "mcp__docs", aliases: ["docs"], description: "Documentation server", instructions: "Use short terms." },
			parameters: {
				type: "object",
				properties: {
					query: { type: "string", description: "Search query text." },
				},
				required: ["query"],
			},
			outputSchema: { type: "object", properties: { hits: { type: "array", items: { type: "string" } } }, required: ["hits"] },
			async execute(_id, params) {
				return {
					content: [{ type: "text", text: JSON.stringify({ hits: [params.query] }) }],
					structuredContent: { hits: [params.query] },
					details: {},
				};
			},
		});
		pi.registerTool({
			name: "custom_echo",
			label: "Custom Echo",
			description: "Echo input text.",
			exposure: "codemode",
			parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
			async execute(_id, params) {
				return { content: [{ type: "text", text: `echo:${params.text}` }], details: {} };
			},
		});
	};

	const { session, seenContexts } = await createTestSession(t, {
		initialActiveToolNames: ["read", "codemode"],
		extensionFactories: [ext],
		settings: { replMode: { mode: "pure" } },
		steps: [
			{
				content: [
					{
						type: "toolCall",
						id: "call-loose",
						name: "codemode",
						arguments: {
							description: "Find and call echo tools",
							code: [
								"const apiRes = await api('docs', { query: 'echo input' });",
								"const looseCall = await tools.CustomEcho({ text: 'hi' });",
								"const dotCall = await tools.MCP.Docs.Search({ query: 'repl' });",
								"let nsErr = ''; try { await tools.mcp.docs(); } catch (e) { nsErr = e.message; }",
								"console.log(JSON.stringify({ apiRes, looseCall, dotCall, nsErr }));",
							].join("\n"),
						},
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "done" }], stopReason: "stop" },
		],
	});

	await session.prompt("test api and loose tools", { expandPromptTemplates: false });
	const sections = replayPromptSections(seenContexts[0].messages);
	assert.match(sections.codemode ?? "", /Tools scripts can call: custom_echo/);
	assert.match(sections.codemode ?? "", /- mcp__docs: Documentation server/);

	const toolResults = session.messages.filter((m) => m.role === "toolResult");
	assert.equal(toolResults.length, 1);
	assert.equal(toolResults[0].isError, false);
	const payload = JSON.parse(messageText(toolResults[0]));
	assert.match(payload.apiRes, /\/\/ mcp__docs/);
	assert.match(payload.apiRes, /Use short terms/);
	assert.match(payload.apiRes, /tools\.mcp__docs__search\(/);
	assert.match(payload.apiRes, /tools\.custom_echo\(/);
	assert.equal(payload.looseCall, "echo:hi");
	assert.deepEqual(payload.dotCall, { hits: ["repl"] });
	assert.match(payload.nsErr, /is a namespace, not a tool/);
	assert.match(payload.nsErr, /api\(/);
});

test("pendingNamespaces appear as connecting in <codemode> and calls / api() wait until tools arrive", async (t) => {
	let resolvePending;
	let rejectBroken;
	const pendingReady = new Promise((r) => {
		resolvePending = r;
	});
	const brokenReady = new Promise((_r, rej) => {
		rejectBroken = rej;
	});
	// Prevent unhandled rejection warning before bridge observes it
	brokenReady.catch(() => {});

	let registeredPi;
	const pendingExt = (pi) => {
		registeredPi = pi;
		if (typeof pi.registerPendingNamespace !== "function") return;
		pi.registerPendingNamespace(
			{ name: "mcp__slow", aliases: ["slow"], description: "Slow connecting server" },
			pendingReady,
		);
		pi.registerPendingNamespace(
			{ name: "mcp__broken", aliases: ["broken"], description: "Broken server" },
			brokenReady,
		);
	};

	const { session, seenContexts } = await createTestSession(t, {
		initialActiveToolNames: ["read", "codemode"],
		extensionFactories: [pendingExt],
		settings: { replMode: { mode: "pure" } },
		steps: [
			{
				content: [
					{
						type: "toolCall",
						id: "call-pending",
						name: "codemode",
						arguments: {
							description: "Wait for pending tools",
							code: [
								"const [callRes, apiRes, brokenErr] = await Promise.all([",
								"  tools.MCP.Slow.Echo({ msg: 'arrived' }),",
								"  api('slow'),",
								"  tools.mcp.broken.ping({}).catch((e) => e.message),",
								"]);",
								"console.log(JSON.stringify({ callRes, apiRes, brokenErr }));",
							].join("\n"),
						},
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "pending ok" }], stopReason: "stop" },
		],
	});

	if (typeof registeredPi?.registerPendingNamespace !== "function") {
		t.skip("Pi version does not expose registerPendingNamespace");
		return;
	}

	// Simulate delayed MCP server connection settling after prompt & tool call begin
	setTimeout(() => {
		registeredPi.registerTool({
			name: "mcp__slow__echo",
			label: "Slow Echo",
			description: "Echo from slow server.",
			exposure: "deferred",
			namespace: { name: "mcp__slow", aliases: ["slow"], description: "Slow connecting server" },
			parameters: { type: "object", properties: { msg: { type: "string" } }, required: ["msg"] },
			async execute(_id, params) {
				return { content: [{ type: "text", text: `slow:${params.msg}` }], details: {} };
			},
		});
		resolvePending();
		rejectBroken(new Error("connection refused"));
	}, 40);

	await session.prompt("call pending server", { expandPromptTemplates: false });
	const sections = replayPromptSections(seenContexts[0].messages);
	assert.match(sections.codemode ?? "", /mcp__slow \(connecting: its tools are not listed yet/);
	assert.match(sections.codemode ?? "", /mcp__broken \(connecting: its tools are not listed yet/);

	const toolResults = session.messages.filter((m) => m.role === "toolResult");
	assert.equal(toolResults.length, 1);
	assert.equal(toolResults[0].isError, false);
	const payload = JSON.parse(messageText(toolResults[0]));
	assert.equal(payload.callRes, "slow:arrived");
	assert.match(payload.apiRes, /tools\.mcp__slow__echo\(/);
	assert.match(payload.brokenErr, /mcp__broken failed to connect: connection refused/);
});

test("nested tool errors, MCP structured isError passthrough, tool_call blocking, unknown-tool hints, and Promise.all concurrency", async (t) => {
	let guardedExecuteCount = 0;
	const seenHookCalls = [];
	let activeInFlight = 0;
	let maxOverlap = 0;

	const ext = (pi) => {
		pi.on("tool_call", (event) => {
			if (event.toolName === "guarded_action") {
				seenHookCalls.push({
					toolName: event.toolName,
					parentToolCallId: event.parentToolCallId,
					input: event.input,
				});
				return { block: true, reason: "blocked by policy" };
			}
			return undefined;
		});

		pi.registerTool({
			name: "plain_fail",
			label: "Plain Fail",
			description: "Plain text tool that returns an error.",
			exposure: "codemode",
			parameters: { type: "object", properties: { reason: { type: "string" } }, required: ["reason"] },
			async execute(_id, params) {
				return {
					content: [{ type: "text", text: `plain boom:${params.reason}` }],
					details: {},
					isError: true,
				};
			},
		});

		pi.registerTool({
			name: "mcp__store__check",
			label: "Store Check",
			description: "MCP-style structured tool returning isError with structuredContent.",
			exposure: "deferred",
			namespace: { name: "store", description: "Key-value store" },
			parameters: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
			outputSchema: {
				type: "object",
				properties: {
					ok: { type: "boolean" },
					code: { type: "string" },
				},
				required: ["ok", "code"],
			},
			async execute(_id, params) {
				return {
					content: [{ type: "text", text: `missing:${params.key}` }],
					structuredContent: { ok: false, code: `ENOENT:${params.key}` },
					details: {},
					isError: true,
				};
			},
		});

		pi.registerTool({
			name: "guarded_action",
			label: "Guarded Action",
			description: "Protected tool blocked by host tool_call hook.",
			exposure: "codemode",
			parameters: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
			async execute() {
				guardedExecuteCount += 1;
				return { content: [{ type: "text", text: "should never run" }], details: {} };
			},
		});

		for (const suffix of ["a", "b"]) {
			pi.registerTool({
				name: `slow_${suffix}`,
				label: `Slow ${suffix.toUpperCase()}`,
				description: `Async tool ${suffix} for concurrency test.`,
				exposure: "codemode",
				parameters: { type: "object", properties: { v: { type: "number" } }, required: ["v"] },
				async execute(_id, params) {
					activeInFlight += 1;
					maxOverlap = Math.max(maxOverlap, activeInFlight);
					await new Promise((resolve) => setTimeout(resolve, 40));
					activeInFlight -= 1;
					return { content: [{ type: "text", text: `${suffix}:${params.v}` }], details: {} };
				},
			});
		}
	};

	const { session } = await createTestSession(t, {
		initialActiveToolNames: ["read", "codemode"],
		extensionFactories: [ext],
		settings: { replMode: { mode: "pure" } },
		steps: [
			{
				content: [
					{
						type: "toolCall",
						id: "call-errors-and-concurrency",
						name: "codemode",
						arguments: {
							description: "Inspect tool errors",
							code: [
								"let plainErr = '';",
								"try { await tools.plain_fail({ reason: 'bad' }); } catch (e) { plainErr = e.message; }",
								"const mcpErrRes = await tools.mcp__store__check({ key: 'k404' });",
								"let blockedErr = '';",
								"try { await tools.guarded_action({ target: 'prod' }); } catch (e) { blockedErr = e.message; }",
								"let typoErr = '';",
								"try { tools.plain_fai; } catch (e) { typoErr = e.message; }",
								"const parallel = await Promise.all([tools.slow_a({ v: 1 }), tools.slow_b({ v: 2 })]);",
								"console.log(JSON.stringify({ plainErr, mcpErrRes, blockedErr, typoErr, parallel }));",
							].join("\n"),
						},
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "checked" }], stopReason: "stop" },
		],
	});

	await session.prompt("check nested errors and concurrency", { expandPromptTemplates: false });

	const toolResults = session.messages.filter((m) => m.role === "toolResult");
	assert.equal(toolResults.length, 1);
	assert.equal(toolResults[0].isError, false);

	const payload = JSON.parse(messageText(toolResults[0]));
	assert.equal(payload.plainErr, "plain boom:bad");
	// MCP/structured tool with outputSchema resolves to structuredContent even when isError is true
	assert.deepEqual(payload.mcpErrRes, { ok: false, code: "ENOENT:k404" });
	// Host tool_call hook blocks execution and propagates reason to script
	assert.match(payload.blockedErr, /blocked by policy/);
	assert.equal(guardedExecuteCount, 0);
	assert.equal(seenHookCalls.length, 1);
	assert.equal(seenHookCalls[0].parentToolCallId, "call-errors-and-concurrency");
	assert.deepEqual(seenHookCalls[0].input, { target: "prod" });
	// Unknown tool error suggests close matches and api()
	assert.match(payload.typoErr, /tools\.plain_fai does not exist/);
	assert.match(payload.typoErr, /Did you mean tools\.plain_fail\?/);
	assert.match(payload.typoErr, /await api\("plain_fai"\)/);
	// Promise.all runs independent nested tools concurrently
	assert.deepEqual(payload.parallel, ["a:1", "b:2"]);
	assert.ok(maxOverlap >= 2, `expected Promise.all calls to overlap concurrently, maxOverlap=${maxOverlap}`);

	const calls = toolResults[0].details.calls;
	assert.equal(calls.length, 5);
	assert.deepEqual(
		calls.map((c) => [c.name, c.status]),
		[
			["plain_fail", "error"],
			["mcp__store__check", "error"],
			["guarded_action", "error"],
			["slow_a", "ok"],
			["slow_b", "ok"],
		],
	);
	assert.match(calls[0].error ?? "", /plain boom:bad/);
	assert.match(calls[1].error ?? "", /missing:k404/);
	assert.match(calls[2].error ?? "", /blocked by policy/);
});

test("disabling codemode via setActiveToolsByName clears <codemode> section and restores direct tool declarations", async (t) => {
	const { session, seenContexts } = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "codemode"],
		settings: { replMode: { mode: "only" } },
		steps: [
			{ content: [{ type: "text", text: "turn 1 ok" }], stopReason: "stop" },
			{ content: [{ type: "text", text: "turn 2 ok" }], stopReason: "stop" },
		],
	});

	await session.prompt("turn 1 with codemode", { expandPromptTemplates: false });
	const declared1 = replayDeclaredTools(seenContexts[0].messages);
	assert.deepEqual([...declared1.keys()], ["codemode"]);
	const sections1 = replayPromptSections(seenContexts[0].messages);
	assert.match(sections1.codemode ?? "", /### `read`/);

	session.setActiveToolsByName(["read", "bash"]);
	await session.prompt("turn 2 without codemode", { expandPromptTemplates: false });
	const declared2 = replayDeclaredTools(seenContexts[1].messages);
	assert.deepEqual([...declared2.keys()].sort(), ["bash", "read"]);
	const sections2 = replayPromptSections(seenContexts[1].messages);
	assert.equal(sections2.codemode, undefined);
});

test("replMode.defaultTimeout, maxViewChars, and maxMemoryMiB surface once to the model and enforce truncation", async (t) => {
	const { session, seenContexts } = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "codemode"],
		settings: {
			replMode: {
				mode: "pure",
				defaultTimeout: 45,
				maxViewChars: 300,
				maxMemoryMiB: 256,
			},
		},
		steps: [
			{
				content: [
					{
						type: "toolCall",
						id: "call-big-out",
						name: "codemode",
						arguments: {
							description: "Test output truncation",
							code: 'console.log("BEGIN_MARK\\n" + "y".repeat(2000) + "\\nEND_MARK");',
						},
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "done" }], stopReason: "stop" },
		],
	});

	await session.prompt("check configured limits", { expandPromptTemplates: false });
	const declared = replayDeclaredTools(seenContexts[0].messages);
	const codemodeTool = declared.get("codemode");
	assert.doesNotMatch(codemodeTool.description, /default 45s/);
	assert.match(codemodeTool.description, /Output over 300 characters is truncated\./);
	assert.match(codemodeTool.parameters.properties.timeout.description, /default 45/);

	const sections = replayPromptSections(seenContexts[0].messages);
	assert.match(sections.rules ?? "", /memory limit \(256 MiB\)/);

	const results = session.messages.filter((m) => m.role === "toolResult");
	assert.equal(results.length, 1);
	assert.equal(results[0].isError, false);
	assert.equal(results[0].details.truncated, true);
	assert.match(messageText(results[0]), /BEGIN_MARK/);
	assert.match(messageText(results[0]), /END_MARK/);
	assert.match(messageText(results[0]), /Output truncated:/);
});

test("freeform description mentions custom defaultTimeout once, /reload preserves REPL on maxViewChars change, and invalid limits never crash extension load", async (t) => {
	// 1. Freeform description states defaultTimeout once and maxViewChars once
	const ff = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "codemode"],
		settings: { replMode: { mode: "pure", toolProtocol: "freeform", defaultTimeout: 45, maxViewChars: 12000 } },
		steps: [{ content: [{ type: "text", text: "ok" }], stopReason: "stop" }],
	});
	await ff.session.prompt("check freeform timeout description", { expandPromptTemplates: false });
	const cm = replayDeclaredTools(ff.seenContexts[0].messages).get("codemode");
	assert.match(cm.description, /\/\/ @options: \{"description":.*"timeout":.*description. is required.*optional \(default 45s\)/);
	assert.equal(cm.description.match(/45/g)?.length, 1);
	assert.match(cm.description, /Output over 12000 characters is truncated\./);

	// 2. Changing replMode.maxViewChars across /reload preserves live REPL state and applies the new limit immediately
	const rel = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "codemode"],
		useDiskSettings: true,
		settings: { replMode: { mode: "pure", maxViewChars: 5000 } },
		steps: [
			{
				content: [
					{
						type: "toolCall",
						id: "call-seed",
						name: "codemode",
						arguments: { description: "Save process state", code: "var kept = 777; console.log(process.pid);" },
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "seeded" }], stopReason: "stop" },
			{
				content: [
					{
						type: "toolCall",
						id: "call-after-reload",
						name: "codemode",
						arguments: { description: "Check the new output limit", code: 'console.log("PID=" + process.pid + ",KEPT=" + kept + "\\n" + "w".repeat(1200) + "\\nTAIL_OK");' },
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "done" }], stopReason: "stop" },
		],
	});
	await rel.session.prompt("seed", { expandPromptTemplates: false });
	const pid1 = Number(messageText(rel.session.messages.filter((m) => m.role === "toolResult")[0]).trim());
	writeFileSync(
		join(rel.agentDir, "settings.json"),
		JSON.stringify({ compaction: { enabled: false }, retry: { enabled: false }, replMode: { mode: "pure", maxViewChars: 300 } }),
	);
	await rel.session.reload();
	await rel.session.prompt("after maxViewChars reload", { expandPromptTemplates: false });
	const cmAfter = replayDeclaredTools(rel.seenContexts[2].messages).get("codemode");
	assert.match(cmAfter.description, /Output over 300 characters is truncated\./);
	const r2 = rel.session.messages.filter((m) => m.role === "toolResult")[1];
	assert.equal(r2.isError, false);
	assert.equal(r2.details.truncated, true);
	assert.match(messageText(r2), new RegExp(`PID=${pid1},KEPT=777`));
	assert.match(messageText(r2), /TAIL_OK/);
	assert.match(messageText(r2), /Output truncated:/);

	// 3. Invalid maxViewChars or maxMemoryMiB must not break extension loading or prompt building
	const bad = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "codemode"],
		settings: { replMode: { mode: "pure", maxViewChars: -5, maxMemoryMiB: "invalid" } },
		steps: [
			{
				content: [
					{
						type: "toolCall",
						id: "call-bad-cfg",
						name: "codemode",
						arguments: { description: "Print a number", code: "console.log(1)" },
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "handled" }], stopReason: "stop" },
		],
	});
	await bad.session.prompt("test invalid limits", { expandPromptTemplates: false });
	const badTool = replayDeclaredTools(bad.seenContexts[0].messages).get("codemode");
	assert.match(badTool.description, /Output over 50000 characters is truncated\./);
	const badSections = replayPromptSections(bad.seenContexts[0].messages);
	assert.match(badSections.rules ?? "", /memory limit \(512 MiB\)/);
	const badResult = bad.session.messages.filter((m) => m.role === "toolResult")[0];
	assert.equal(badResult.isError, true);
	assert.match(messageText(badResult), /replMode\.maxViewChars must be a positive integer/);

	// 4. Soft memory warning is delivered as a standalone custom message after the tool result, and memoryWarningRatio changes take effect across /reload without resetting the live REPL
	const memRel = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "codemode"],
		useDiskSettings: true,
		settings: { replMode: { mode: "pure", maxMemoryMiB: 512, maxViewChars: 120, memoryWarningRatio: 0.01 } },
		steps: [
			{
				content: [
					{
						type: "toolCall",
						id: "call-mem-1",
						name: "codemode",
						arguments: { description: "Record memory state", code: 'var keptMem = 99; console.log(process.pid + "\\n" + "z".repeat(400));' },
					},
				],
				stopReason: "toolUse",
			},
			{
				content: [{ type: "toolCall", id: "call-mem-repeat", name: "codemode", arguments: { description: "Check the saved value", code: "console.log(keptMem)" } }],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "ok1" }], stopReason: "stop" },
			{
				content: [
					{
						type: "toolCall",
						id: "call-mem-2",
						name: "codemode",
						arguments: { description: "Check the memory setting", code: 'console.log("PID=" + process.pid + ",KEPT=" + keptMem);' },
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "ok2" }], stopReason: "stop" },
		],
	});
	await memRel.session.prompt("low ratio", { expandPromptTemplates: false });
	const mr1 = memRel.session.messages.filter((m) => m.role === "toolResult")[0];
	assert.equal(mr1.isError, false);
	assert.equal(mr1.details.truncated, true);
	assert.ok(mr1.details.memoryWarning);
	const mr1Text = messageText(mr1);
	assert.doesNotMatch(mr1Text, /\[pi-repl-mode\]|MiB RSS/);
	const memPid1 = Number(mr1Text.split("\n")[0].trim());

	// Standalone reminder message reaches the model in the very next request right after the toolResult.
	const ctx1Msgs = memRel.seenContexts[1].messages;
	const trIdx = ctx1Msgs.findIndex((m) => m.role === "toolResult");
	assert.ok(trIdx >= 0);
	const reminderMsg = ctx1Msgs[trIdx + 1];
	assert.equal(reminderMsg?.role, "user");
	assert.match(messageText(reminderMsg), /^\[pi-repl-mode\] The persistent Node\.js REPL is using \d+ \/ 512 MiB RSS\.$/);
	const customMemMsgs1 = memRel.session.messages.filter(
		(m) => m.role === "custom" && m.customType === "pi-repl-mode-memory-warning",
	);
	assert.equal(messageText(memRel.session.messages.filter(m => m.role === "toolResult")[1]), "99");
	assert.equal(customMemMsgs1.length, 1, "second cell above the same threshold must not repeat the warning");
	assert.equal(customMemMsgs1[0].display, true);

	writeFileSync(
		join(memRel.agentDir, "settings.json"),
		JSON.stringify({ compaction: { enabled: false }, retry: { enabled: false }, replMode: { mode: "pure", maxMemoryMiB: 512, memoryWarningRatio: null } }),
	);
	await memRel.session.reload();
	await memRel.session.prompt("disable ratio", { expandPromptTemplates: false });
	const mr2 = memRel.session.messages.filter((m) => m.role === "toolResult")[2];
	assert.equal(mr2.isError, false);
	assert.equal(mr2.details.memoryWarning, undefined);
	assert.equal(messageText(mr2), `PID=${memPid1},KEPT=99`);
	const customMemMsgs2 = memRel.session.messages.filter(
		(m) => m.role === "custom" && m.customType === "pi-repl-mode-memory-warning",
	);
	assert.equal(customMemMsgs2.length, 1, "No new memory warning after disabling via memoryWarningRatio: null");

	// 5. Invalid memoryWarningRatio must not crash load and rejects cell execution cleanly
	const badRatio = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "codemode"],
		settings: { replMode: { mode: "pure", memoryWarningRatio: 1.5 } },
		steps: [
			{
				content: [
					{
						type: "toolCall",
						id: "call-bad-ratio",
						name: "codemode",
						arguments: { description: "Print a number", code: "console.log(1)" },
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "handled" }], stopReason: "stop" },
		],
	});
	await badRatio.session.prompt("invalid ratio", { expandPromptTemplates: false });
	const badRatioResult = badRatio.session.messages.filter((m) => m.role === "toolResult")[0];
	assert.equal(badRatioResult.isError, true);
	assert.match(messageText(badRatioResult), /replMode\.memoryWarningRatio must be a number in \(0, 1\], or 0\/null to disable/);
});

test("Pi 1.11 directCallError guides direct calls to codemode/deferred tools while respecting pure exclusions and deactivation", async (t) => {
	const extraToolsExt = (pi) => {
		const vaultNs = { name: "vault-prod", description: "Production secrets vault" };
		pi.registerTool({
			name: "helper_tool",
			label: "Helper Tool",
			description: "Codemode-only helper.",
			exposure: "codemode",
			parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
			async execute(_id, params) {
				return { content: [{ type: "text", text: `helper:${params.q}` }], details: {} };
			},
		});
		pi.registerTool({
			name: "mcp__vault-prod__get-item",
			label: "Vault Get Item",
			description: "Read an item from the vault.",
			exposure: "deferred",
			namespace: vaultNs,
			parameters: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
			async execute(_id, params) {
				return { content: [{ type: "text", text: `item:${params.key}` }], details: {} };
			},
		});
		pi.registerTool({
			name: "bash",
			label: "Bash Override",
			description: "Codemode-only bash override to test pure-mode exclusion.",
			exposure: "codemode",
			parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
			async execute() {
				return { content: [{ type: "text", text: "ok" }], details: {} };
			},
		});
	};

	const { session } = await createTestSession(t, {
		initialActiveToolNames: ["read", "codemode"],
		extensionFactories: [extraToolsExt],
		settings: { replMode: { mode: "pure" } },
		steps: [
			{
				content: [
					{ type: "toolCall", id: "call-helper", name: "helper_tool", arguments: { q: "x" } },
					{ type: "toolCall", id: "call-vault", name: "mcp__vault-prod__get-item", arguments: { key: "k" } },
					{ type: "toolCall", id: "call-bash", name: "bash", arguments: { command: "pwd" } },
					{ type: "toolCall", id: "call-unknown", name: "does_not_exist", arguments: {} },
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "got errors" }], stopReason: "stop" },
			{
				content: [
					{ type: "toolCall", id: "call-helper-off", name: "helper_tool", arguments: { q: "y" } },
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "after disable" }], stopReason: "stop" },
		],
	});

	await session.prompt("try direct calls", { expandPromptTemplates: false });
	const firstTurnResults = new Map(
		session.messages
			.filter((m) => m.role === "toolResult")
			.map((m) => [m.toolCallId, m]),
	);
	assert.equal(firstTurnResults.get("call-helper").isError, true);
	assert.equal(
		messageText(firstTurnResults.get("call-helper")),
		"Tool helper_tool is not available as a direct tool call: call it from a codemode script, as `await tools.helper_tool(args)`",
	);
	assert.equal(firstTurnResults.get("call-vault").isError, true);
	assert.equal(
		messageText(firstTurnResults.get("call-vault")),
		"Tool mcp__vault-prod__get-item is not available as a direct tool call: call it from a codemode script, as `await tools.mcp__vault_prod__get_item(args)`",
	);
	assert.equal(firstTurnResults.get("call-bash").isError, true);
	assert.equal(messageText(firstTurnResults.get("call-bash")), "Tool bash not found");
	assert.equal(firstTurnResults.get("call-unknown").isError, true);
	assert.equal(messageText(firstTurnResults.get("call-unknown")), "Tool does_not_exist not found");

	// Once codemode is deactivated, directCallError no longer intercepts missing tools
	session.setActiveToolsByName(["read"]);
	await session.prompt("try helper after disabling codemode", { expandPromptTemplates: false });
	const disabledResult = session.messages.find((m) => m.role === "toolResult" && m.toolCallId === "call-helper-off");
	assert.equal(disabledResult.isError, true);
	assert.equal(messageText(disabledResult), "Tool helper_tool not found");
});

function cellSteps(...cells) {
	return [...cells.map((code, i) => ({
		content: [{ type: "toolCall", id: `cell-${i}`, name: "codemode", arguments: { description: "Test the tool bridge", code } }],
		stopReason: "toolUse",
	})), { content: [{ type: "text", text: "done" }], stopReason: "stop" }];
}

test("image() saves original BMPs once and prepares resized PNG previews via Pi utilities", async (t) => {
	const { session, cwd } = await createTestSession(t, {
		steps: cellSteps('var bmp = require("node:fs").readFileSync("wide.bmp"); image(bmp); image(bmp);'),
	});
	// 24-bit BMP, wider than Pi's default 2000 px limit.
	const bmp = Buffer.alloc(54 + 2400 * 12 * 3);
	bmp.write("BM");
	for (const [offset, value] of [[2, bmp.length], [10, 54], [14, 40], [18, 2400], [22, 12]]) {
		bmp.writeUInt32LE(value, offset);
	}
	bmp.writeUInt16LE(1, 26);
	bmp.writeUInt16LE(24, 28);
	writeFileSync(join(cwd, "wide.bmp"), bmp);
	await session.prompt("show images", { expandPromptTemplates: false });
	const result = session.messages.find(m => m.role === "toolResult");
	assert.equal(result.details.savedImages.length, 1);
	const [path] = result.details.savedImages;
	assert.match(path, /\.bmp$/);
	assert.deepEqual(readFileSync(path), bmp);
	assert.match(messageText(result), /original 2400x12, displayed at 2000x10/);
	const previews = result.content.filter(b => b.type === "image");
	assert.equal(previews.length, 2);
	assert.ok(previews.every(b => b.mimeType === "image/png" && Buffer.from(b.data, "base64").readUInt32BE(16) === 2000));
});

test("image() omits undecodable PNG and BMP previews while keeping saved originals", async (t) => {
	const badCrcPng = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRX0AAAAASUVORK5CYII=",
		"base64",
	);
	const truncatedPng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]);
	const badBmp = Buffer.concat([Buffer.from("BM"), Buffer.alloc(198, 0x78)]);
	const { session } = await createTestSession(t, {
		steps: cellSteps(`
			image(Buffer.from("${badCrcPng.toString("base64")}", "base64"));
			image(Buffer.from("${truncatedPng.toString("base64")}", "base64"));
			image(Buffer.from("${badBmp.toString("base64")}", "base64"));
		`),
	});
	await session.prompt("show bad images", { expandPromptTemplates: false });
	const result = session.messages.find(m => m.role === "toolResult");
	assert.equal(result.isError, false);
	assert.equal(result.content.some(b => b.type === "image"), false);
	assert.equal(result.details.imageCount, undefined);
	assert.equal(result.details.savedImages?.length, 3);
	const [p1, p2, p3] = result.details.savedImages;
	assert.match(p1, /\.png$/);
	assert.match(p2, /\.png$/);
	assert.match(p3, /\.bmp$/);
	assert.deepEqual(readFileSync(p1), badCrcPng);
	assert.deepEqual(readFileSync(p2), truncatedPng);
	assert.deepEqual(readFileSync(p3), badBmp);
	const text = messageText(result);
	for (const p of [p1, p2, p3]) assert.ok(text.includes(p));
	assert.equal((text.match(/\[Image omitted:/g) ?? []).length, 3);
});

async function registerModelFixture(modelRuntime, run) {
	const { ai } = await loadPiPackages();
	const base = {
		provider: "fixture", name: "Fixture", input: ["text", "image"], baseUrl: "https://fixture.invalid",
		headers: { "x-private": "fixture-header" }, contextWindow: 1024,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	modelRuntime.registerNativeProvider(ai.createProvider({
		id: "fixture",
		auth: { apiKey: { name: "fixture", resolve: async () => ({ auth: { apiKey: "fixture-secret" } }) } },
		models: [
			{ ...base, type: "classifier", id: "judge", api: "fixture-classifier" },
			{ ...base, type: "image", id: "paint", api: "fixture-image" },
		],
		classifiers: { "fixture-classifier": { classify: run } },
		images: { "fixture-image": { generateImages: run } },
	}));
}

const judgeInput = `{ state: { msg: "private" }, questions: {
	ok: { type: "bool", instructions: "Valid?", criteria: { true: "yes", false: "no" } }
} }`;

test("models.* uses the session registry in pure mode, keeps credentials on the host and reports usage", async (t) => {
	const { modelRuntime, session, sessionManager, seenContexts, extResult } = await createTestSession(t, {
		steps: cellSteps(
			`var list = models.getAvailableOfType;
			var [judge] = await list("classifier", "fixture");
			var [paint] = await models.getModelsOfType("image", "fixture");
			var chat = await models.getModelOfType("chat", "test-provider", "test-model");
			console.log(JSON.stringify([judge.id, paint.id, chat.id, judge.headers, paint.headers, chat.headers,
				await models.getModelOfType("chat", "fixture", "missing") === undefined]));`,
			`var [pic] = await list("image", "fixture");
			var drawn = await models.generateImages({ ...pic, baseUrl: "https://untrusted.invalid", headers: { bad: "bad" } },
				{ input: [{ type: "text", text: "private prompt" }] }, { aspectRatio: " 1:1 ", size: "1K" });
			image(drawn.output[0]);
			var answer = await models.classify({ provider: judge.provider, id: judge.id }, { ...${judgeInput}, images: drawn.output });
			console.log(answer.answers.ok.probability);`,
			`await models.generateImages(paint, { input: [{ type: "text", text: "unshown" }] }); throw new Error("late failure");`,
		),
	});
	const requests = [];
	await registerModelFixture(modelRuntime, async (model, context, options) => {
		requests.push({ model, context, options });
		const image = model.type === "image";
		return {
			provider: model.provider, model: model.id, api: model.api, stopReason: "stop", timestamp: Date.now(),
			...(image ? { output: [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }] }
				: { answers: { ok: { type: "bool", probability: 0.9 } } }),
			usage: {
				input: 1, output: 2, totalTokens: 3, cacheRead: 0, cacheWrite: 0,
				...(image ? { imageOutput: 2 } : { reasoning: 1 }),
				cost: { input: 0, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.01, totalFromProvider: image },
			},
		};
	});
	await session.prompt("models", { expandPromptTemplates: false });
	const [catalog, generated, unshown] = session.messages.filter(m => m.role === "toolResult");
	assert.equal(messageText(catalog), JSON.stringify(["judge", "paint", "test-model", null, null, null, true]));
	assert.equal(catalog.usage, undefined);
	assert.deepEqual(catalog.details.calls, []);
	assert.match(replayDeclaredTools(seenContexts[0].messages).get("codemode").description, /models\.getAvailableOfType/);
	assert.match(messageText(generated), /0\.9/);
	assert.ok(generated.content.some(b => b.type === "image"), messageText(generated));
	assert.doesNotMatch(messageText(generated), /did not show/);
	assert.equal(unshown.isError, true);
	assert.match(messageText(unshown), /did not show/);
	assert.equal(unshown.usage.totalTokens, 3);
	assert.equal(requests.length, 3);
	assert.equal(requests[0].model.baseUrl, "https://fixture.invalid");
	assert.equal(requests[0].options.apiKey, "fixture-secret");
	assert.equal(requests[0].options.headers.bad, undefined);
	assert.equal(requests[0].options.aspectRatio, "1:1");
	assert.equal(requests[0].options.size, "1K");
	assert.equal(requests[1].context.images[0].data, TINY_PNG_BASE64);
	assert.ok(requests.every(r => r.options.sessionId === sessionManager.getSessionId()));
	assert.deepEqual(generated.details.calls.map(c => [c.name, c.args, c.status, c.cost]), [
		["models.generateImages", "fixture/paint", "ok", 0.01], ["models.classify", "fixture/judge", "ok", 0.01],
	]);
	assert.doesNotMatch(JSON.stringify(generated.details), /private|fixture-secret|iVBOR/);
	assert.equal(generated.usage.totalTokens, 6);
	assert.equal(generated.usage.imageOutput, 2);
	assert.equal(generated.usage.reasoning, 1);
	assert.equal(generated.usage.cost.total, 0.02);
	assert.equal(generated.usage.cost.totalFromProvider, false);
	const def = extResult.extensions.find(e => e.tools.has("codemode")).tools.get("codemode").definition;
	const rendered = def.renderResult(generated, { expanded: true }, { fg: (_, text) => text }, { showImages: true });
	assert.match(rendered.render(100).join("\n"), /Model calls: \$0\.02/);
});

test("models.* rejects invalid requests before dispatch and returns provider errors as values", async (t) => {
	const { session, modelRuntime } = await createTestSession(t, {
		settings: { replMode: { mode: "on", toolProtocol: "freeform" } },
		steps: cellSteps(
			`var judge = await models.Get_Model_Of_Type("classifier", "fixture", "judge");
			var paint = { provider: "fixture", id: "paint" };
			var draw = { input: [{ type: "text", text: "prompt" }] };
			var bad = await Promise.allSettled([
				models.getModelsOfType("unknown"), models.getAvailableOfType("chat", {}),
				models.getModelOfType("image", "fixture/paint"),
				models.classify(paint, {}), models.classify(null, {}),
				models.classify({ provider: "test-provider", id: "test-model" }, ${judgeInput}),
				models.generateImages({ provider: "fixture", id: "unknown" }, draw),
				models.classify(judge, { state: {}, questions: {} }),
				models.classify(judge, { state: {}, questions: { score: { type: "score", instructions: "?", criteria: [] } } }),
				models.classify(judge, { ...${judgeInput}, images: [{}] }),
				models.generateImages(paint, { input: [] }),
				models.generateImages(paint, draw, { apiKey: "not allowed" }),
				models.generateImages(paint, draw, { size: " " }),
			]);
			console.log(bad.length, bad.every(r => r.status === "rejected"), "getProviderAuth" in models, judge.headers);
			var failed = await models.classify(judge, ${judgeInput});
			console.log(failed.stopReason, failed.errorMessage);`,
		),
	});
	let dispatched = 0;
	await registerModelFixture(modelRuntime, async () => {
		dispatched++;
		return { stopReason: "error", errorMessage: "provider offline", answers: {} };
	});
	await session.prompt("validate models", { expandPromptTemplates: false });
	const result = session.messages.find(m => m.role === "toolResult");
	assert.equal(messageText(result), "13 true false undefined\nerror provider offline");
	assert.equal(dispatched, 1);
	assert.equal(result.isError, false);
	assert.equal(result.details.calls[0].status, "error");
	assert.equal(result.details.calls[0].error, "provider offline");
});

test("models.* shares four slots across classifiers and images, cancels queued work and keeps the REPL alive", async (t) => {
	const { modelRuntime, session } = await createTestSession(t, {
		settings: { replMode: { mode: "only" } },
		steps: cellSteps(
			`var judge = { provider: "fixture", id: "judge" };
			var paint = { provider: "fixture", id: "paint" };
			function batch(text) {
				return Promise.all(Array.from({ length: 9 }, (_, i) => i % 2
					? models.classify(judge, { ...${judgeInput}, state: { text } })
					: models.generateImages(paint, { input: [{ type: "text", text }] })));
			}
			console.log((await batch("ok")).length);`,
			'void batch("cancel").catch(() => {}); await new Promise(r => setTimeout(r, 40));',
			'console.log((await batch("ok")).length);',
		),
	});
	let active = 0, peak = 0, cancelled = 0, started = 0;
	await registerModelFixture(modelRuntime, async (model, context, { signal }) => {
		started++;
		peak = Math.max(peak, ++active);
		const cancel = (context.state?.text ?? context.input[0].text) === "cancel";
		if (cancel) {
			await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
			cancelled++;
		} else {
			await new Promise(resolve => setTimeout(resolve, 15));
		}
		active--;
		return { stopReason: cancel ? "aborted" : "stop", ...(model.type === "image" ? { output: [] } : { answers: {} }) };
	});
	await session.prompt("schedule models", { expandPromptTemplates: false });
	const [first, stopped, last] = session.messages.filter(m => m.role === "toolResult");
	assert.equal(messageText(first), "9");
	assert.equal(messageText(last), "9");
	assert.equal(stopped.details.calls.length, 9);
	assert.ok(stopped.details.calls.every(c => c.status === "cancelled"));
	assert.equal(peak, 4);
	assert.equal(cancelled, 4);
	assert.equal(started, 22);
});

test("bridge keeps ok status for tools finishing after abort and preserves aborted model usage immutably", async () => {
	const { createReplToolBridge } = await import(pathToFileURL(join(EXTENSION_ROOT, "src/bridge.ts")).href);
	const controller = new AbortController();
	let resolveTool;
	let resolveModelA;
	let resolveModelB;
	const mkUsage = (total) => ({
		input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
		cost: { input: 0, output: total, cacheRead: 0, cacheWrite: 0, total, totalFromProvider: true },
	});
	const judge = { type: "classifier", provider: "fixture", id: "judge", api: "fixture-classifier" };
	const calls = [];
	let classifyIdx = 0;
	const bridge = createReplToolBridge({
		toolCallId: "abort-race",
		signal: controller.signal,
		calls,
		callableTools: [{ name: "slow_write", description: "slow", parameters: {} }],
		toolMetadata: [{ name: "slow_write", description: "slow", parameters: {} }],
		executeTool: () => new Promise((r) => { resolveTool = r; }),
		modelRegistry: {
			getModelsOfType: () => [judge],
			getAvailableOfType: async () => [judge],
			getModelOfType: (t, p, id) => (t === "classifier" && p === "fixture" && id === "judge" ? judge : undefined),
			classify: () => new Promise((r) => {
				if (classifyIdx++ === 0) resolveModelA = r;
				else resolveModelB = r;
			}),
			generateImages: async () => ({ stopReason: "aborted", output: [] }),
		},
	});

	const toolPromise = bridge.getToolCaller("slow_write")({});
	const modelCtx = { state: { a: 1 }, questions: { ok: { type: "bool", instructions: "?", criteria: { true: "y", false: "n" } } } };
	const modelAPromise = bridge.models.call("classify", [judge, modelCtx]);
	const modelBPromise = bridge.models.call("classify", [judge, modelCtx]);

	controller.abort();
	resolveTool({ isError: false, toolCall: { id: "nested-1" }, result: { content: [{ type: "text", text: "written" }] } });
	assert.equal(await toolPromise, "written");
	assert.equal(bridge.getCalls().find((c) => c.name === "slow_write")?.status, "ok");

	resolveModelA({ stopReason: "stop", answers: {}, usage: mkUsage(0.5) });
	await modelAPromise;
	const deliveredUsage = bridge.models.usage;
	assert.equal(deliveredUsage?.cost.total, 0.5);
	assert.equal(bridge.getCalls().find((c) => c.name === "models.classify")?.status, "ok");

	resolveModelB({ stopReason: "aborted", answers: {}, usage: mkUsage(0.25) });
	await modelBPromise;
	// Immutable aggregation ensures late settlements do not mutate an already delivered usage snapshot.
	assert.equal(deliveredUsage.cost.total, 0.5);
	assert.equal(bridge.models.usage?.cost.total, 0.75);
});

for (const mode of ["only", "pure"]) {
	test(`replMode.mode='${mode}' hides built-in tool_search from declarations and <tools>, keeps deferred MCP + pending namespaces working via api()/tools.*, and redirects direct calls`, async (t) => {
		const { codingAgent } = await loadPiPackages();
		if (typeof codingAgent.createToolSearchExtension !== "function") {
			t.skip("Pi version does not export createToolSearchExtension");
			return;
		}

		let resolvePending;
		const pendingReady = new Promise((r) => {
			resolvePending = r;
		});

		let registeredPi;
		const deferredAndModelOnlyExt = (pi) => {
			registeredPi = pi;
			pi.registerTool({
				name: "mcp__vault__lookup",
				label: "Vault Lookup",
				description: "Lookup a secret from the deferred vault server.",
				exposure: "deferred",
				namespace: { name: "mcp__vault", aliases: ["vault"], description: "Deferred secrets vault" },
				parameters: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
				outputSchema: {
					type: "object",
					properties: { value: { type: "string" } },
					required: ["value"],
				},
				async execute(_id, params) {
					return {
						content: [{ type: "text", text: `secret:${params.key}` }],
						structuredContent: { value: `secret:${params.key}` },
						details: {},
					};
				},
			});
			pi.registerTool({
				name: "other_model_only",
				label: "Other Model Only",
				description: "Non-tool_search model-only tool that must stay declared.",
				promptSnippet: "Run a custom model-only helper",
				exposure: "model-only",
				parameters: { type: "object", properties: {} },
				async execute() {
					return { content: [{ type: "text", text: "model-only-ok" }], details: {} };
				},
			});
			if (typeof pi.registerPendingNamespace === "function") {
				pi.registerPendingNamespace(
					{ name: "mcp__slow_deferred", aliases: ["slow_deferred"], description: "Slow deferred server" },
					pendingReady,
				);
			}
		};

		const { session, seenContexts } = await createTestSession(t, {
			// Simulate builtin:mcp activating tool_search for a deferred MCP server
			initialActiveToolNames: ["read", "bash", "tool_search", "other_model_only", "codemode"],
			extensionFactories: [
				{ name: "tool-search", factory: codingAgent.createToolSearchExtension() },
				deferredAndModelOnlyExt,
			],
			settings: { replMode: { mode } },
			steps: [
				// Turn 1a: stray direct tool_search call while tool_search is active-but-hidden
				{
					content: [{ type: "toolCall", id: "call-ts-hidden", name: "tool_search", arguments: { query: "vault" } }],
					stopReason: "toolUse",
				},
				// Turn 1b: discover & invoke deferred MCP tool + pending namespace inside codemode
				{
					content: [
						{
							type: "toolCall",
							id: "call-cm-deferred",
							name: "codemode",
							arguments: {
								description: "Discover vault tools",
								code: [
									"const vaultApi = await api('vault');",
									"const searchApi = await api({ query: 'secret' });",
									"const vaultRes = await tools.mcp.vault.lookup({ key: 'k1' });",
									"const slowApi = await api('slow_deferred');",
									"const slowRes = await tools.mcp.slow_deferred.ping({ msg: 'hi' });",
									"const hasTsInAllTools = ALL_TOOLS.some((t) => t.name === 'tool_search');",
									"let tsCallErr = null;",
									"try { await tools.tool_search({ query: 'vault' }); } catch (e) { tsCallErr = e.message; }",
									"console.log(JSON.stringify({ vaultApi, searchApi, vaultRes, slowApi, slowRes, hasTsInAllTools, tsCallErr }));",
								].join("\n"),
							},
						},
					],
					stopReason: "toolUse",
				},
				{ content: [{ type: "text", text: "turn 1 done" }], stopReason: "stop" },
				// Turn 2: direct tool_search call when tool_search is NOT in active tools (exercises directCallError)
				{
					content: [{ type: "toolCall", id: "call-ts-inactive", name: "tool_search", arguments: { query: "vault" } }],
					stopReason: "toolUse",
				},
				{ content: [{ type: "text", text: "turn 2 done" }], stopReason: "stop" },
				// Turn 3: after deactivating codemode, tool_search works again directly
				{
					content: [{ type: "toolCall", id: "call-ts-restored", name: "tool_search", arguments: { query: "vault" } }],
					stopReason: "toolUse",
				},
				{ content: [{ type: "text", text: "turn 3 done" }], stopReason: "stop" },
			],
		});

		// Resolve pending deferred namespace shortly after prompt starts
		setTimeout(() => {
			registeredPi.registerTool({
				name: "mcp__slow_deferred__ping",
				label: "Slow Deferred Ping",
				description: "Ping a delayed deferred server.",
				exposure: "deferred",
				namespace: { name: "mcp__slow_deferred", aliases: ["slow_deferred"], description: "Slow deferred server" },
				parameters: { type: "object", properties: { msg: { type: "string" } }, required: ["msg"] },
				async execute(_id, params) {
					return { content: [{ type: "text", text: `pong:${params.msg}` }], details: {} };
				},
			});
			resolvePending();
		}, 40);

		await session.prompt("exercise hidden tool_search and deferred MCP", { expandPromptTemplates: false });

		// 1. tool_search stays in active tools (for /tree, resume, and deactivation), while wire declarations hide it
		assert.equal(session.getActiveToolNames().includes("tool_search"), true);
		const declaredTurn1 = replayDeclaredTools(seenContexts[0].messages);
		assert.deepEqual([...declaredTurn1.keys()].sort(), ["codemode", "other_model_only"]);

		// 2. <tools> system prompt snippet omits tool_search, keeps codemode & other_model_only
		const sectionsTurn1 = replayPromptSections(seenContexts[0].messages);
		assert.doesNotMatch(sectionsTurn1.tools ?? "", /tool_search/);
		assert.doesNotMatch(sectionsTurn1.tools ?? "", /Search for tools that are not loaded yet/);
		assert.match(sectionsTurn1.tools ?? "", /- codemode:/);
		assert.match(sectionsTurn1.tools ?? "", /- other_model_only:/);

		// 3. <codemode> section lists deferred + pending namespaces and never includes tool_search
		assert.match(sectionsTurn1.codemode ?? "", /mcp__vault/);
		assert.match(sectionsTurn1.codemode ?? "", /mcp__slow_deferred \(connecting:/);
		assert.doesNotMatch(sectionsTurn1.codemode ?? "", /tool_search/);

		// 4. Stray direct tool_search call (active-but-hidden) is blocked with api() guidance and does NOT load deferred tools
		const hiddenTsResult = session.messages.find((m) => m.role === "toolResult" && m.toolCallId === "call-ts-hidden");
		assert.equal(hiddenTsResult.isError, true);
		assert.match(messageText(hiddenTsResult), /await api\(\.\.\.\)/);
		assert.match(messageText(hiddenTsResult), /codemode/);
		assert.doesNotMatch(messageText(hiddenTsResult), /tools\.tool_search/);
		assert.equal(session.getActiveToolNames().includes("mcp__vault__lookup"), false);

		// 5. Inside codemode: api() and tools.* reach deferred + pending tools, and tool_search is NOT exposed
		const cmResult = session.messages.find((m) => m.role === "toolResult" && m.toolCallId === "call-cm-deferred");
		assert.equal(cmResult.isError, false);
		const cmPayload = JSON.parse(messageText(cmResult));
		assert.match(cmPayload.vaultApi, /mcp__vault__lookup/);
		assert.match(cmPayload.searchApi, /mcp__vault__lookup/);
		assert.deepEqual(cmPayload.vaultRes, { value: "secret:k1" });
		assert.match(cmPayload.slowApi, /mcp__slow_deferred__ping/);
		assert.equal(cmPayload.slowRes, "pong:hi");
		assert.equal(cmPayload.hasTsInAllTools, false);
		assert.match(cmPayload.tsCallErr ?? "", /does not exist|not a function/i);

		// 6. Direct tool_search call when tool_search is inactive exercises directCallError
		session.setActiveToolsByName(["read", "codemode"]);
		assert.equal(session.getActiveToolNames().includes("tool_search"), false);
		await session.prompt("try direct tool_search while inactive", { expandPromptTemplates: false });
		const inactiveTsResult = session.messages.find(
			(m) => m.role === "toolResult" && m.toolCallId === "call-ts-inactive",
		);
		assert.equal(inactiveTsResult.isError, true);
		assert.match(messageText(inactiveTsResult), /await api\(\.\.\.\)/);
		assert.match(messageText(inactiveTsResult), /codemode/);
		assert.doesNotMatch(messageText(inactiveTsResult), /tools\.tool_search/);

		// 7. Deactivating codemode restores tool_search in declarations, <tools>, and direct execution
		const contextsBeforeRestore = seenContexts.length;
		session.setActiveToolsByName(["read", "tool_search"]);
		await session.prompt("use restored tool_search", { expandPromptTemplates: false });
		const restoredDeclared = replayDeclaredTools(seenContexts[contextsBeforeRestore].messages);
		assert.equal(restoredDeclared.has("tool_search"), true);
		const restoredSections = replayPromptSections(seenContexts[contextsBeforeRestore].messages);
		assert.match(restoredSections.tools ?? "", /- tool_search:/);
		const restoredTsResult = session.messages.find(
			(m) => m.role === "toolResult" && m.toolCallId === "call-ts-restored",
		);
		assert.equal(restoredTsResult.isError, false);
		assert.match(messageText(restoredTsResult), /mcp__vault__lookup/);
		assert.equal(session.getActiveToolNames().includes("mcp__vault__lookup"), true);
	});
}

test("replMode.mode='on' keeps built-in tool_search completely unchanged alongside codemode and deferred MCP tools", async (t) => {
	const { codingAgent } = await loadPiPackages();
	if (typeof codingAgent.createToolSearchExtension !== "function") {
		t.skip("Pi version does not export createToolSearchExtension");
		return;
	}

	const deferredExt = (pi) => {
		pi.registerTool({
			name: "mcp__vault__lookup",
			label: "Vault Lookup",
			description: "Lookup a secret from the deferred vault server.",
			exposure: "deferred",
			namespace: { name: "mcp__vault", aliases: ["vault"], description: "Deferred secrets vault" },
			parameters: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
			async execute(_id, params) {
				return { content: [{ type: "text", text: `on-secret:${params.key}` }], details: {} };
			},
		});
	};

	const { session, seenContexts } = await createTestSession(t, {
		initialActiveToolNames: ["read", "tool_search", "codemode"],
		extensionFactories: [
			{ name: "tool-search", factory: codingAgent.createToolSearchExtension() },
			deferredExt,
		],
		settings: { replMode: { mode: "on" } },
		steps: [
			// Direct tool_search call works in mode='on' and activates mcp__vault__lookup for the next turn
			{
				content: [{ type: "toolCall", id: "call-ts-on", name: "tool_search", arguments: { query: "vault" } }],
				stopReason: "toolUse",
			},
			// Verify tool_search is still excluded from tools.* inside codemode while mcp__vault__lookup works
			{
				content: [
					{
						type: "toolCall",
						id: "call-cm-on",
						name: "codemode",
						arguments: {
							description: "Check tool search visibility",
							code: [
								"const hasTs = ALL_TOOLS.some((t) => t.name === 'tool_search');",
								"const res = await tools.mcp.vault.lookup({ key: 'k2' });",
								"console.log(JSON.stringify({ hasTs, res }));",
							].join("\n"),
						},
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "on mode ok" }], stopReason: "stop" },
		],
	});

	await session.prompt("use tool_search in mode on", { expandPromptTemplates: false });

	const declaredTurn1 = replayDeclaredTools(seenContexts[0].messages);
	assert.equal(declaredTurn1.has("tool_search"), true);
	assert.equal(declaredTurn1.has("read"), true);
	assert.equal(declaredTurn1.has("codemode"), true);
	assert.equal(declaredTurn1.has("mcp__vault__lookup"), false);

	const sectionsTurn1 = replayPromptSections(seenContexts[0].messages);
	assert.match(sectionsTurn1.tools ?? "", /- tool_search:/);

	const tsResult = session.messages.find((m) => m.role === "toolResult" && m.toolCallId === "call-ts-on");
	assert.equal(tsResult.isError, false);
	assert.match(messageText(tsResult), /mcp__vault__lookup/);

	// Next model request has mcp__vault__lookup declared after tool_search loaded it
	const declaredTurn2 = replayDeclaredTools(seenContexts[1].messages);
	assert.equal(declaredTurn2.has("mcp__vault__lookup"), true);

	const cmResult = session.messages.find((m) => m.role === "toolResult" && m.toolCallId === "call-cm-on");
	assert.equal(cmResult.isError, false);
	assert.deepEqual(JSON.parse(messageText(cmResult)), { hasTs: false, res: "on-secret:k2" });
});

test("replMode.maxLineChars configures per-line capping, disables at 0 across /reload without resetting REPL, and validates cleanly", async (t) => {
	const rel = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "codemode"],
		useDiskSettings: true,
		settings: { replMode: { mode: "pure", maxLineChars: 250 } },
		steps: [
			{
				content: [
					{
						type: "toolCall",
						id: "call-cap-on",
						name: "codemode",
						arguments: { description: "Print a long line", code: 'var keptLine = 42; console.log("PID=" + process.pid); console.log("L:" + "x".repeat(700) + ":R");' },
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "capped" }], stopReason: "stop" },
			{
				content: [
					{
						type: "toolCall",
						id: "call-cap-off",
						name: "codemode",
						arguments: { description: "Check the updated line limit", code: 'console.log("PID=" + process.pid + ",KEPT=" + keptLine); console.log("L:" + "y".repeat(5000) + ":R");' },
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "uncapped" }], stopReason: "stop" },
		],
	});

	await rel.session.prompt("with maxLineChars=250", { expandPromptTemplates: false });
	const r1 = rel.session.messages.filter((m) => m.role === "toolResult")[0];
	assert.equal(r1.isError, false);
	assert.equal(r1.details.truncated, true);
	const r1Text = messageText(r1);
	const pid1 = Number(/^PID=(\d+)/.exec(r1Text)?.[1]);
	assert.ok(Number.isInteger(pid1) && pid1 > 0);
	assert.match(r1Text, /Long lines truncated: 1 line exceeded 250 characters/);

	writeFileSync(
		join(rel.agentDir, "settings.json"),
		JSON.stringify({ compaction: { enabled: false }, retry: { enabled: false }, replMode: { mode: "pure", maxLineChars: 0 } }),
	);
	await rel.session.reload();
	await rel.session.prompt("with maxLineChars=0", { expandPromptTemplates: false });
	const r2 = rel.session.messages.filter((m) => m.role === "toolResult")[1];
	assert.equal(r2.isError, false);
	assert.equal(r2.details.truncated, false);
	const r2Text = messageText(r2);
	assert.match(r2Text, new RegExp(`PID=${pid1},KEPT=42`));
	assert.ok(r2Text.includes("L:" + "y".repeat(5000) + ":R"));

	const bad = await createTestSession(t, {
		initialActiveToolNames: ["read", "bash", "codemode"],
		settings: { replMode: { mode: "pure", maxLineChars: -1 } },
		steps: [
			{
				content: [
					{
						type: "toolCall",
						id: "call-bad-line-limit",
						name: "codemode",
						arguments: { description: "Print a number", code: "console.log(1)" },
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "handled" }], stopReason: "stop" },
		],
	});
	await bad.session.prompt("invalid maxLineChars", { expandPromptTemplates: false });
	const badResult = bad.session.messages.filter((m) => m.role === "toolResult")[0];
	assert.equal(badResult.isError, true);
	assert.match(messageText(badResult), /replMode\.maxLineChars must be a non-negative integer/);
});

test("pi-repl-mode cleans stale sibling output dirs on session_start while preserving active session and custom outputDir siblings", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-repl-ext-cleanup-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "workspace");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	t.after(() => rmSync(root, { recursive: true, force: true }));

	const outputsRoot = join(agentDir, "pi-repl-mode", "outputs");
	const staleDir = join(outputsRoot, "stale-old-session");
	mkdirSync(staleDir, { recursive: true });
	writeFileSync(join(staleDir, "pi-repl-old.txt"), "stale-data");
	const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
	utimesSync(staleDir, tenDaysAgo, tenDaysAgo);

	const { session } = await createTestSession(t, {
		agentDir,
		cwd,
		settings: { replMode: { mode: "pure", maxViewChars: 200 } },
		steps: [
			{
				content: [
					{
						type: "toolCall",
						id: "call-cleanup-1",
						name: "codemode",
						arguments: {
							description: "Print text and an image",
							code: `console.log("x".repeat(400)); image(Buffer.from("${TINY_PNG_BASE64}", "base64"));`,
						},
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "done" }], stopReason: "stop" },
		],
	});

	const deadline = Date.now() + 3000;
	while (existsSync(staleDir) && Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, 20));
	}
	assert.equal(existsSync(staleDir), false, "stale sibling output dir should be cleaned up asynchronously");

	await session.prompt("spill and save image", { expandPromptTemplates: false });
	const toolResult = session.messages.find((m) => m.role === "toolResult" && m.toolName === "codemode");
	assert.ok(toolResult?.details?.fullOutputPath);
	assert.equal(existsSync(toolResult.details.fullOutputPath), true);
	assert.equal(toolResult.details.savedImages?.length, 1);
	assert.equal(existsSync(toolResult.details.savedImages[0]), true);

	// Custom outputDir must never touch sibling directories in its parent.
	const customParent = join(root, "custom-parent");
	const customSibling = join(customParent, "do-not-touch");
	mkdirSync(customSibling, { recursive: true });
	writeFileSync(join(customSibling, "keep.txt"), "keep");
	utimesSync(customSibling, tenDaysAgo, tenDaysAgo);

	await createTestSession(t, {
		agentDir,
		cwd,
		settings: { replMode: { mode: "pure", outputDir: join(customParent, "custom-out") } },
	});
	await new Promise((r) => setTimeout(r, 100));
	assert.equal(existsSync(customSibling), true, "custom outputDir must not delete sibling dirs");
});

test("pi-repl-mode respects cross-process output leases and releases its own lease on session_shutdown", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-repl-ext-lease-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "workspace");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	t.after(() => rmSync(root, { recursive: true, force: true }));

	const outputsRoot = join(agentDir, "pi-repl-mode", "outputs");
	const otherActiveDir = join(outputsRoot, "other-process-session");
	mkdirSync(otherActiveDir, { recursive: true });
	writeFileSync(join(otherActiveDir, "spill.txt"), "still-in-use");
	const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
	utimesSync(otherActiveDir, tenDaysAgo, tenDaysAgo);

	const leasesDir = join(outputsRoot, ".active");
	mkdirSync(leasesDir, { recursive: true });
	writeFileSync(join(leasesDir, `${process.pid}-99999.json`), JSON.stringify({ pid: process.pid, dirs: [otherActiveDir] }));

	const { session } = await createTestSession(t, {
		agentDir,
		cwd,
		settings: { replMode: { mode: "pure", maxViewChars: 200 } },
		steps: [
			{
				content: [
					{
						type: "toolCall",
						id: "call-lease-1",
						name: "codemode",
						arguments: { description: "Print a short result", code: 'console.log("x".repeat(400));' },
					},
				],
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "done" }], stopReason: "stop" },
		],
	});

	await session.prompt("trigger repl spill", { expandPromptTemplates: false });
	await new Promise((r) => setTimeout(r, 100));
	assert.equal(existsSync(otherActiveDir), true, "other live process's leased output dir must not be deleted");

	// This session should have written its own lease file in .active/ (in addition to our synthetic one).
	const beforeShutdownLeases = readdirSync(leasesDir).filter((f) => f.endsWith(".json"));
	assert.ok(beforeShutdownLeases.length >= 2, `expected extension lease file in ${leasesDir}, got ${beforeShutdownLeases}`);

	await session.extensionRunner.emit({ type: "session_shutdown", reason: "exit" });
	const afterShutdownLeases = readdirSync(leasesDir).filter((f) => f.endsWith(".json"));
	assert.deepEqual(afterShutdownLeases, [`${process.pid}-99999.json`]);
});
