import { lstat, readdir, realpath, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const DEFAULT_OUTPUT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_OUTPUT_MAX_BYTES = 100 * 1024 * 1024;
export const DEFAULT_CLEANUP_MIN_INTERVAL_MS = 10 * 60 * 1000;

export interface OutputCleanupOptions {
	preserveDirs?: Iterable<string>;
	ttlMs?: number;
	maxBytes?: number;
	now?: number;
}

export interface ScheduleOutputCleanupOptions extends OutputCleanupOptions {
	minIntervalMs?: number;
}

export interface OutputCleanupResult {
	scannedDirs: number;
	deletedDirs: number;
	deletedBytes: number;
	remainingBytes: number;
	errors: number;
}

interface ScannedOutputDir {
	name: string;
	path: string;
	mtimeMs: number;
	bytes: number;
	preserved: boolean;
	deleteFailed: boolean;
}

interface CleanupRootState {
	inFlight: Promise<OutputCleanupResult> | undefined;
	lastRunAt: number;
}

const cleanupStateByRoot = new Map<string, CleanupRootState>();

function isEnoent(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function resolveLimit(value: unknown, fallback: number): number {
	return typeof value === "number" && !Number.isNaN(value) && value >= 0 ? value : fallback;
}

function isSameOrInside(parentPath: string, targetPath: string): boolean {
	if (parentPath === targetPath) return true;
	const rel = relative(parentPath, targetPath);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function buildPreservedPaths(preserveDirs?: Iterable<string>): Promise<Set<string>> {
	const preserved = new Set<string>();
	if (!preserveDirs) return preserved;
	for (const raw of preserveDirs) {
		if (typeof raw !== "string" || !raw.trim()) continue;
		const resolved = resolve(raw);
		preserved.add(resolved);
		try {
			preserved.add(await realpath(resolved));
		} catch {
			// Active session directories are created lazily on first spill/image; canonicalize parent instead.
			try {
				preserved.add(join(await realpath(dirname(resolved)), basename(resolved)));
			} catch {
				/* Parent may not exist yet either. */
			}
		}
	}
	return preserved;
}

function isDirPreserved(dirPath: string, realDirPath: string, preservedPaths: ReadonlySet<string>): boolean {
	for (const protectedPath of preservedPaths) {
		if (isSameOrInside(dirPath, protectedPath) || isSameOrInside(realDirPath, protectedPath)) return true;
	}
	return false;
}

async function measureDirSize(dirPath: string): Promise<{ bytes: number; errors: number }> {
	let bytes = 0;
	let errors = 0;
	const stack = [dirPath];
	while (stack.length > 0) {
		const current = stack.pop()!;
		let entries;
		try {
			entries = await readdir(current, { withFileTypes: true });
		} catch (error) {
			if (!isEnoent(error)) errors += 1;
			continue;
		}
		for (const entry of entries) {
			if (entry.isSymbolicLink()) continue;
			const fullPath = join(current, entry.name);
			let stat;
			try {
				stat = await lstat(fullPath);
			} catch (error) {
				if (!isEnoent(error)) errors += 1;
				continue;
			}
			if (stat.isSymbolicLink()) continue;
			if (stat.isDirectory()) stack.push(fullPath);
			else if (stat.isFile()) bytes += stat.size;
		}
	}
	return { bytes, errors };
}

async function removeOutputDir(dirPath: string): Promise<boolean> {
	try {
		await rm(dirPath, { recursive: true, force: true });
		return true;
	} catch (error) {
		return isEnoent(error);
	}
}

/**
 * Clean up stale sibling session directories under a managed `outputs/` root.
 *
 * 1. Delete non-preserved directories whose mtime is older than `ttlMs` (default 7 days).
 * 2. If total bytes across all directories still exceed `maxBytes` (default 100 MiB),
 *    prune oldest-mtime non-preserved directories first (LRU) until within budget.
 *
 * Preserved directories (active sessions, including their spills and saved images) are
 * counted toward total size but are never deleted. Never follows symlinks and never throws.
 */
export async function cleanupOutputDirs(
	rootDir: string,
	options: OutputCleanupOptions = {},
): Promise<OutputCleanupResult> {
	const result: OutputCleanupResult = {
		scannedDirs: 0,
		deletedDirs: 0,
		deletedBytes: 0,
		remainingBytes: 0,
		errors: 0,
	};
	if (typeof rootDir !== "string" || !rootDir.trim()) return result;

	const resolvedRoot = resolve(rootDir);
	const ttlMs = resolveLimit(options.ttlMs, DEFAULT_OUTPUT_TTL_MS);
	const maxBytes = resolveLimit(options.maxBytes, DEFAULT_OUTPUT_MAX_BYTES);
	const now = typeof options.now === "number" && Number.isFinite(options.now) ? options.now : Date.now();

	let entries;
	try {
		entries = await readdir(resolvedRoot, { withFileTypes: true });
	} catch (error) {
		if (!isEnoent(error)) result.errors += 1;
		return result;
	}
	if (entries.length === 0) return result;

	const realRoot = await realpath(resolvedRoot).catch(() => resolvedRoot);
	const preservedPaths = await buildPreservedPaths(options.preserveDirs);
	const dirs: ScannedOutputDir[] = [];

	for (const entry of entries) {
		if (entry.isSymbolicLink() || entry.isFile()) continue;
		const dirPath = join(resolvedRoot, entry.name);
		let stat;
		try {
			stat = await lstat(dirPath);
		} catch (error) {
			if (!isEnoent(error)) result.errors += 1;
			continue;
		}
		if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
		result.scannedDirs += 1;
		const measured = await measureDirSize(dirPath);
		result.errors += measured.errors;
		dirs.push({
			name: entry.name,
			path: dirPath,
			mtimeMs: stat.mtimeMs,
			bytes: measured.bytes,
			preserved: isDirPreserved(dirPath, join(realRoot, entry.name), preservedPaths),
			deleteFailed: false,
		});
	}

	const remaining: ScannedOutputDir[] = [];
	const cutoffMs = Number.isFinite(ttlMs) ? now - ttlMs : -Infinity;

	// Phase 1: TTL expiry for stale non-preserved directories.
	for (const dir of dirs) {
		if (!dir.preserved && dir.mtimeMs < cutoffMs) {
			if (await removeOutputDir(dir.path)) {
				result.deletedDirs += 1;
				result.deletedBytes += dir.bytes;
				continue;
			}
			result.errors += 1;
			dir.deleteFailed = true;
		}
		remaining.push(dir);
	}

	// Phase 2: Total size cap (prune oldest mtime non-preserved directories first).
	let totalBytes = remaining.reduce((sum, dir) => sum + dir.bytes, 0);
	if (Number.isFinite(maxBytes) && totalBytes > maxBytes) {
		const candidates = remaining
			.filter((dir) => !dir.preserved && !dir.deleteFailed)
			.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));

		for (const candidate of candidates) {
			if (totalBytes <= maxBytes) break;
			if (await removeOutputDir(candidate.path)) {
				totalBytes = Math.max(0, totalBytes - candidate.bytes);
				result.deletedDirs += 1;
				result.deletedBytes += candidate.bytes;
			} else {
				result.errors += 1;
			}
		}
	}

	result.remainingBytes = totalBytes;
	return result;
}

/**
 * Best-effort, throttled, single-flight async cleanup trigger for a managed `outputs/` root.
 * Never throws and never overlaps concurrent cleanups for the same root.
 */
export function scheduleOutputCleanup(
	rootDir: string,
	options: ScheduleOutputCleanupOptions = {},
): Promise<OutputCleanupResult | undefined> {
	if (typeof rootDir !== "string" || !rootDir.trim()) return Promise.resolve(undefined);
	const resolvedRoot = resolve(rootDir);
	const now = typeof options.now === "number" && Number.isFinite(options.now) ? options.now : Date.now();
	const minIntervalMs = resolveLimit(options.minIntervalMs, DEFAULT_CLEANUP_MIN_INTERVAL_MS);

	let state = cleanupStateByRoot.get(resolvedRoot);
	if (!state) {
		state = { inFlight: undefined, lastRunAt: -Infinity };
		cleanupStateByRoot.set(resolvedRoot, state);
	}
	if (state.inFlight) return state.inFlight;
	if (minIntervalMs > 0 && now - state.lastRunAt < minIntervalMs) {
		return Promise.resolve(undefined);
	}

	state.lastRunAt = now;
	const run = cleanupOutputDirs(resolvedRoot, options)
		.catch(() => ({ scannedDirs: 0, deletedDirs: 0, deletedBytes: 0, remainingBytes: 0, errors: 1 }))
		.finally(() => {
			if (state.inFlight === run) state.inFlight = undefined;
		});
	state.inFlight = run;
	return run;
}

export function resetOutputCleanupThrottle(rootDir?: string): void {
	if (typeof rootDir === "string" && rootDir.trim()) cleanupStateByRoot.delete(resolve(rootDir));
	else cleanupStateByRoot.clear();
}
