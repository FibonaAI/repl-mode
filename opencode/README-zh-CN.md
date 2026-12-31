# opencode-repl-mode

[English](https://github.com/FibonaAI/repl-mode/blob/main/opencode/README.md) · **简体中文**

[REPL Mode](https://github.com/FibonaAI/repl-mode) 的 OpenCode v2 插件，把内置的无状态 Code Mode（`execute`）换成**持久、进程隔离的 Bun REPL**（`codemode`），与 [`pi-repl-mode`](https://github.com/FibonaAI/repl-mode/blob/main/pi/README-zh-CN.md) 共用相同的 prompt 和模式。设计理念与评测见[博客文章](https://github.com/FibonaAI/repl-mode/blob/main/docs/blog.zh-CN.md)。

## 功能

- **持久 Bun REPL**：在 OpenCode 内置的 Bun 上以子进程运行，支持 Bun 和 Node.js API 及顶层 `await`，状态在多轮之间保留。
- **调用说明**：默认的 JSON 调用必填 `code` 和 `description`，可选 `timeout`（秒）。插件把描述作为运行进度和结果的标题传给 OpenCode。
- **三种模式**（`on` → `only` → `pure`）：
  - `on`：保留直接工具，并加上 `codemode`。
  - `only`：隐藏直接工具，在 `codemode` 里通过 `tools.*` 调用。
  - `pure`（默认）：类似 `only`，但去掉 OpenCode 内置的文件和 shell 工具（`read`、`edit`、`patch`、`write`、`shell`、`grep`、`glob`），直接用 Bun 和 Node.js API。
- **图片、MCP 和插件工具**：`image()`、MCP、web、skill、subagent 及其他插件工具都能在 `codemode` 里使用，支持 `tools.<name>(args)` 与点号命名空间 `tools.<namespace>.<name>(args)`，超预算命名空间会自动列出并遵守 OpenCode 权限规则。
- **可选的 `$REPL_ENV`**：默认关闭；开启后 REPL 可以安装包，而不改动项目依赖。

## 安装

需要 OpenCode `2.4+`。

```bash
opencode plugin add opencode-repl-mode
```

这条命令会把插件写进 `~/.config/opencode/opencode.json`。要设置选项，把这一项改成对象形式：

```json
{
  "plugins": [
    { "package": "opencode-repl-mode", "options": { "mode": "only" } }
  ]
}
```

如果还有其他插件注册了工具，请把本插件放在最后，这样它才能把那些工具接入 `tools.*`。

## 选项

| 选项 | 默认值 | 说明 |
|---|---|---|
| `mode` | `"pure"` | 工具暴露方式：`on`、`only` 或 `pure`。 |
| `toolProtocol` | `"json"` | `codemode` 调用格式：`json` 或 `freeform`。 |
| `inlineBudget` | `0` | `# Code Mode` 中额外内联未固定 codemode 工具的估算 token 预算（隐藏直出工具与固定工具始终完整内联，其余工具通过 `search(...)` 按需查找）。 |
| `defaultTimeout` | `300` | 每个 cell 的超时秒数。 |
| `maxViewChars` | `50000` | 单次内联输出的最大字符数，超出时截断并保存完整输出。 |
| `maxLineChars` | `4000` | 单行内联输出的最大字符数，超出时截断并保存原始输出（设为 `0` 禁用）。 |
| `maxMemoryMiB` | `512` | REPL 内存上限（MiB），超过后重置 REPL。 |
| `memoryWarningRatio` | `0.8` | RSS 预警阈值，占 `maxMemoryMiB` 的比例，取值为 `(0, 1]`。设为 `0` 或 `null` 可关闭。默认在 80% 和 95% 各提醒一次，同时跨过两档只提醒一次。降至 75% 以下后可再次提醒。 |
| `allowPackageInstall` | `false` | 是否允许在 `$REPL_ENV` 里安装包。 |
| `envDir` | `~/.local/share/opencode/opencode-repl-mode/env` | REPL 包的安装目录。 |
| `outputDir` | `~/.local/share/opencode/opencode-repl-mode/outputs/<sessionId>` | 保存长输出和图片的目录。默认目录下的旧会话会自动清理（7 天过期、100 MiB 上限）。 |
| `excludeTools` | `[]` | 完全移除的工具 ID。 |
| `keepTopLevelTools` | `[]` | 在 `only` 和 `pure` 模式下仍作为直接工具保留的工具 ID。 |

## Freeform

在插件的 `options` 中设置 `"toolProtocol": "freeform"`。如果模型未声明支持文本格式的 Freeform，OpenCode 会回退到 JSON。

OpenCode 会解析首行的 `// @options:`，其余内容作为 `code`。`description` 必填，`timeout` 可选，单位为秒。以前只写代码或只指定超时时间的调用需要补上描述。

```js
// @options: {"description":"列出当前目录的文件","timeout":15}
console.log(require("node:fs").readdirSync("."))
```

## 开发

```bash
npm test   # 把 OPENCODE_BIN 设为 OpenCode v2 可执行文件，即可运行端到端测试
```

## 许可证

MIT
