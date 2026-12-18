/**
 * Minimal type stub for vendored `@earendil-works/pi-codemode` declaration/discovery modules.
 * Keeps QuickJS/Wasm sandbox types out of `pi-repl-mode`.
 */
export type CodemodeJsonSchema =
	| {
			[key: string]: unknown;
	  }
	| boolean;

export interface CodemodeTool {
	name: string;
	description?: string;
	inputSchema?: CodemodeJsonSchema;
	outputSchema?: CodemodeJsonSchema;
}
