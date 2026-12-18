# REPL Mode：写代码，而不是调工具

[English](README.md) · **简体中文**

给模型最大的自由度：不预制工具，让模型在 REPL 中直接写代码去做所有事。

完整评测和分析见[博客文章](docs/blog.zh-CN.md)。

![REPL Mode：写代码，而不是调工具](docs/assets/cover-gpt62-harnesses.zh-CN.png)

## 快速开始

Pi（1.6+）：

```bash
pi install npm:pi-repl-mode
```

消除启动告警可在 `pi config` 关闭内置 `codemode`，或在 `~/.pi/agent/settings.json` 中添加：

```json
{
  "extensions": ["-builtin:codemode"]
}
```

设置项见 [Pi](pi/README.zh-CN.md)

OpenCode（2.4+）：

```bash
opencode plugin add opencode-repl-mode
```

设置项见 [OpenCode](opencode/README.zh-CN.md)

> 安全：REPL 里的代码不经过 OpenCode 的权限检查，也没有沙箱。

## 核心理念

当下模型的 Coding 能力已经非常强，预定义工具（读写文件、Bash 等）都可以被编程语言的标准库和三方库替代。

只需要给模型提供一个持久 REPL 环境执行代码，模型就能**直接用代码使用、组合和创造工具**，并把中间数据和临时函数留在内存中持续复用，而不是反复占用上下文。

![REPL Mode 核心架构与工作流](docs/assets/arch-repl-mode-gpt62.zh-CN.png)

这一设计与 [CodeAct](https://arxiv.org/abs/2402.01030) 一致，也是以下两个代表性思路的交集：

| 范式 / 代表 | 核心定位 | 预置工具接口 | 运行态持久性 |
| --- | --- | --- | --- |
| [Code Mode](https://blog.cloudflare.com/code-mode/) | 用代码编排和调用已有工具，提高效率 | 各类工具函数 | 多为无状态 |
| [RLM](https://arxiv.org/abs/2512.24601) | 上下文卸载到内存变量，分解和递归调用，解决超长上下文问题 | 内置递归子 LM 调用等原语 | 持久 REPL |

REPL Mode 融合了 **Code Mode 中的代码编排工具** 和 **RLM 中的上下文卸载和持久化** 思想：模型跳过工具预封装，**直接将编程语言本身作为思考和动作空间，在 REPL 中持续工作**。

## 结果

我们在 Terminal-Bench 4.1（63 道 CPU 题 × 5 次，`reasoning_effort = max`，272K 上下文，128K 最大输出）上用 **GPT-6.2 Sol** 和 **GPT-6.2 Astra** 进行了验证。在 Pi 和 OpenCode 中，REPL Mode（pure）都能在不降低得分的情况下显著降低成本：

![Pi 和 OpenCode：通过率与单次成本](docs/assets/overview-gpt62-harnesses.zh-CN.png)

| Harness | GPT-6.2 | 原生基线（得分 / 单次成本） | REPL Mode（pure） | 成本变化 |
| --- | --- | ---: | ---: | ---: |
| Pi | Sol | 63.17% / $0.978 | 61.59% / **$0.790** | **-19.2%** |
| Pi | Astra | 60.95% / $3.444 | 63.49% / **$2.998** | **-13.0%** |
| OpenCode | Sol | 60.95% / $0.985 | 59.68% / **$0.870** | **-11.7%** |
| OpenCode | Astra | 61.27% / $3.467 | 61.59% / **$3.238** | **-6.6%** |

完整对比、消融实验、行为分析和成本拆解见[博客文章](docs/blog.zh-CN.md)。

## 许可证

MIT，见 [LICENSE](LICENSE)。
