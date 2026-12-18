#!/usr/bin/env node
/**
 * Sync the zero-dependency subset of `@earendil-works/pi-codemode` (names, declarations,
 * ranking, discovery) into `pi/src/vendor/pi-codemode/` from an installed Pi release.
 *
 * Usage:
 *   node pi/scripts/sync-pi-codemode.mjs [--check] [--from /path/to/node_modules]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const VENDOR_DIR = resolve(SCRIPT_DIR, "../src/vendor/pi-codemode");

export const VENDORED_FILES = [
	"names.js",
	"names.d.ts",
	"declarations.js",
	"declarations.d.ts",
	"ranking.js",
	"ranking.d.ts",
	"discovery.js",
	"discovery.d.ts",
];

export function stripSourceMapComment(content) {
	return content.replace(/\n\/\/# sourceMappingURL=[^\n]+\n?$/, "\n");
}

export function resolvePiNodeModules(explicitDir) {
	const candidates = [];
	if (explicitDir?.trim()) candidates.push(resolve(explicitDir.trim()));
	if (process.env.PI_NODE_MODULES?.trim()) candidates.push(resolve(process.env.PI_NODE_MODULES.trim()));
	const agentDir = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
	const versionFile = join(agentDir, "install", "current-version");
	if (existsSync(versionFile)) {
		const version = readFileSync(versionFile, "utf8").trim();
		if (version) candidates.push(join(agentDir, "install", "releases", version, "node_modules"));
	}
	return candidates.find((dir) =>
		existsSync(join(dir, "@earendil-works/pi-codemode/dist/discovery.js")),
	);
}

function renderVendorReadme(version) {
	return [
		"# Vendored `@earendil-works/pi-codemode` subset",
		"",
		"Read-only copy of the zero-dependency discovery and declaration modules from",
		`[\`@earendil-works/pi-codemode\`](https://www.npmjs.com/package/@earendil-works/pi-codemode) (\`v${version}\`, MIT License, Earendil Works).`,
		"",
		"Pi's extension loader does not alias `@earendil-works/pi-codemode`, and adding it as an npm",
		"dependency would pull in `quickjs-wasi` (unused here) and break zero-dependency `pi -e .` loading.",
		"These four modules (`names`, `declarations`, `ranking`, `discovery`) have no external imports.",
		"",
		"**Do not edit these files by hand.** Re-sync after a Pi upgrade with:",
		"",
		"```bash",
		"node pi/scripts/sync-pi-codemode.mjs",
		"```",
		"",
		"`types.d.ts` is a minimal local stub exposing only `CodemodeJsonSchema` and `CodemodeTool`",
		"for the vendored `.d.ts` files without pulling in QuickJS/Wasm sandbox types.",
		"",
	].join("\n");
}

function main() {
	const args = process.argv.slice(2);
	const checkOnly = args.includes("--check");
	const fromIdx = args.indexOf("--from");
	const explicitDir = fromIdx >= 0 ? args[fromIdx + 1] : undefined;

	const piNodeModules = resolvePiNodeModules(explicitDir);
	if (!piNodeModules) {
		console.error("Could not find installed @earendil-works/pi-codemode. Pass --from <node_modules> or set PI_NODE_MODULES.");
		process.exit(1);
	}

	const pkgRoot = join(piNodeModules, "@earendil-works/pi-codemode");
	const distDir = join(pkgRoot, "dist");
	const pkg = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8"));
	const version = pkg.version ?? "unknown";

	mkdirSync(VENDOR_DIR, { recursive: true });
	const drifted = [];

	for (const file of VENDORED_FILES) {
		const upstream = stripSourceMapComment(readFileSync(join(distDir, file), "utf8"));
		const targetPath = join(VENDOR_DIR, file);
		const current = existsSync(targetPath) ? readFileSync(targetPath, "utf8") : undefined;
		if (current !== upstream) {
			drifted.push(file);
			if (!checkOnly) {
				writeFileSync(targetPath, upstream, "utf8");
			}
		}
	}

	const readme = renderVendorReadme(version);
	const readmePath = join(VENDOR_DIR, "README.md");
	if (!checkOnly && (!existsSync(readmePath) || readFileSync(readmePath, "utf8") !== readme)) {
		writeFileSync(readmePath, readme, "utf8");
	}

	if (checkOnly) {
		if (drifted.length > 0) {
			console.error(`Vendored pi-codemode drifted from v${version}: ${drifted.join(", ")}`);
			console.error("Run: node pi/scripts/sync-pi-codemode.mjs");
			process.exit(1);
		}
		console.log(`Vendored pi-codemode matches v${version} (${VENDORED_FILES.length} files).`);
		return;
	}

	console.log(
		drifted.length > 0
			? `Synced ${drifted.length} file(s) from @earendil-works/pi-codemode@${version}: ${drifted.join(", ")}`
			: `Vendored pi-codemode is already up to date with v${version}.`,
	);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main();
}
