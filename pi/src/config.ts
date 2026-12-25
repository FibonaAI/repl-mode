import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	getAgentDir,
	type ExtensionAPI,
	type ExtensionContext,
	type PendingNamespace,
} from "@earendil-works/pi-coding-agent";
import { DEFAULT_CODEMODE_INLINE_BUDGET } from "./loadout.ts";
import {
	DEFAULT_CELL_TIMEOUT_SECONDS,
	DEFAULT_MAX_LINE_CHARS,
	DEFAULT_MAX_VIEW_CHARS,
	resolveMaxLineChars,
	resolveMaxViewChars,
} from "./node-repl.ts";
import type { ReplMode } from "./prompt.ts";
import {
	DEFAULT_MAX_MEMORY_MIB,
	resolveMaxMemoryMiB,
	resolveMemoryWarningRatio,
} from "./shared/repl-memory.ts";

export const REPL_DATA_DIR_NAME = "pi-repl-mode";
export const REPL_TOOL_PROTOCOL_FLAG = "repl-tool-protocol";
export const REPL_MODE_FLAG = "repl-mode";
export const ALLOW_PACKAGE_INSTALL_FLAG = "repl-package-install";
export const DEFAULT_REPL_MODE: ReplMode = "pure";

export function getDefaultReplEnvDir(): string {
	return join(getAgentDir(), REPL_DATA_DIR_NAME, "env");
}

export function getDefaultReplOutputsRoot(): string {
	return join(getAgentDir(), REPL_DATA_DIR_NAME, "outputs");
}

export function getDefaultReplOutputDir(sessionId: string): string {
	return join(getDefaultReplOutputsRoot(), sessionId || "session");
}

export interface ReplModeExtensionOptions {
	/** Optional override for REPL mode (`"on"` | `"only"` | `"pure"`). Omit to follow `--repl-mode` / `replMode.mode` (default `"pure"`). */
	mode?: ReplMode;
	/** Wire protocol for codemode (default JSON; freeform requires a grammar-capable provider). */
	toolProtocol?: "json" | "freeform";
	/** Optional override for `<codemode>` non-direct tool declaration inline token budget (default 0, matching Pi 1.10). */
	inlineBudget?: number;
	/** Default cell timeout in seconds (default 300). */
	defaultTimeout?: number;
	/** Resident memory budget for the Node.js REPL child process (MiB). */
	maxMemoryMiB?: number;
	/** Soft memory warning threshold as a fraction of `maxMemoryMiB` in `(0, 1]`, or `0`/`null` to disable (default `0.8`). */
	memoryWarningRatio?: number | null;
	/** Maximum characters of cell output returned inline before truncating and saving full output to a file (default 50000). */
	maxViewChars?: number;
	/** Maximum characters per individual line in the inline view before capping (default 4000; 0 disables). */
	maxLineChars?: number;
	/**
	 * Enable persistent `$REPL_ENV` initialization, `$REPL_ENV`-first module resolution,
	 * and package-install guidance in the prompt (default `false`).
	 * Can also be enabled via `--repl-package-install` or `settings.json` (`replMode.allowPackageInstall`).
	 */
	allowPackageInstall?: boolean;
	/** Optional persistent directory for `$REPL_ENV` npm installs when `allowPackageInstall` is enabled (defaults to `<agentDir>/pi-repl-mode/env`). */
	envDir?: string;
	/** Optional directory for truncated output and saved image spills. */
	outputDir?: string;
}

export interface ReplModeSettings {
	mode?: unknown;
	toolProtocol?: unknown;
	inlineBudget?: unknown;
	defaultTimeout?: unknown;
	maxMemoryMiB?: unknown;
	memoryWarningRatio?: unknown;
	maxViewChars?: unknown;
	maxLineChars?: unknown;
	allowPackageInstall?: unknown;
	envDir?: unknown;
	outputDir?: unknown;
}

export function parseReplMode(value: unknown): ReplMode | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.trim().toLowerCase();
	if (normalized === "only" || normalized === "on" || normalized === "pure") return normalized;
	return undefined;
}

export function resolveSessionId(ctx: ExtensionContext): string {
	return ctx.sessionManager.getSessionId?.() || "session";
}

type PendingNamespacesApi = ExtensionAPI & {
	getPendingNamespaces?: () => PendingNamespace[];
};

/**
 * Register CLI flags and resolve independent `replMode` settings / flags / options
 * precedence (`options > flags > settings.replMode.* > defaults`) plus opt-in `$REPL_ENV`.
 */
export function createReplConfig(pi: ExtensionAPI, options: ReplModeExtensionOptions = {}) {
	let appliedReplEnv: string | undefined;

	pi.registerFlag(REPL_MODE_FLAG, {
		description: 'REPL mode: "on", "only", or "pure" (default)',
		type: "string",
	});

	pi.registerFlag(REPL_TOOL_PROTOCOL_FLAG, {
		description: 'Codemode tool protocol: "json" (default) or "freeform"',
		type: "string",
	});

	pi.registerFlag(ALLOW_PACKAGE_INSTALL_FLAG, {
		description: "Enable persistent $REPL_ENV package installs for the Node.js REPL",
		type: "boolean",
		default: false,
	});

	function getReplModeSettings(): ReplModeSettings | undefined {
		try {
			const settings = pi.getSettings() as { replMode?: ReplModeSettings };
			return settings?.replMode;
		} catch {
			return undefined;
		}
	}

	function getStringFlag(name: string): string | undefined {
		try {
			const raw = pi.getFlag(name);
			if (typeof raw === "string" && raw.trim().length > 0) return raw.trim();
		} catch {
			/* Flag store unavailable before runner initialization. */
		}
		return undefined;
	}

	function isPackageInstallAllowed(): boolean {
		if (options.allowPackageInstall !== undefined) return options.allowPackageInstall;
		try {
			if (pi.getFlag(ALLOW_PACKAGE_INSTALL_FLAG) === true) return true;
		} catch {
			/* Flag store unavailable before runner initialization. */
		}
		return getReplModeSettings()?.allowPackageInstall === true;
	}

	function ensureReplEnv(): string {
		const settingsEnvDir = getReplModeSettings()?.envDir;
		const configuredSettingsEnv = typeof settingsEnvDir === "string" ? settingsEnvDir.trim() : "";
		const envDir = resolve(
			options.envDir?.trim() || configuredSettingsEnv || process.env.REPL_ENV?.trim() || getDefaultReplEnvDir(),
		);
		mkdirSync(envDir, { recursive: true });
		const envPkg = join(envDir, "package.json");
		if (!existsSync(envPkg)) writeFileSync(envPkg, '{"private":true}\n');
		if (!process.env.REPL_ENV) {
			process.env.REPL_ENV = envDir;
			appliedReplEnv = envDir;
		}
		return envDir;
	}

	function clearAppliedReplEnv(): void {
		if (appliedReplEnv !== undefined && process.env.REPL_ENV === appliedReplEnv) {
			delete process.env.REPL_ENV;
		}
		appliedReplEnv = undefined;
	}

	function resolveActiveEnvDir(): string | undefined {
		if (!isPackageInstallAllowed()) {
			clearAppliedReplEnv();
			return undefined;
		}
		return ensureReplEnv();
	}

	function getConfiguredOutputDir(): string | undefined {
		const settingsOutputDir = getReplModeSettings()?.outputDir;
		const configuredSettingsOutputDir = typeof settingsOutputDir === "string" ? settingsOutputDir.trim() : "";
		const configured = options.outputDir?.trim() || configuredSettingsOutputDir;
		return configured ? resolve(configured) : undefined;
	}

	function resolveOutputDir(ctx: ExtensionContext): string {
		return getConfiguredOutputDir() ?? resolve(getDefaultReplOutputDir(resolveSessionId(ctx)));
	}

	function resolveManagedOutputsRoot(): string | undefined {
		return getConfiguredOutputDir() ? undefined : resolve(getDefaultReplOutputsRoot());
	}

	function useFreeform(): boolean {
		const protocol =
			options.toolProtocol ??
			getStringFlag(REPL_TOOL_PROTOCOL_FLAG) ??
			getReplModeSettings()?.toolProtocol ??
			"json";
		if (protocol !== "json" && protocol !== "freeform") {
			throw new Error('Invalid repl tool protocol: expected "json" or "freeform".');
		}
		return protocol === "freeform";
	}

	function getEffectiveMode(): ReplMode {
		if (options.mode !== undefined) return options.mode;
		const flagMode = parseReplMode(getStringFlag(REPL_MODE_FLAG));
		if (flagMode) return flagMode;
		const settingMode = parseReplMode(getReplModeSettings()?.mode);
		if (settingMode) return settingMode;
		return DEFAULT_REPL_MODE;
	}

	function getEffectiveInlineBudget(): number {
		if (options.inlineBudget !== undefined) return options.inlineBudget;
		const replBudget = getReplModeSettings()?.inlineBudget;
		if (typeof replBudget === "number" && Number.isFinite(replBudget) && replBudget >= 0) return replBudget;
		return DEFAULT_CODEMODE_INLINE_BUDGET;
	}

	function getEffectiveMaxMemoryMiB(): number {
		return resolveMaxMemoryMiB(options.maxMemoryMiB ?? getReplModeSettings()?.maxMemoryMiB, "replMode.maxMemoryMiB");
	}

	function getSafeMaxMemoryMiB(): number {
		try {
			return getEffectiveMaxMemoryMiB();
		} catch {
			return DEFAULT_MAX_MEMORY_MIB;
		}
	}

	function getEffectiveMemoryWarningRatio(): number | null {
		const raw =
			options.memoryWarningRatio !== undefined
				? options.memoryWarningRatio
				: getReplModeSettings()?.memoryWarningRatio;
		return resolveMemoryWarningRatio(raw, "replMode.memoryWarningRatio");
	}

	function getEffectiveMaxViewChars(): number {
		return resolveMaxViewChars(options.maxViewChars ?? getReplModeSettings()?.maxViewChars);
	}

	function getSafeMaxViewChars(): number {
		try {
			return getEffectiveMaxViewChars();
		} catch {
			return DEFAULT_MAX_VIEW_CHARS;
		}
	}

	function getEffectiveMaxLineChars(): number {
		return resolveMaxLineChars(options.maxLineChars ?? getReplModeSettings()?.maxLineChars);
	}

	function getSafeMaxLineChars(): number {
		try {
			return getEffectiveMaxLineChars();
		} catch {
			return DEFAULT_MAX_LINE_CHARS;
		}
	}

	function getEffectiveDefaultTimeout(): number {
		if (typeof options.defaultTimeout === "number" && Number.isFinite(options.defaultTimeout) && options.defaultTimeout > 0) {
			return options.defaultTimeout;
		}
		const settingTimeout = getReplModeSettings()?.defaultTimeout;
		if (typeof settingTimeout === "number" && Number.isFinite(settingTimeout) && settingTimeout > 0) {
			return settingTimeout;
		}
		return DEFAULT_CELL_TIMEOUT_SECONDS;
	}

	function warnInvalidModeFlag(ctx: ExtensionContext): void {
		const rawFlagMode = getStringFlag(REPL_MODE_FLAG);
		if (rawFlagMode && !parseReplMode(rawFlagMode)) {
			ctx.ui?.notify?.(
				`[pi-repl-mode] Ignoring invalid --${REPL_MODE_FLAG}="${rawFlagMode}" (expected "on", "only", or "pure"); using "${getEffectiveMode()}".`,
				"warning",
			);
		}
	}

	function hasPendingNamespacesApi(): boolean {
		return typeof (pi as PendingNamespacesApi).getPendingNamespaces === "function";
	}

	function getPendingNamespaces(): PendingNamespace[] {
		const getter = (pi as PendingNamespacesApi).getPendingNamespaces;
		if (typeof getter !== "function") return [];
		try {
			return getter.call(pi) ?? [];
		} catch {
			return [];
		}
	}

	return {
		isPackageInstallAllowed,
		resolveActiveEnvDir,
		clearAppliedReplEnv,
		resolveOutputDir,
		resolveManagedOutputsRoot,
		useFreeform,
		getEffectiveMode,
		getEffectiveInlineBudget,
		getEffectiveMaxMemoryMiB,
		getSafeMaxMemoryMiB,
		getEffectiveMemoryWarningRatio,
		getEffectiveMaxViewChars,
		getSafeMaxViewChars,
		getEffectiveMaxLineChars,
		getSafeMaxLineChars,
		getEffectiveDefaultTimeout,
		warnInvalidModeFlag,
		hasPendingNamespacesApi,
		getPendingNamespaces,
	};
}
