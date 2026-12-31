import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
export const DEFAULT_MAX_MEMORY_MIB = 512;
export const DEFAULT_MEMORY_WARNING_RATIO = 0.8;
const MIB = 1024 * 1024;

export interface MemoryWarningInfo {
	rssMiB: number;
	limitMiB: number;
}

export function resolveMaxMemoryMiB(value: unknown, label = "maxMemoryMiB"): number {
	if (value === undefined || value === null) return DEFAULT_MAX_MEMORY_MIB;
	if (typeof value !== "number" || !Number.isInteger(value) || value <= 0 || !Number.isSafeInteger(value * MIB)) {
		throw new TypeError(`${label} must be a positive integer in MiB`);
	}
	return value;
}

export function resolveMemoryWarningRatio(value: unknown, label = "memoryWarningRatio"): number | null {
	if (value === undefined) return DEFAULT_MEMORY_WARNING_RATIO;
	if (value === null || value === 0) return null;
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
		throw new TypeError(`${label} must be a number in (0, 1], or 0/null to disable`);
	}
	return value;
}

export function memoryLimitReason(rssBytes: number | undefined, limitMiB: number): string | undefined {
	return typeof rssBytes === "number" && rssBytes > limitMiB * MIB
		? `REPL memory limit exceeded (${Math.ceil(rssBytes / MIB)} MiB RSS, limit ${limitMiB} MiB)`
		: undefined;
}

/** Track post-cell RSS per child; only a recovery or a settings change re-arms both levels. */
export function createMemoryWarningTracker(limitMiB: number) {
	const limitBytes = limitMiB * MIB;
	let previousRatio: number | null = DEFAULT_MEMORY_WARNING_RATIO;
	let highestLevel = 0;

	return function checkMemoryWarning(
		rssBytes: number | undefined,
		warningRatio: number | null = DEFAULT_MEMORY_WARNING_RATIO,
	): MemoryWarningInfo | undefined {
		if (warningRatio !== previousRatio) {
			previousRatio = warningRatio;
			highestLevel = 0;
		}
		if (warningRatio === null || warningRatio <= 0 || typeof rssBytes !== "number" || !Number.isFinite(rssBytes)) {
			return undefined;
		}
		if (rssBytes < limitBytes * warningRatio) {
			// A custom threshold below 75% must also be cleared before re-arming.
			if (rssBytes < limitBytes * 0.75) highestLevel = 0;
			return undefined;
		}
		if (rssBytes > limitBytes) return undefined;

		const level = rssBytes >= limitBytes * 0.95 ? 2 : 1;
		if (level <= highestLevel) return undefined;
		highestLevel = level;
		return { rssMiB: Math.ceil(rssBytes / MIB), limitMiB };
	};
}

/** Read resident bytes from outside the REPL, even while its JS thread is blocked. */
async function readProcessRss(pid: number): Promise<number> {
	let bytes: number;
	if (process.platform === "linux") {
		const status = await readFile(`/proc/${pid}/status`, "utf8");
		bytes = Number(/^VmRSS:\s+(\d+)\s+kB$/m.exec(status)?.[1]) * 1024;
	} else if (process.platform === "win32") {
		const { stdout } = await exec(
			"powershell.exe",
			["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid} -ErrorAction Stop).WorkingSet64`],
			{ windowsHide: true, timeout: 5000 },
		);
		bytes = Number(stdout.trim());
	} else {
		const { stdout } = await exec("/bin/ps", ["-o", "rss=", "-p", String(pid)], { timeout: 5000 });
		bytes = Number(stdout.trim()) * 1024;
	}
	if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new Error("invalid RSS sample");
	return bytes;
}

/** One outstanding sample per child. Cancellation also discards late results for a retired PID. */
export function watchReplMemory(pid: number, limitMiB: number, onViolation: (reason: string) => void): () => void {
	let stopped = false;
	let failures = 0;
	let timer: ReturnType<typeof setTimeout>;
	const schedule = () => {
		timer = setTimeout(sample, process.platform === "win32" ? 2000 : 500);
		timer.unref?.();
	};
	const sample = async () => {
		let reason: string | undefined;
		try {
			reason = memoryLimitReason(await readProcessRss(pid), limitMiB);
			failures = 0;
		} catch {
			if (++failures >= 3) reason = "REPL memory monitor could not read resident memory";
		}
		if (stopped) return;
		if (reason) onViolation(reason);
		else schedule();
	};
	schedule();
	return () => {
		stopped = true;
		clearTimeout(timer);
	};
}
