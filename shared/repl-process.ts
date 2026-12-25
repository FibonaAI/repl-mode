import { spawn } from "node:child_process";

export interface ChildExitCleanupState {
	liveChildPids: Set<number>;
	registered: boolean;
}

/** Terminate a child process group (or process on Windows) synchronously. */
export function killProcessTreeSync(
	pid: number,
	signal: NodeJS.Signals = "SIGKILL",
	groupOnly = false,
): void {
	if (!Number.isInteger(pid) || pid <= 0) return;
	if (process.platform === "win32") {
		if (groupOnly) return;
		try {
			spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).unref();
		} catch {
			try {
				process.kill(pid, signal);
			} catch {
				/* Already exited. */
			}
		}
		return;
	}
	try {
		process.kill(-pid, signal);
	} catch {
		if (groupOnly) return;
		try {
			process.kill(pid, signal);
		} catch {
			/* Already exited. */
		}
	}
}

/** Create a process-wide live child PID registry with one-time exit cleanup. */
export function createChildExitCleanup(globalSymbolKey: string): {
	liveChildPids: Set<number>;
	registerExitCleanup: () => void;
} {
	const key = Symbol.for(globalSymbolKey);
	const store = globalThis as Record<symbol, ChildExitCleanupState | undefined>;
	let state = store[key];
	if (!state) {
		state = { liveChildPids: new Set(), registered: false };
		store[key] = state;
	}
	const registerExitCleanup = (): void => {
		if (state.registered) return;
		state.registered = true;
		process.once("exit", () => {
			for (const pid of state.liveChildPids) killProcessTreeSync(pid, "SIGKILL");
			state.liveChildPids.clear();
		});
	};
	return { liveChildPids: state.liveChildPids, registerExitCleanup };
}
