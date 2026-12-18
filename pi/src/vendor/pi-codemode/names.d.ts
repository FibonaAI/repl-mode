/**
 * The identifier a script uses for a tool: characters that are not valid in a JavaScript
 * identifier become `_`. `mcp__docs__search` stays as is, `my-tool` becomes `my_tool`.
 */
export declare function toCodemodeIdentifier(name: string): string;
/**
 * A name as code mode compares the names scripts write: lowercase, without punctuation. `Delete-File`, `delete_file`
 * and `deleteFile` compare equal. The sandbox's prelude compares members the same way.
 */
export declare function comparableName(name: string): string;
/** The tool `name` names among `tools`: the one of that exact name, else the only one equal to it as a {@link comparableName}. */
export declare function findToolNamed<T extends {
    readonly name: string;
}>(tools: readonly T[], name: string): T | undefined;
/**
 * The pending namespace a call's name is under: the longest of `namespaces` that `name` starts with, followed by `__`.
 * The sandbox calls a pending namespace's tool by that namespace's name and the rest as the script wrote it.
 */
export declare function pendingNamespaceOf(name: string, namespaces: readonly string[]): string | undefined;
