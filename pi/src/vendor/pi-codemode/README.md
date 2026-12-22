# Vendored `@earendil-works/pi-codemode` & Pi helpers

Read-only copies synced from the installed Pi release (`v1.11.0`, MIT License, Earendil Inc.):

- `names`, `declarations`, `ranking`, `discovery` — zero-dependency subset of
  [`@earendil-works/pi-codemode`](https://www.npmjs.com/package/@earendil-works/pi-codemode).
  Pi's extension loader does not alias `@earendil-works/pi-codemode`, and adding it as an npm
  dependency would pull in `quickjs-wasi` (unused here) and break zero-dependency `pi -e .` loading.
- `model-globals.ts` — Pi's `models.*` globals, `combineUsage`, and nested-call `formatCall`/`formatCost`
  synced from `@earendil-works/pi-coding-agent` published source maps. No QuickJS runtime is copied.
- `image-process.ts` — Pi's `processImage` pipeline synced from `@earendil-works/pi-coding-agent`
  and wired to Pi's public `convertToPng`, `resizeImage`, and `formatDimensionNote` exports.

**Do not edit these files by hand.** Re-sync after a Pi upgrade with:

```bash
node pi/scripts/sync-pi-codemode.mjs
```

`types.d.ts` is a minimal local stub exposing only `CodemodeJsonSchema` and `CodemodeTool`
for the vendored `.d.ts` files without pulling in QuickJS/Wasm sandbox types.
