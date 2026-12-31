# pi-repl-mode

[English](https://github.com/FibonaAI/repl-mode/blob/main/pi/README.md) · **简体中文**

[REPL Mode](https://github.com/FibonaAI/repl-mode) 的 Pi 扩展，把内置的无状态 `codemode` 换成**持久、进程隔离的 Node.js REPL**。设计理念与评测见[博客文章](https://github.com/FibonaAI/repl-mode/blob/main/docs/blog.zh-CN.md)。

## 功能

- **持久 Node.js REPL**：运行在隔离的子进程里，支持标准 Node.js API 和顶层 `await`，状态在多轮之间保留。
- **调用说明**：默认的 JSON 调用必填 `code` 和 `description`，可选 `timeout`（秒）。Pi 默认显示描述，展开后可查看代码。
- **三种模式**（`on` → `only` → `pure`）：
  - `on`：类似 Pi 的 `codemode: on`（`+codemode`），保留直接工具并加上 `codemode`。
  - `only`：类似 Pi 的 `codemode: only`，隐藏直接工具，在 `codemode` 里通过 `tools.*` 调用。
  - `pure`（默认）：类似 `only`，但 REPL 里没有 Pi 的内置工具，直接用 Node.js API。
- **图片、MCP 和扩展工具**：`image()`、MCP 和扩展工具在 `codemode` 里始终可用（只有 `on` 模式下才能直接调用）。
- **原图保存**：`image()` 按原始格式保存内存中的图片，只缩放或转换发给模型的预览。传入文件路径时直接引用原文件。
- **Pi 模型**：用 `models.getAvailableOfType(type)` 查看可用模型。`models.classify()` 和 `models.generateImages()` 使用当前会话的凭据，Pi 会统计用量和费用。`models.*` 可以列出聊天模型，但不能调用它们。详见 [Pi 模型 API](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/codemode.md#models)。
- **可选的 `$REPL_ENV`**：默认关闭；开启后 REPL 可以安装 npm 包，而不改动项目依赖。

## 安装

需要 Pi `1.6.0+` 和 Node.js `22.19.0+`。

```bash
pi install npm:pi-repl-mode
```

消除启动告警可在 `pi config` 关闭内置 `codemode`，或在 `~/.pi/agent/settings.json` 中添加：

```json
{
  "extensions": ["-builtin:codemode"]
}
```

## 配置

开箱即用（`mode: "pure"`）。可选设置写在 `~/.pi/agent/settings.json` 或 `.pi/settings.json` 的 `replMode` 下（与 Pi 的 `codemode.*` 设置相互独立）：

```json
{
  "replMode": {
    "mode": "only"
  }
}
```

### 模式

| 工具 / 能力 | Pi 暴露方式 | `on` | `only` | `pure`（默认） |
|---|---|---|---|---|
| Pi 内置工具（`read`、`bash` 等） | `direct` | 直接调用 + `codemode` | 仅 `codemode` | 移除（改用 Node.js） |
| MCP 工具 | `direct` | 直接调用 + `codemode` | 仅 `codemode` | 仅 `codemode` |
| MCP 工具 | `codemode`（默认）/ `deferred` | 仅 `codemode`¹ | 仅 `codemode` | 仅 `codemode` |
| 扩展工具 | `direct`（默认） | 直接调用 + `codemode` | 仅 `codemode` | 仅 `codemode` |
| 扩展工具 | `codemode` / `deferred` | 仅 `codemode`¹ | 仅 `codemode` | 仅 `codemode` |
| 扩展工具 | `model-only` | 仅直接调用 | 仅直接调用 | 仅直接调用 |
| `models.*`（REPL 全局对象） | 无 | 仅 `codemode` | 仅 `codemode` | 仅 `codemode` |
| `image(input)`（REPL 全局函数） | 无 | 仅 `codemode` | 仅 `codemode` | 仅 `codemode` |

在 `codemode` 里，Pi 内置工具、MCP 工具和扩展工具通过 `tools.<name>(args)` 调用，`image(input)` 是 REPL 的全局函数。  
¹ `deferred` 工具会在 `<codemode>` 系统提示词段落中列出所属命名空间，在 `codemode` 里通过 `api()` / `searchTools()` / `describeTool()` / `describeNamespace()` 按需查找（如果 Pi 的 `tool_search` 已启用，在 `on` 模式下也可以加载后直接调用）。

### 设置（`replMode`）

| 设置 | 默认值 | 说明 |
|---|---|---|
| `mode` | `"pure"` | 工具暴露方式：`on`、`only` 或 `pure`。 |
| `toolProtocol` | `"json"` | `codemode` 调用格式：`json` 或 `freeform`。 |
| `inlineBudget` | `0` | `<codemode>` 中内联非直出 `codemode` 工具声明的估算 token 预算（`only`/`pure` 模式下隐藏的直出工具始终强制内联）。 |
| `defaultTimeout` | `300` | 每个 cell 的超时秒数。 |
| `maxViewChars` | `50000` | 单次内联输出的最大字符数，超出时截断并保存完整输出。 |
| `maxLineChars` | `4000` | 单行内联输出的最大字符数，超出时截断并保存原始输出（设为 `0` 禁用）。 |
| `maxMemoryMiB` | `512` | REPL 内存上限（MiB），超过后重置 REPL。 |
| `memoryWarningRatio` | `0.8` | RSS 预警阈值，占 `maxMemoryMiB` 的比例，取值为 `(0, 1]`。设为 `0` 或 `null` 可关闭。默认在 80% 和 95% 各提醒一次，同时跨过两档只提醒一次。降至 75% 以下后可再次提醒。 |
| `allowPackageInstall` | `false` | 是否允许在 `$REPL_ENV` 里安装包。 |
| `envDir` | `<agentDir>/pi-repl-mode/env` | REPL 包的安装目录。 |
| `outputDir` | `<agentDir>/pi-repl-mode/outputs/<sessionId>` | 保存长输出和图片的目录。默认目录下的旧会话会自动清理（7 天过期、100 MiB 上限）。 |

### 命令行参数

```bash
pi --repl-mode only          # 覆盖模式（"on"、"only" 或 "pure"）
pi --repl-tool-protocol freeform  # 在支持语法约束的模型服务上直接发送原始 JavaScript
pi --repl-package-install    # 本次会话启用 $REPL_ENV
```

## Freeform

使用 `freeform` 时，第一行写 `// @options:` 和一个 JSON 对象，下一行开始写 JavaScript。`description` 必填，`timeout` 可选，单位为秒。以前只写代码或只指定超时时间的调用需要补上描述。

```js
// @options: {"description":"列出当前目录的文件","timeout":15}
console.log(require("node:fs").readdirSync("."))
```

## 开发

```bash
npm test   # 使用本机安装的 Pi，或设置 PI_NODE_MODULES
```

## 许可证

MIT
