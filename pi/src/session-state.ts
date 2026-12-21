import { statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { NodeReplRuntime } from "./node-repl.ts";
import { CODEMODE_TOOL_NAME, REPL_COMPACTION_NOTICE, REPL_RESET_MESSAGE_TYPE } from "./prompt.ts";

const RELOAD_HANDOFF_KEY = Symbol.for("pi-repl-mode.reload-handoff");
const RELOAD_HANDOFF_TTL_MS = 10_000;

/** Runtime source files fingerprinted before adopting a live REPL child across `/reload`. */
const RUNTIME_SOURCE_PATHS = [
	fileURLToPath(new URL("./node-repl.ts", import.meta.url)),
	fileURLToPath(new URL("./node-repl-child.mjs", import.meta.url)),
	fileURLToPath(new URL("./tools-proxy.mjs", import.meta.url)),
	fileURLToPath(new URL("./vendor/pi-codemode/names.js", import.meta.url)),
	fileURLToPath(new URL("./repl-memory.ts", import.meta.url)),
	fileURLToPath(new URL("./images.ts", import.meta.url)),
	fileURLToPath(new URL("./output-format.mjs", import.meta.url)),
];

export interface AliveCompactionSummary {
	timestamp: number;
	summary: string;
}

export interface ReloadHandoffEntry {
	runtime: NodeReplRuntime;
	cwd: string;
	envDir: string | undefined;
	outputDir: string;
	defaultTimeout: number;
	fingerprint: string;
	aliveCompactionSummary: AliveCompactionSummary | undefined;
	timer: ReturnType<typeof setTimeout>;
}

function getReloadHandoffMap(): Map<string, ReloadHandoffEntry> {
	const store = globalThis as Record<symbol, Map<string, ReloadHandoffEntry> | undefined>;
	let map = store[RELOAD_HANDOFF_KEY];
	if (!map) {
		map = new Map();
		store[RELOAD_HANDOFF_KEY] = map;
	}
	return map;
}

function getRuntimeFingerprint(): string {
	return RUNTIME_SOURCE_PATHS.map((filePath) => {
		try {
			const stat = statSync(filePath);
			return `${stat.mtimeMs}:${stat.size}`;
		} catch {
			return "missing";
		}
	}).join("|");
}

export function takeReloadHandoff(sessionId: string): ReloadHandoffEntry | undefined {
	const map = getReloadHandoffMap();
	const entry = map.get(sessionId);
	if (!entry) return undefined;
	clearTimeout(entry.timer);
	map.delete(sessionId);
	return entry;
}

export function storeReloadHandoff(
	sessionId: string,
	params: {
		runtime: NodeReplRuntime;
		cwd: string;
		defaultTimeout: number;
		aliveCompactionSummary: AliveCompactionSummary | undefined;
	},
): void {
	const map = getReloadHandoffMap();
	const { runtime, cwd, defaultTimeout, aliveCompactionSummary } = params;
	const timer = setTimeout(() => {
		const pending = map.get(sessionId);
		if (pending?.runtime === runtime) {
			map.delete(sessionId);
			runtime.close();
		}
	}, RELOAD_HANDOFF_TTL_MS);
	timer.unref?.();

	map.set(sessionId, {
		runtime,
		cwd,
		envDir: runtime.envDir,
		outputDir: runtime.outputDir,
		defaultTimeout,
		fingerprint: getRuntimeFingerprint(),
		aliveCompactionSummary,
		timer,
	});
}

export function canAdoptReloadHandoff(
	handoff: ReloadHandoffEntry,
	expected: {
		reason: string;
		cwd: string;
		envDir: string | undefined;
		outputDir: string;
		defaultTimeout: number;
		maxMemoryMiB: number | undefined;
	},
): boolean {
	return (
		expected.reason === "reload" &&
		!handoff.runtime.closed &&
		handoff.runtime.hasExecuted &&
		!handoff.runtime.isRunning &&
		handoff.cwd === expected.cwd &&
		handoff.envDir === expected.envDir &&
		handoff.outputDir === expected.outputDir &&
		handoff.defaultTimeout === expected.defaultTimeout &&
		expected.maxMemoryMiB !== undefined &&
		handoff.runtime.maxMemoryMiB === expected.maxMemoryMiB &&
		handoff.fingerprint === getRuntimeFingerprint()
	);
}

export function sessionStartReasonLabel(reason: string): string {
	switch (reason) {
		case "resume":
			return "session resumed";
		case "fork":
			return "session forked";
		case "reload":
			return "extensions reloaded";
		case "new":
			return "new session started";
		default:
			return "new Pi process started";
	}
}

function entryTouchesReplState(entry: SessionEntry, ignoreSummaryEntryId?: string): boolean {
	if (entry.type === "compaction") return true;
	if (entry.type === "branch_summary") return entry.id !== ignoreSummaryEntryId;
	if (entry.type !== "message") return false;
	const msg = entry.message as {
		role?: string;
		toolName?: string;
		content?: Array<{ type?: string; name?: string }>;
	};
	if (msg.role === "toolResult" && msg.toolName === CODEMODE_TOOL_NAME) return true;
	if (
		msg.role === "assistant" &&
		Array.isArray(msg.content) &&
		msg.content.some((block) => block?.type === "toolCall" && block.name === CODEMODE_TOOL_NAME)
	) {
		return true;
	}
	return false;
}

/**
 * Determine whether switching from `oldLeafId` to `newLeafId` crosses any
 * `codemode` execution (or compaction / prior branch summary) on either side
 * of their lowest common ancestor. Fails safe (`true`) if paths are unavailable.
 */
export function treeSwitchChangesReplState(
	ctx: ExtensionContext,
	oldLeafId: string | null,
	newLeafId: string | null,
	currentSummaryEntryId?: string,
): boolean {
	if (oldLeafId === newLeafId) return false;
	const getBranch = ctx.sessionManager.getBranch?.bind(ctx.sessionManager);
	if (!getBranch) return true;

	const oldBranch = oldLeafId ? getBranch(oldLeafId) : [];
	const newBranch = newLeafId ? getBranch(newLeafId) : [];
	if ((oldLeafId && oldBranch.length === 0) || (newLeafId && newBranch.length === 0)) {
		return true;
	}

	let common = 0;
	while (common < oldBranch.length && common < newBranch.length && oldBranch[common]?.id === newBranch[common]?.id) {
		common++;
	}

	for (let i = common; i < oldBranch.length; i++) {
		const entry = oldBranch[i];
		if (entry && entryTouchesReplState(entry)) return true;
	}
	for (let i = common; i < newBranch.length; i++) {
		const entry = newBranch[i];
		if (entry && entryTouchesReplState(entry, currentSummaryEntryId)) return true;
	}
	return false;
}

export function branchNeedsReplResetNotice(entries: readonly SessionEntry[]): boolean {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (!entry) continue;
		if (entry.type === "custom_message" && entry.customType === REPL_RESET_MESSAGE_TYPE) return false;
		if (entry.type === "compaction" || entry.type === "branch_summary") return true;
		if (entry.type === "message") {
			const msg = entry.message as {
				role?: string;
				toolName?: string;
				details?: { replReset?: boolean };
				content?: Array<{ type?: string; name?: string }>;
			};
			if (msg.role === "toolResult" && msg.toolName === CODEMODE_TOOL_NAME) {
				return msg.details?.replReset !== true;
			}
			if (
				msg.role === "assistant" &&
				Array.isArray(msg.content) &&
				msg.content.some((block) => block?.type === "toolCall" && block.name === CODEMODE_TOOL_NAME)
			) {
				return true;
			}
		}
	}
	return false;
}

export function appendAliveCompactionNotice<T extends { role?: string; timestamp?: number; summary?: string }>(
	messages: readonly T[],
	target: AliveCompactionSummary,
): T[] | undefined {
	let changed = false;
	const nextMessages = messages.map((message) => {
		if (
			message.role === "compactionSummary" &&
			message.timestamp === target.timestamp &&
			message.summary === target.summary &&
			!message.summary.includes(REPL_COMPACTION_NOTICE)
		) {
			changed = true;
			return {
				...message,
				summary: `${message.summary}\n\n${REPL_COMPACTION_NOTICE}`,
			};
		}
		return message;
	});
	return changed ? nextMessages : undefined;
}
