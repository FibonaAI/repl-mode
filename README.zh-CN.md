# REPL Mode

[English](README.md) · **简体中文**

给模型最大的自由度，不预制任何工具，让模型在 REPL 中直接写代码去做一切工作。

<!-- 配图：得分和成本图表，对比 pi/opencode/codex/claude code/freehand -->

## 快速开始

Pi（1.6+）：

```bash
pi install npm:pi-repl-mode
```

设置项见 [Pi](pi/README.zh-CN.md)

OpenCode（2.4+）：

```bash
opencode plugin add opencode-repl-mode
```

设置项见 [OpenCode](opencode/README.zh-CN.md)

> 安全：REPL 里的代码不经过 OpenCode 的权限检查，也没有沙箱。

## 理念

当下的模型 Coding 能力已经非常强，预定义工具（读写文件、bash 等）都可以被编程语言的标准库或三方库替代。

只需要给模型提供一个持久化的 REPL 环境执行代码，模型可以**直接用代码使用、组织、创造任意工具**，并把中间数据和临时函数在内存中高效复用，而不是占用宝贵的上下文。

这种思路是已有两条代表性思路的交集：

| 范式 / 代表 | 核心定位 | 预置工具接口 | 运行态持久性 |
| --- | --- | --- | --- |
| [Codemode](https://blog.cloudflare.com/code-mode/) | 用代码编排和调用已有工具，提高效率 | 各类工具函数 | 多为无状态 |
| [RLM](https://github.com/alexzhang13/rlm) | 上下文卸载到内存变量，分解和递归调用，解决超长上下文问题 | 内置递归子 LM 调用等原语 | 持久 REPL |

REPL Mode 融合了 **Codemode 中的代码编排工具**和 **RLM 中的上下文卸载和持久化**思想：模型跳过工具预封装，**直接将编程语言本身作为思考和动作空间，在 REPL 中持续工作**。

## 结果

<!-- 评测表和配图：与宿主内置工具及其他 harness 对比通过率和每题费用。 -->

消融实验、行为分析和成本拆解见[博客文章](docs/blog.zh-CN.md)。

## 许可证

MIT，见 [LICENSE](LICENSE)。
