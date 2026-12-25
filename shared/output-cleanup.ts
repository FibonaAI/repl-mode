import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { lstat, readdir, readFile, realpath, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const DEFAULT_OUTPUT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_OUTPUT_MAX_BYTES = 100 * 1024 * 1024;
export const DEFAULT_CLEANUP_MIN_INTERVAL_MS = 10 * 60 * 1000;
export const ACTIVE_LEASES_DIR_NAME = ".active";

const LEASE_STATE_KEY = Symbol.for("repl-mode.output-lease-state");

interface ProcessLeaseState {
	leaseFiles: Set<string>;
	nextSeq: number;
	exitRegistered: boolean;
}

export interface OutputDirLeaseUpdateOptions {
	/** Create the managed root and `.active` directory even if neither exists yet. */
	createIfMissing?: boolean;
}

export interface OutputDirLease {
	readonly rootDir: string;
	readonly leasePath: string;
	update(dirs: Iterable<string>, options?: OutputDirLeaseUpdateOptions): void;
	release(): void;
}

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
	realPath: string;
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

function getProcessLeaseState(): ProcessLeaseState {
	const store = globalThis as Record<symbol, ProcessLeaseState | undefined>;
	let state = store[LEASE_STATE_KEY];
	if (!state) {
		state = { leaseFiles: new Set(), nextSeq: 1, exitRegistered: false };
		store[LEASE_STATE_KEY] = state;
	}
	return state;
}

function registerLeaseExitCleanup(state: ProcessLeaseState): void {
	if (state.exitRegistered) return;
	state.exitRegistered = true;
	process.once("exit", () => {
		for (const filePath of state.leaseFiles) {
			try {
				rmSync(filePath, { force: true });
			} catch {
				/* Best-effort process-exit cleanup. */
			}
		}
		state.leaseFiles.clear();
	});
}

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

function isStrictlyInside(parentPath: string, targetPath: string): boolean {
	if (parentPath === targetPath) return false;
	const rel = relative(parentPath, targetPath);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function isNonDirectoryOrSymlinkSync(targetPath: string): boolean {
	try {
		const stat = lstatSync(targetPath);
		return stat.isSymbolicLink() || !stat.isDirectory();
	} catch {
		return false;
	}
}

function canonicalizePathSync(targetPath: string): string {
	const resolved = resolve(targetPath);
	try {
		return realpathSync(resolved);
	} catch {
		try {
			return join(realpathSync(dirname(resolved)), basename(resolved));
		} catch {
			return resolved;
		}
	}
}

export function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	if (pid === process.pid) return true;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
		return code === "EPERM";
	}
}

/**
 * Create a cross-process active-session lease under `<rootDir>/.active/` so concurrent
 * processes cleaning the same managed `outputs/` root do not delete this process's
 * active session directories.
 */
export function createOutputDirLease(rootDir: string): OutputDirLease {
	const resolvedRoot = resolve(rootDir);
	const state = getProcessLeaseState();
	const seq = state.nextSeq++;
	const leasesDir = join(resolvedRoot, ACTIVE_LEASES_DIR_NAME);
	const leasePath = join(leasesDir, `${process.pid}-${seq}.json`);
	let lastSignature = "";

	const removeLeaseFile = (): void => {
		state.leaseFiles.delete(leasePath);
		lastSignature = "";
		try {
			rmSync(leasePath, { force: true });
		} catch {
			/* Ignore cleanup errors. */
		}
	};

	return {
		rootDir: resolvedRoot,
		leasePath,
		update(dirs: Iterable<string>, options: OutputDirLeaseUpdateOptions = {}): void {
			const canonicalRoot = canonicalizePathSync(resolvedRoot);
			const managedDirs = new Set<string>();
			let anyTargetExists = false;

			for (const raw of dirs) {
				if (typeof raw !== "string" || !raw.trim()) continue;
				const resolved = resolve(raw);
				const canonical = canonicalizePathSync(resolved);
				if (!isStrictlyInside(resolvedRoot, resolved) && !isStrictlyInside(canonicalRoot, canonical)) {
					continue;
				}
				managedDirs.add(canonical);
				if (!anyTargetExists && existsSync(resolved)) anyTargetExists = true;
			}

			if (managedDirs.size === 0) {
				removeLeaseFile();
				return;
			}

			if (isNonDirectoryOrSymlinkSync(resolvedRoot) || isNonDirectoryOrSymlinkSync(leasesDir)) {
				return;
			}

			if (!options.createIfMissing && !anyTargetExists && !existsSync(resolvedRoot)) {
				return;
			}

			const sortedDirs = [...managedDirs].sort();
			const signature = JSON.stringify(sortedDirs);
			if (signature === lastSignature && existsSync(leasePath)) return;

			const tmpPath = `${leasePath}.tmp`;
			try {
				mkdirSync(leasesDir, { recursive: true });
				writeFileSync(tmpPath, `${JSON.stringify({ pid: process.pid, dirs: sortedDirs })}\n`, "utf8");
				renameSync(tmpPath, leasePath);
				state.leaseFiles.add(leasePath);
				registerLeaseExitCleanup(state);
				lastSignature = signature;
			} catch {
				try {
					rmSync(tmpPath, { force: true });
				} catch {
					/* Ignore temp cleanup errors. */
				}
			}
		},
		release(): void {
			removeLeaseFile();
		},
	};
}

async function addPreservedPath(preserved: Set<string>, raw: string): Promise<void> {
	if (typeof raw !== "string" || !raw.trim()) return;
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

async function buildPreservedPaths(preserveDirs?: Iterable<string>): Promise<Set<string>> {
	const preserved = new Set<string>();
	if (!preserveDirs) return preserved;
	for (const raw of preserveDirs) {
		await addPreservedPath(preserved, raw);
	}
	return preserved;
}

async function readLiveLeasePaths(resolvedRoot: string): Promise<Set<string>> {
	const preserved = new Set<string>();
	const leasesDir = join(resolvedRoot, ACTIVE_LEASES_DIR_NAME);
	let leasesStat;
	try {
		leasesStat = await lstat(leasesDir);
	} catch {
		return preserved;
	}
	if (leasesStat.isSymbolicLink() || !leasesStat.isDirectory()) return preserved;

	let entries;
	try {
		entries = await readdir(leasesDir, { withFileTypes: true });
	} catch {
		return preserved;
	}

	for (const entry of entries) {
		if (!entry.name.endsWith(".json") || entry.isSymbolicLink() || entry.isDirectory()) continue;
		const leaseFile = join(leasesDir, entry.name);
		let stat;
		try {
			stat = await lstat(leaseFile);
		} catch {
			continue;
		}
		if (!stat.isFile() || stat.isSymbolicLink()) continue;

		let parsed: unknown;
		try {
			parsed = JSON.parse(await readFile(leaseFile, "utf8"));
		} catch {
			continue;
		}
		if (!parsed || typeof parsed !== "object") continue;
		const record = parsed as { pid?: unknown; dirs?: unknown };
		if (typeof record.pid !== "number" || !Number.isInteger(record.pid) || record.pid <= 0) continue;

		if (!isPidAlive(record.pid)) {
			// Best-effort cleanup of orphaned lease files from crashed/killed processes.
			await rm(leaseFile, { force: true }).catch(() => {});
			continue;
		}
		if (!Array.isArray(record.dirs)) continue;
		for (const dir of record.dirs) {
			if (typeof dir === "string" && dir.trim()) {
				await addPreservedPath(preserved, dir);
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
 * Preserved directories (this process's `preserveDirs` plus active leases from other live
 * processes under `<rootDir>/.active/`) are counted toward total size but are never deleted.
 * Never follows symlinks and never throws.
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

	let rootStat;
	try {
		rootStat = await lstat(resolvedRoot);
	} catch (error) {
		if (!isEnoent(error)) result.errors += 1;
		return result;
	}
	if (rootStat.isSymbolicLink()) return result;
	if (!rootStat.isDirectory()) {
		result.errors += 1;
		return result;
	}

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
	for (const leasedPath of await readLiveLeasePaths(resolvedRoot)) {
		preservedPaths.add(leasedPath);
	}
	const dirs: ScannedOutputDir[] = [];

	for (const entry of entries) {
		if (entry.name === ACTIVE_LEASES_DIR_NAME) continue;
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
		const realDirPath = join(realRoot, entry.name);
		dirs.push({
			name: entry.name,
			path: dirPath,
			realPath: realDirPath,
			mtimeMs: stat.mtimeMs,
			bytes: measured.bytes,
			preserved: isDirPreserved(dirPath, realDirPath, preservedPaths),
			deleteFailed: false,
		});
	}

	// Re-check root/target symlinks and cross-process leases right before deleting a candidate.
	const tryRemoveCandidate = async (dir: ScannedOutputDir): Promise<"deleted" | "preserved" | "error"> => {
		const currentRootStat = await lstat(resolvedRoot).catch(() => undefined);
		if (!currentRootStat || currentRootStat.isSymbolicLink() || !currentRootStat.isDirectory()) {
			return "preserved";
		}
		const currentDirStat = await lstat(dir.path).catch(() => undefined);
		if (currentDirStat && (currentDirStat.isSymbolicLink() || !currentDirStat.isDirectory())) {
			return "preserved";
		}
		const latestLeases = await readLiveLeasePaths(resolvedRoot);
		if (isDirPreserved(dir.path, dir.realPath, latestLeases)) {
			dir.preserved = true;
			return "preserved";
		}
		return (await removeOutputDir(dir.path)) ? "deleted" : "error";
	};

	const remaining: ScannedOutputDir[] = [];
	const cutoffMs = Number.isFinite(ttlMs) ? now - ttlMs : -Infinity;

	// Phase 1: TTL expiry for stale non-preserved directories.
	for (const dir of dirs) {
		if (!dir.preserved && dir.mtimeMs < cutoffMs) {
			const outcome = await tryRemoveCandidate(dir);
			if (outcome === "deleted") {
				result.deletedDirs += 1;
				result.deletedBytes += dir.bytes;
				continue;
			}
			if (outcome === "error") {
				result.errors += 1;
				dir.deleteFailed = true;
			}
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
			const outcome = await tryRemoveCandidate(candidate);
			if (outcome === "deleted") {
				totalBytes = Math.max(0, totalBytes - candidate.bytes);
				result.deletedDirs += 1;
				result.deletedBytes += candidate.bytes;
			} else if (outcome === "error") {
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
