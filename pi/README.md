# pi-repl-mode

**English** · [简体中文](https://github.com/FibonaAI/repl-mode/blob/main/pi/README-zh-CN.md)

The Pi extension for [REPL Mode](https://github.com/FibonaAI/repl-mode), replacing Pi's built-in stateless `codemode` with a **persistent, process-isolated Node.js REPL**. See the [blog post](https://github.com/FibonaAI/repl-mode/blob/main/docs/blog.md) for design and benchmarks.

## Features

- **Persistent Node.js REPL**: Isolated child process with standard Node.js APIs, top-level `await`, and state preserved across turns.
- **Call titles**: The default JSON protocol requires `code` and `description`. `timeout` is optional and measured in seconds. Pi shows the description by default. Expand the call to see the code.
- **Three modes** (`on` → `only` → `pure`):
  - `on`: Like Pi's `codemode: on` (`+codemode`); keep direct tools and add `codemode`.
  - `only`: Like Pi's `codemode: only`; hide direct tools and call them via `tools.*` inside `codemode`.
  - `pure` *(default)*: Like `only`, without Pi's built-in tools in the REPL; use Node.js APIs directly.
- **Images, MCP & extension tools**: `image()`, MCP, and extension tools are always available inside `codemode` (directly callable only in `on`).
- **Original images**: `image()` saves in-memory images in their original format. Only the preview sent to the model is converted or resized. File paths refer to the original file.
- **Pi models**: `models.getAvailableOfType(type)` lists available models. `models.classify()` and `models.generateImages()` use the session’s credentials and report usage to Pi. Chat models are listed but cannot be called through `models.*`. See [Pi’s model API](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/codemode.md#models).
- **Optional `$REPL_ENV`**: Disabled by default; lets the REPL install npm packages without modifying project dependencies.

## Install

Requires Pi `1.6.0+` and Node.js `22.19.0+`.

```bash
pi install npm:pi-repl-mode
```

To silence the startup warning, disable built-in `codemode` in `pi config` or add to `~/.pi/agent/settings.json`:

```json
{
  "extensions": ["-builtin:codemode"]
}
```

## Configuration

Works out of the box (`mode: "pure"`). Optional settings live under `replMode` in `~/.pi/agent/settings.json` or `.pi/settings.json` (independent of Pi's `codemode.*` settings):

```json
{
  "replMode": {
    "mode": "only"
  }
}
```

### Modes

| Tool / capability | Pi exposure | `on` | `only` | `pure` *(default)* |
|---|---|---|---|---|
| Pi built-in tools (`read`, `bash`, …) | `direct` | Direct + `codemode` | `codemode` only | Removed *(use Node.js)* |
| MCP tools | `direct` | Direct + `codemode` | `codemode` only | `codemode` only |
| MCP tools | `codemode` *(default)* / `deferred` | `codemode` only¹ | `codemode` only | `codemode` only |
| Extension tools | `direct` *(default)* | Direct + `codemode` | `codemode` only | `codemode` only |
| Extension tools | `codemode` / `deferred` | `codemode` only¹ | `codemode` only | `codemode` only |
| Extension tools | `model-only` | Direct only | Direct only | Direct only |
| `models.*` *(REPL global)* | - | `codemode` only | `codemode` only | `codemode` only |
| `image(input)` *(REPL global)* | - | `codemode` only | `codemode` only | `codemode` only |

Inside `codemode`, Pi built-in, MCP, and extension tools are called via `tools.<name>(args)`, while `image(input)` is a REPL global.  
¹ `deferred` tools have their namespaces listed in the `<codemode>` prompt section and are inspected on demand via `api()` / `searchTools()` / `describeTool()` / `describeNamespace()` inside `codemode` (and can also be loaded for direct calls in `on` if Pi's `tool_search` is active).

### Settings (`replMode`)

| Setting | Default | Description |
|---|---|---|
| `mode` | `"pure"` | Tool exposure: `on`, `only`, or `pure`. |
| `toolProtocol` | `"json"` | `json` or `freeform` for `codemode` calls. |
| `inlineBudget` | `0` | Estimated tokens for inlining non-direct `codemode` tool declarations in `<codemode>` (active `direct` tools hidden in `only`/`pure` are always inlined). |
| `defaultTimeout` | `300` | Seconds per cell. |
| `maxViewChars` | `50000` | Max inline output characters; longer output is truncated and saved to a file. |
| `maxLineChars` | `4000` | Max inline characters per single line before capping (`0` disables; raw output is saved on spill). |
| `maxMemoryMiB` | `512` | REPL memory limit in MiB. Exceeding it resets the REPL. |
| `memoryWarningRatio` | `0.8` | RSS warning threshold as a fraction of `maxMemoryMiB` in `(0, 1]`. Set `0` or `null` to disable. By default, the REPL warns once at 80% and again at 95%, then re-arms below 75%. Crossing both levels at once produces one notice. |
| `allowPackageInstall` | `false` | Allow package installs in `$REPL_ENV`. |
| `envDir` | `<agentDir>/pi-repl-mode/env` | Directory for REPL packages. |
| `outputDir` | `<agentDir>/pi-repl-mode/outputs/<sessionId>` | Directory for saved output and images. Old default session directories are pruned automatically (7-day TTL, 100 MiB cap). |

### CLI flags

```bash
pi --repl-mode only          # override mode ("on", "only", or "pure")
pi --repl-tool-protocol freeform  # raw JavaScript on a grammar-capable provider
pi --repl-package-install    # enable $REPL_ENV for this session
```

## Freeform

In `freeform` mode, start with `// @options:` and a JSON object, then write JavaScript on the next line. `description` is required, even for calls that previously sent only code or a timeout. `timeout` is optional and measured in seconds.

```js
// @options: {"description":"List files in the current directory","timeout":15}
console.log(require("node:fs").readdirSync("."))
```

## Development

```bash
npm test   # uses local Pi install, or set PI_NODE_MODULES
```

## License

MIT
