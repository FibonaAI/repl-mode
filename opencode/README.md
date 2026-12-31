# opencode-repl-mode

**English** · [简体中文](https://github.com/FibonaAI/repl-mode/blob/main/opencode/README-zh-CN.md)

The OpenCode v2 plugin for [REPL Mode](https://github.com/FibonaAI/repl-mode), replacing built-in stateless Code Mode (`execute`) with a **persistent, process-isolated Bun REPL** (`codemode`). Shares the same prompt and modes as [`pi-repl-mode`](https://github.com/FibonaAI/repl-mode/tree/main/pi). See the [blog post](https://github.com/FibonaAI/repl-mode/blob/main/docs/blog.md) for design and benchmarks.

## Features

- **Persistent Bun REPL**: Runs in a child process on OpenCode's embedded Bun, with Bun and Node.js APIs, top-level `await`, and state preserved across turns.
- **Call titles**: The default JSON protocol requires `code` and `description`. `timeout` is optional and measured in seconds. The plugin sends the description to OpenCode as the progress and result title.
- **Three modes** (`on` → `only` → `pure`):
  - `on`: Keep direct tools and add `codemode`.
  - `only`: Hide direct tools and call them via `tools.*` inside `codemode`.
  - `pure` *(default)*: Like `only`, without OpenCode's built-in file/shell tools (`read`, `edit`, `patch`, `write`, `shell`, `grep`, `glob`); use Bun and Node.js APIs directly.
- **Images, MCP & plugin tools**: `image()`, MCP, web, skill, subagent, and other plugin tools are available inside `codemode` via `tools.<name>(args)` or dot-namespace `tools.<namespace>.<name>(args)`, with unlisted namespaces surfaced automatically and OpenCode permission rules enforced.
- **Optional `$REPL_ENV`**: Disabled by default; lets the REPL install packages without modifying project dependencies.

## Install

Requires OpenCode `2.4+`.

```bash
opencode plugin add opencode-repl-mode
```

This adds the plugin to `~/.config/opencode/opencode.json`. To set options, replace that entry with the object form:

```json
{
  "plugins": [
    { "package": "opencode-repl-mode", "options": { "mode": "only" } }
  ]
}
```

If other plugins register tools, list this plugin last so it can bridge their tools into `tools.*`.

## Options

| Option | Default | Description |
|---|---|---|
| `mode` | `"pure"` | Tool exposure: `on`, `only`, or `pure`. |
| `toolProtocol` | `"json"` | `json` or `freeform` for `codemode` calls. |
| `inlineBudget` | `0` | Estimated tokens for inlining additional unpinned codemode tools in `# Code Mode` (hidden direct tools and pinned tools are always inlined; other tools are discovered via `search(...)`). |
| `defaultTimeout` | `300` | Seconds per cell. |
| `maxViewChars` | `50000` | Max inline output characters; longer output is truncated and saved to a file. |
| `maxLineChars` | `4000` | Max inline characters per single line before capping (`0` disables; raw output is saved on spill). |
| `maxMemoryMiB` | `512` | REPL memory limit in MiB. Exceeding it resets the REPL. |
| `memoryWarningRatio` | `0.8` | RSS warning threshold as a fraction of `maxMemoryMiB` in `(0, 1]`. Set `0` or `null` to disable. By default, the REPL warns once at 80% and again at 95%, then re-arms below 75%. Crossing both levels at once produces one notice. |
| `allowPackageInstall` | `false` | Allow package installs in `$REPL_ENV`. |
| `envDir` | `~/.local/share/opencode/opencode-repl-mode/env` | Directory for REPL packages. |
| `outputDir` | `~/.local/share/opencode/opencode-repl-mode/outputs/<sessionId>` | Directory for saved output and images. Old default session directories are pruned automatically (7-day TTL, 100 MiB cap). |
| `excludeTools` | `[]` | Tool IDs to remove entirely. |
| `keepTopLevelTools` | `[]` | Tool IDs to keep as direct tools in `only` and `pure`. |

## Freeform

Set `"toolProtocol": "freeform"` in the plugin’s `options`. OpenCode falls back to JSON if the model does not advertise support for text Freeform calls.

OpenCode parses the `// @options:` JSON header on the first line and passes the remaining JavaScript as `code`. `description` is required, even for calls that previously sent only code or a timeout. `timeout` is optional and measured in seconds.

```js
// @options: {"description":"List files in the current directory","timeout":15}
console.log(require("node:fs").readdirSync("."))
```

## Development

```bash
npm test   # set OPENCODE_BIN to an OpenCode v2 binary to run the end-to-end tests
```

## License

MIT
