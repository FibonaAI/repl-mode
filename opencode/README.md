# opencode-repl-mode

An OpenCode v2 plugin that replaces built-in stateless Code Mode (`execute`) with a **persistent, process-isolated Bun REPL** (`codemode`). It is the OpenCode counterpart of [`pi-repl-mode`](../pi/README.md) and uses the same prompt and modes.

## Features

- **Persistent Bun REPL**: Runs in a child process on OpenCode's embedded Bun, with Bun and Node.js APIs, top-level `await`, and state preserved across turns.
- **Three modes** (`on` → `only` → `pure`):
  - `on` — keep direct tools and add `codemode`.
  - `only` — hide direct tools and call them via `tools.*` inside `codemode`.
  - `pure` *(default)* — like `only`, without OpenCode's built-in file/shell tools (`read`, `edit`, `patch`, `write`, `shell`, `grep`, `glob`); use Bun and Node.js APIs directly.
- **Images, MCP & plugin tools**: `image()`, MCP, web, skill, subagent, and other plugin tools are available inside `codemode`.
- **Optional `$REPL_ENV`**: Disabled by default; lets the REPL install packages without modifying project dependencies.

## Install

Requires OpenCode `2.4.x`.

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
| `inlineBudget` | `3000` | Tokens for inline tool descriptions. |
| `defaultTimeout` | `300` | Seconds per cell. |
| `maxMemoryMiB` | `512` | REPL memory limit in MiB. Exceeding it resets the REPL. |
| `allowPackageInstall` | `false` | Allow package installs in `$REPL_ENV`. |
| `envDir` | `~/.local/share/opencode/opencode-repl-mode/env` | Directory for REPL packages. |
| `outputDir` | `~/.local/share/opencode/opencode-repl-mode/outputs/<sessionId>` | Directory for saved output and images. |
| `excludeTools` | `[]` | Tool IDs to remove entirely. |
| `keepTopLevelTools` | `[]` | Tool IDs to keep as direct tools in `only` and `pure`. |

## Development

```bash
npm test   # set OPENCODE_BIN to an OpenCode v2 binary to run the end-to-end tests
```

## License

MIT
