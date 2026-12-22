# Vendored `@earendil-works/pi-codemode` subset

Read-only copy of the zero-dependency discovery and declaration modules from
[`@earendil-works/pi-codemode`](https://www.npmjs.com/package/@earendil-works/pi-codemode) (`v1.11.0`, MIT License, Earendil Works).

Pi's extension loader does not alias `@earendil-works/pi-codemode`, and adding it as an npm
dependency would pull in `quickjs-wasi` (unused here) and break zero-dependency `pi -e .` loading.
These four modules (`names`, `declarations`, `ranking`, `discovery`) have no external imports.

**Do not edit these files by hand.** Re-sync after a Pi upgrade with:

```bash
node pi/scripts/sync-pi-codemode.mjs
```

`types.d.ts` is a minimal local stub exposing only `CodemodeJsonSchema` and `CodemodeTool`
for the vendored `.d.ts` files without pulling in QuickJS/Wasm sandbox types.
