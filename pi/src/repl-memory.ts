import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
export const DEFAULT_MAX_MEMORY_MIB = 512;
const MIB = 1024 * 1024;

export function resolveMaxMemoryMiB(value: unknown): number {
	if (value === undefined) return DEFAULT_MAX_MEMORY_MIB;
	if (typeof value !== "number" || !Number.isSafeInteger(value * MIB) || !Number.isInteger(value) || value <= 0) {
		throw new TypeError("replMode.maxMemoryMiB must be a positive integer in MiB");
	}
	return value;
}

export function memoryLimitReason(rssBytes: number, limitMiB: number): string | undefined {
	return rssBytes > limitMiB * MIB
		? `REPL memory limit exceeded (${Math.ceil(rssBytes / MIB)} MiB RSS, limit ${limitMiB} MiB)`
		: undefined;
}

/** Read resident bytes from outside the REPL, even while its JS thread is blocked. */
async function readProcessRss(pid: number): Promise<number> {
	let bytes: number;
	if (process.platform === "linux") {
		const status = await readFile(`/proc/${pid}/status`, "utf8");
		bytes = Number(/^VmRSS:\s+(\d+)\s+kB$/m.exec(status)?.[1]) * 1024;
	} else if (process.platform === "win32") {
		const { stdout } = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid} -ErrorAction Stop).WorkingSet64`], { windowsHide: true, timeout: 5000 });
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
	let timer: NodeJS.Timeout;
	const schedule = () => {
		timer = setTimeout(sample, process.platform === "win32" ? 2000 : 500);
		timer.unref();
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
	return () => { stopped = true; clearTimeout(timer); };
}
