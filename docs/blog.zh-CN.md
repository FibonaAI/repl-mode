# REPL Mode：写代码，而不是调工具

[English](blog.md) · **简体中文**

![REPL Mode：写代码，而不是调工具](assets/cover-gpt62-harnesses.zh-CN.png)

## 概览

让模型直接在 REPL 中写代码去做所有事，而不是依赖预定义工具。

我们在 Terminal-Bench 4.1 用 GPT-6.2 Sol 和 GPT-6.2 Astra 验证，**在 Pi 和 OpenCode 中，REPL Mode 都能在不降低得分的情况下，显著降低成本**：

- **Pi**：Sol 低 **19.2%**，Astra 低 **13.0%**。
- **OpenCode**：Sol 低 **11.7%**，Astra 低 **6.6%**。

项目仓库：https://github.com/FibonaAI/repl-mode

![Pi 和 OpenCode：通过率与单次成本](assets/overview-gpt62-harnesses.zh-CN.png)

---

## 核心理念

当下模型的 Coding 能力已经非常强了，编程语言本身有大量的系统库可以使用，覆盖读写、计算、网络等丰富能力，更别提庞大的三方库生态了。

那么可以只给模型提供一个在 REPL 中执行代码的工具，**不预定义文件和 Bash 工具，让模型主导工具抽象**，因为高效的使用工具不一定是靠读写文件和执行命令，或者它们的组合。

编程语言是图灵完备的，模型可以根据任务实时创造合适的工具，直接用代码去**使用、组合和创造合适的工具，并在整个任务过程中持续复用**。

![REPL Mode 核心架构与工作流](assets/arch-repl-mode-gpt62.zh-CN.png)

这一设计思想与 [CodeAct](https://arxiv.org/abs/2402.01030) 一致，但模型能力比当时（2024 年）已经大幅提升，同时也是以下两个代表性思路的交集：

| 范式 / 代表 | 核心定位 | 预置工具接口 | 运行态持久性 |
| --- | --- | --- | --- |
| [Code Mode](https://blog.cloudflare.com/code-mode/) | 用代码编排和调用已有工具，提高效率 | 各类工具函数 | 多为无状态 |
| [RLM](https://arxiv.org/abs/2512.24601) | 上下文卸载到内存变量，分解和递归调用，解决超长上下文问题 | 内置递归子 LM 调用等原语 | 持久 REPL |

REPL Mode 融合了 **Code Mode 中的代码编排工具** 和 **RLM 中的上下文卸载和持久化** 思想，**直接将编程语言本身作为思考和动作空间，在 REPL 中持续工作**。

一个有趣的比喻，如果 CoT 是 Context 内的草稿纸，REPL 是 Context 外的一个可执行计算的草稿纸。

---

## 评估实验

这一设计是通用的，为了方便实验和对比评估，我们主要基于 Pi 进行实验和分析，并在 OpenCode 上验证跨 Harness 效果。

在 Pi 中用扩展替换默认的 `codemode` 工具，并注入对应的指导 prompt，提供两个模式便于对比：

- **Pi REPL Mode（only）**：对标 Pi 原生 Code Mode，把无状态 QuickJS 沙箱换成持久 Node.js REPL，REPL 中可以访问内置的文件和 Bash 工具；
- **Pi REPL Mode（pure）**：彻底移除内置文件和 Bash 工具，只能通过 Node.js API。

`only` 和 `pure` 模式仅在 Pi 内置文件和 Bash 工具上有差异，各方案的详细对比如下：

| 对比维度 | Pi | Pi Code Mode | Pi REPL Mode（only） | Pi REPL Mode（pure） |
| --- | --- | --- | --- | --- |
| 模型侧工具 | `read`、`write`、`edit`、`bash` | `codemode` | `codemode` | `codemode` |
| 代码执行环境 | - | QuickJS | Node.js REPL | Node.js REPL |
| 跨 Cell 状态保留 | - | 显式 `load` / `store` JSON 数据 | 变量、函数等自动保留 | 变量、函数等自动保留 |
| Node.js 标准库 | - | 不支持 | 支持 | 支持 |
| Pi 内置文件和 Bash 工具 | 直接调用 | `tools.*` | `tools.*` | **移除** |
| MCP 与扩展工具 | 直接调用 | `tools.*` | `tools.*` | `tools.*` |
| 图片输入 | `read` | `tools.read` / `image()` | `tools.read` / `image()` | `image()` |

为了看清每一步改动究竟如何改变 Agent 行为，进而影响得分和成本，我们在同一宿主（Pi）上拆出单变量递进：

- **Pi → Pi Code Mode**：引入无状态代码编排
- **Pi Code Mode → Pi REPL Mode（only）**：仅换成持久 Node.js REPL
- **Pi REPL Mode（only）→ Pi REPL Mode（pure）**：移除内置文件与 Shell 工具

### 结果总览

我们在 Terminal-Bench 4.1 的 63 道 CPU 题上分别测试了 **GPT-6.2 Sol** 和 **GPT-6.2 Astra**。每道题独立运行 5 次，统一配置 `reasoning_effort = max`，上下文窗口 272K，最大输出为 128K。

![Pi → Pi Code Mode → Pi REPL Mode 得分和成本](assets/overview-gpt62.zh-CN.png)

| GPT-6.2 | Agent | 得分（±95% CI） | 单次成本（±95% CI） | 平均轮次 |
| --- | --- | ---: | ---: | ---: |
| Sol | Pi | 63.17% ±2.85pp | $0.978 ±0.027 | 37.0 |
| | Pi Code Mode | 62.86% ±2.85pp | $0.969 ±0.033 | 34.5 |
| | Pi REPL Mode（only） | 58.73% ±3.17pp | $0.851 ±0.037 | 32.9 |
| | **Pi REPL Mode（pure）** | 61.59% ±2.82pp | **$0.790 ±0.022** | 30.5 |
| | Freehand | 59.05% ±2.78pp | $0.871 ±0.030 | 36.9 |
| | Codex | 61.90% ±2.78pp | $0.936 ±0.023 | 37.6 |
| Astra | Pi | 60.95% ±2.49pp | $3.444 ±0.109 | 39.0 |
| | Pi Code Mode | 60.00% ±2.60pp | $3.172 ±0.094 | 34.4 |
| | Pi REPL Mode（only） | 62.54% ±2.16pp | $3.015 ±0.064 | 34.3 |
| | **Pi REPL Mode（pure）** | 63.49% ±2.02pp | **$2.998 ±0.080** | 35.3 |
| | Freehand | 62.22% ±2.49pp | $3.352 ±0.136 | 39.7 |
| | Codex | 61.59% ±2.33pp | $3.849 ±0.083 | 41.1 |

**Pi REPL Mode（pure）在两个模型上的平均单次成本都最低**。相比 Pi，Sol 低 **19.2%**，Astra 低 **13.0%**。

1. **Pi → Pi Code Mode**：全部减少请求轮次，但只有 Astra 降低成本。
2. **Pi Code Mode → Pi REPL Mode（only）**：全部降低成本，但 Astra 上请求轮数无优化。
3. **Pi REPL Mode（only）→ Pi REPL Mode（pure）**：只在 Sol 上能再降成本。

### Code Mode 分析

从理论上来说，Code Mode 相比模型侧的并行工具调用，可以**通过代码编排，把有依赖关系的工具调用也合并到一次请求里**，请求次数减少从而降低缓存读取成本。

比如修改代码并验证，模型得先用 `read` 读懂代码，决定怎么改。用 Code Mode 可以把 `edit` 和 `bash` 写在同一段脚本里，改完直接跑测试，省一次模型请求。

![Code Mode 示例：修改代码并验证](assets/codemode-edit-requests.zh-CN.png)

通过分析行为轨迹也能验证这一点，Sol 和 Astra 的请求轮次都少了，**主要减少的也都是缓存读取成本**。

![Pi Code Mode 请求轮次与成本构成](assets/codemode-composition-gpt62.zh-CN.png)

但注意到在 Sol 上的总成本并没有显著减少，从成本构成可以看到，Sol 上还增加了输出成本。进一步做成本拆解发现：

Sol 写的 Code Mode 脚本有 4.19% 没通过语法检查，Astra 只有 1.70%。语法错误意味着需要额外负担“读取报错-推理-代码生成”的工作，仅这一项多出来的成本就抵消了大部分的缓存读取省下的费用。

![Pi Code Mode 成本拆解](assets/codemode-behavior-flow-gpt62.zh-CN.png)

### REPL Mode 分析

在 REPL Mode 的实验中，**沿着 Code Mode → REPL Mode（only）→ REPL Mode（pure）这一变更线，在设计上更加引导模型使用 REPL 而不是工具**，有几个主要观察：

1. Sol 的请求轮次在逐渐减少，成本也在逐渐减少。
2. Astra 的请求轮次几乎不变，`only` 明显降本，但 `only` 和 `pure` 差异不大。

![REPL Mode 请求轮次与成本构成](assets/repl-cost-composition-gpt62.zh-CN.png)

#### 行为模式变化

成本与行为模式息息相关：Code Mode 通过代码编排节省请求轮次来降本，而 REPL Mode 的核心在于把中间结果留在内存、把高频操作封装成函数持续复用，从设计上是靠节省输入输出来降低成本。

通过深入分析行为轨迹可以看到，只要预置工具还在（`only`），Sol 跨 Cell 函数复用率非常低，仍然大量直接调用内置 `tools.*`，和 Code Mode 行为模式更相似；而 Astra 会非常主动地利用持久态做工具抽象和复用。

直到移除内置工具（`pure`），强制让模型自己创建工具后，Sol 的行为模式才对齐 Astra。

![REPL Mode 跨 Cell 复用行为](assets/repl-behavior-shift-gpt62.zh-CN.png)

#### 成本拆解

对比 Code Mode，在 REPL Mode（only）中普遍减少了输出的代码量（output）和工具结果（tool result），并且还意外地减少了语法报错。

![REPL Mode（only）成本拆解](assets/repl-only-flow-gpt62.zh-CN.png)

对于 REPL Mode（pure）来说，删除内置工具后，两款模型的复用行为都明显跃升，但只有 Sol 继续降本，Astra 却几乎打平。

进一步拆解成本，Sol 省钱主要是请求轮次减少，Astra 延续 `only` 模式进一步靠复用降低成本，但自封装的 `execSync` 命令抛错抵消了大量降本，反观 Sol 表现要好很多。

![REPL Mode（pure）成本拆解](assets/repl-pure-flow-gpt62.zh-CN.png)

### OpenCode 移植验证

参考 Pi，我们在 OpenCode 上也尝试将官方无状态 Code Mode（`execute`）替换成持久 Bun REPL，同样沿着 OpenCode → OpenCode Code Mode → OpenCode REPL Mode（only）→ OpenCode REPL Mode（pure）四步递进。

除了 OpenCode 本身的 Code Mode 之外，**REPL Mode 的整体趋势与 Pi 高度一致**：REPL Mode（only）和 REPL Mode（pure）依次降本，并且 REPL Mode（pure）在两个模型上的单次成本均最低，得分无显著差异。

![OpenCode → Code Mode → REPL Mode 得分和成本](assets/overview-opencode-gpt62.zh-CN.png)

| GPT-6.2 | Agent | 得分（±95% CI） | 单次成本（±95% CI） | 平均轮次 |
| --- | --- | ---: | ---: | ---: |
| Sol | OpenCode | 60.95% ±2.89pp | $0.985 ±0.031 | 35.0 |
| | OpenCode Code Mode | 61.59% ±2.82pp | $1.025 ±0.030 | 36.5 |
| | OpenCode REPL Mode（only） | 61.27% ±2.68pp | $0.908 ±0.034 | 34.7 |
| | **OpenCode REPL Mode（pure）** | 59.68% ±3.08pp | **$0.870 ±0.035** | 34.0 |
| Astra | OpenCode | 61.27% ±2.29pp | $3.467 ±0.110 | 36.7 |
| | OpenCode Code Mode | 60.63% ±2.29pp | $3.406 ±0.086 | 36.6 |
| | OpenCode REPL Mode（only） | 62.86% ±2.16pp | $3.282 ±0.080 | 37.2 |
| | **OpenCode REPL Mode（pure）** | 61.59% ±1.97pp | **$3.238 ±0.122** | 38.3 |

---

## 总结与展望

Code Mode 通过编排减少请求，从而节省缓存输入成本；REPL Mode 通过复用减少进入上下文的内容，从而节省未缓存输入和输出成本。

REPL Mode 还非常早期，仍然有许多值得研究和探索优化的工作：

- 不同模型在 REPL 上的表现有差距，需要在更多的模型上测试和验证
- 优化 prompt 指导行为，减少各类报错，进一步降低成本
- REPL 的压缩机制设计，压缩时要不要压缩 REPL？
- 如果要应该怎么压缩，压缩变成了 context 和 REPL 同步？
- 不同语言的 REPL 是否会有差异？~~谁是最好的语言~~
- REPL Mode 做序列化持久？以支持离线恢复
- 如何给 REPL 环境正确地引入三方依赖
- ...

---

## 致谢

- [CodeAct (Executable Code Actions Elicit Better LLM Agents)](https://arxiv.org/abs/2402.01030)
- [Cloudflare Code Mode](https://blog.cloudflare.com/code-mode/)
- [RLM (Recursive Language Models)](https://arxiv.org/abs/2512.24601)
- [Pi and Pi Code Mode](https://pi.dev)
- [OpenCode](https://opencode.ai/)