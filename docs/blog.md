# REPL Mode: Write Code, Not Tool Calls

**English** · [简体中文](blog.zh-CN.md)

![REPL Mode: Write Code, Not Tool Calls](assets/cover-gpt62-harnesses.png)

## Overview

Let the model write code directly in a REPL to do everything, instead of relying on predefined tools.

We evaluated this approach on Terminal-Bench 4.1 with GPT-6.2 Sol and GPT-6.2 Astra. **Across both Pi and OpenCode, REPL Mode cuts cost without sacrificing score**:

- **Pi**: **19.2%** lower on Sol, **13.0%** lower on Astra.
- **OpenCode**: **11.7%** lower on Sol, **6.6%** lower on Astra.

Repository: https://github.com/FibonaAI/repl-mode

![Pi and OpenCode: Pass Rate vs. Cost per Trial](assets/overview-gpt62-harnesses.png)

---

## Design

Today's models are already strong at coding. Programming languages come with rich standard libraries covering file I/O, computation, networking, and more, on top of a huge library of third-party packages.

So we can give the model a single tool that runs code in a REPL, **removing predefined file and Bash tools and letting the model own tool abstraction**. Working efficiently does not have to mean calling fixed file and shell primitives or chaining them together.

Because a programming language is Turing-complete, the model can build the right tools on the fly for each task, **using, composing, and creating helpers in code and reusing them throughout the session**.

![REPL Mode Architecture and Workflow](assets/arch-repl-mode-gpt62.png)

This shares the same direction as [CodeAct](https://arxiv.org/abs/2402.01030), though models today are far more capable than in 2024. It also sits at the intersection of two related approaches:

| Approach / Reference | Core Focus | Built-in Tool Interface | Runtime Persistence |
| --- | --- | --- | --- |
| [Code Mode](https://blog.cloudflare.com/code-mode/) | Orchestrate and call existing tools in code for efficiency | Predefined tool functions | Mostly stateless |
| [RLM](https://arxiv.org/abs/2512.24601) | Offload context into memory variables and recurse to handle ultra-long contexts | Built-in recursive sub-LM primitives | Persistent REPL |

REPL Mode combines **tool orchestration in code from Code Mode** with **context offloading and state persistence from RLM**, **using the programming language itself as the thinking and action space inside a persistent REPL**.

One way to think about it: if CoT is a scratchpad inside the context window, a REPL is an executable scratchpad outside it.

---

## Evaluation

The design is harness-agnostic. To analyze behavior and cost in detail, we ran our main experiments on Pi and then validated cross-harness transfer on OpenCode.

In Pi, an extension replaces the built-in `codemode` tool with a persistent REPL and injects matching prompt guidance, with two modes for controlled comparison:

- **Pi REPL Mode (only)**: matches Pi's native Code Mode by swapping the stateless QuickJS sandbox for a persistent Node.js REPL, while keeping built-in file and Bash tools available inside the REPL.
- **Pi REPL Mode (pure)**: removes built-in file and Bash tools completely, leaving only Node.js APIs.

The only difference between `only` and `pure` is whether Pi's built-in file and Bash tools are exposed:

| Dimension | Pi | Pi Code Mode | Pi REPL Mode (only) | Pi REPL Mode (pure) |
| --- | --- | --- | --- | --- |
| Model-facing tools | `read`, `write`, `edit`, `bash` | `codemode` | `codemode` | `codemode` |
| Execution environment | - | QuickJS | Node.js REPL | Node.js REPL |
| Cross-cell state | - | Explicit `load` / `store` JSON | Variables and functions persist automatically | Variables and functions persist automatically |
| Node.js standard library | - | Not supported | Supported | Supported |
| Pi built-in file and Bash tools | Direct tool calls | `tools.*` | `tools.*` | **Removed** |
| MCP and extension tools | Direct tool calls | `tools.*` | `tools.*` | `tools.*` |
| Image input | `read` | `tools.read` / `image()` | `tools.read` / `image()` | `image()` |

To isolate how each change affects agent behavior, score, and cost, we step through one variable at a time on the same host (Pi):

- **Pi → Pi Code Mode**: introduce stateless code orchestration
- **Pi Code Mode → Pi REPL Mode (only)**: switch to a persistent Node.js REPL
- **Pi REPL Mode (only) → Pi REPL Mode (pure)**: remove built-in file and shell tools

### Results Overview

We evaluated **GPT-6.2 Sol** and **GPT-6.2 Astra** on the 63 CPU tasks in Terminal-Bench 4.1, running each task 5 times with `reasoning_effort = max`, a 272K context window, and a 128K max output limit.

![Pi → Pi Code Mode → Pi REPL Mode: Score and Cost](assets/overview-gpt62.png)

| GPT-6.2 | Agent | Score (±95% CI) | Cost / Trial (±95% CI) | Avg. Rounds |
| --- | --- | ---: | ---: | ---: |
| Sol | Pi | 63.17% ±2.85pp | $0.978 ±0.027 | 37.0 |
| | Pi Code Mode | 62.86% ±2.85pp | $0.969 ±0.033 | 34.5 |
| | Pi REPL Mode (only) | 58.73% ±3.17pp | $0.851 ±0.037 | 32.9 |
| | **Pi REPL Mode (pure)** | 61.59% ±2.82pp | **$0.790 ±0.022** | 30.5 |
| | Freehand | 59.05% ±2.78pp | $0.871 ±0.030 | 36.9 |
| | Codex | 61.90% ±2.78pp | $0.936 ±0.023 | 37.6 |
| Astra | Pi | 60.95% ±2.49pp | $3.444 ±0.109 | 39.0 |
| | Pi Code Mode | 60.00% ±2.60pp | $3.172 ±0.094 | 34.4 |
| | Pi REPL Mode (only) | 62.54% ±2.16pp | $3.015 ±0.064 | 34.3 |
| | **Pi REPL Mode (pure)** | 63.49% ±2.02pp | **$2.998 ±0.080** | 35.3 |
| | Freehand | 62.22% ±2.49pp | $3.352 ±0.136 | 39.7 |
| | Codex | 61.59% ±2.33pp | $3.849 ±0.083 | 41.1 |

**Pi REPL Mode (pure) achieves the lowest average cost per trial on both models**: **19.2%** lower than Pi on Sol and **13.0%** lower on Astra.

1. **Pi → Pi Code Mode**: request rounds drop on both models, but only Astra cuts total cost.
2. **Pi Code Mode → Pi REPL Mode (only)**: cost drops on both models, even though Astra's request count barely moves.
3. **Pi REPL Mode (only) → Pi REPL Mode (pure)**: only Sol drops cost further.

### Code Mode Analysis

Compared with parallel tool calling on the model side, Code Mode lets the model **orchestrate dependent tool calls inside a single request**, cutting request rounds and reducing cached input reads.

Take editing code and running a check. The model first calls `read` to inspect the file and decide what to change. With Code Mode, it can put `edit` and `bash` in the same script to apply the change and run tests immediately, saving a model round-trip.

![Code Mode Example: Edit Code and Verify](assets/codemode-edit-requests.png)

Execution traces confirm this: both Sol and Astra make fewer requests, and **most of the savings come from cached input reads**.

![Pi Code Mode: Request Rounds and Cost Composition](assets/codemode-composition-gpt62.png)

On Sol, however, total cost barely moves. The cost composition shows higher output spend, and a closer breakdown explains why:

4.19% of Sol's Code Mode scripts fail syntax checks, compared with 1.70% on Astra. Each syntax error forces extra work (reading the error, reasoning, and regenerating code), and that overhead alone offsets most of Sol's cache-read savings.

![Pi Code Mode: Cost Breakdown](assets/codemode-behavior-flow-gpt62.png)

### REPL Mode Analysis

Moving along **Code Mode → REPL Mode (only) → REPL Mode (pure)** pushes the model further away from built-in tools and toward working directly in the REPL. Two patterns stand out:

1. On Sol, both request rounds and cost drop step by step.
2. On Astra, request rounds stay nearly flat: `only` clearly lowers cost, while `only` and `pure` end up close in total spend.

![REPL Mode: Request Rounds and Cost Composition](assets/repl-cost-composition-gpt62.png)

#### Behavioral Shift

Cost tracks behavior closely. Code Mode saves money by orchestrating calls to cut request rounds, whereas REPL Mode keeps intermediate state in memory and wraps frequent operations into reusable functions to shrink input and output volume.

Trace analysis shows that as long as built-in tools remain available (`only`), Sol rarely reuses functions across cells and keeps calling `tools.*` directly, behaving much like Code Mode. Astra actively uses persistent state to build and reuse helpers.

Only after built-in tools are removed (`pure`), forcing the model to build its own helpers, does Sol's behavior catch up with Astra.

![REPL Mode: Cross-Cell Reuse Behavior](assets/repl-behavior-shift-gpt62.png)

#### Cost Breakdown

Compared with Code Mode, REPL Mode (only) reduces both generated code volume (output) and tool results across both models, and also brings an unexpected drop in syntax errors.

![REPL Mode (only): Cost Breakdown](assets/repl-only-flow-gpt62.png)

In REPL Mode (pure), removing built-in tools raises cross-cell reuse on both models, yet only Sol cuts cost further while Astra nearly breaks even.

Breaking down the delta shows why: Sol saves mainly by cutting request rounds, while Astra continues trimming per-round input and output through reuse, only to give back much of those gains to thrown exceptions from self-written `execSync` calls. Sol handles that much better.

![REPL Mode (pure): Cost Breakdown](assets/repl-pure-flow-gpt62.png)

### Cross-Harness Validation: OpenCode

Following the same setup as Pi, we replaced OpenCode's official stateless Code Mode (`execute`) with a persistent Bun REPL and evaluated the same four steps: OpenCode → OpenCode Code Mode → OpenCode REPL Mode (only) → OpenCode REPL Mode (pure).

Aside from OpenCode's native Code Mode, **REPL Mode's overall trend matches Pi closely**: REPL Mode (only) and REPL Mode (pure) lower cost step by step, with REPL Mode (pure) reaching the lowest cost per trial on both models and no significant change in score.

![OpenCode → Code Mode → REPL Mode: Score and Cost](assets/overview-opencode-gpt62.png)

| GPT-6.2 | Agent | Score (±95% CI) | Cost / Trial (±95% CI) | Avg. Rounds |
| --- | --- | ---: | ---: | ---: |
| Sol | OpenCode | 60.95% ±2.89pp | $0.985 ±0.031 | 35.0 |
| | OpenCode Code Mode | 61.59% ±2.82pp | $1.025 ±0.030 | 36.5 |
| | OpenCode REPL Mode (only) | 61.27% ±2.68pp | $0.908 ±0.034 | 34.7 |
| | **OpenCode REPL Mode (pure)** | 59.68% ±3.08pp | **$0.870 ±0.035** | 34.0 |
| Astra | OpenCode | 61.27% ±2.29pp | $3.467 ±0.110 | 36.7 |
| | OpenCode Code Mode | 60.63% ±2.29pp | $3.406 ±0.086 | 36.6 |
| | OpenCode REPL Mode (only) | 62.86% ±2.16pp | $3.282 ±0.080 | 37.2 |
| | **OpenCode REPL Mode (pure)** | 61.59% ±1.97pp | **$3.238 ±0.122** | 38.3 |

---

## Summary and Outlook

Code Mode reduces request rounds through orchestration, saving on cached input reads. REPL Mode reduces what enters the context through reuse, saving on uncached input and output.

REPL Mode is still early, and plenty of open questions remain:

- Different models behave quite differently in a REPL, and we need to test across more models
- Refining prompt guidance to cut errors and push costs down further
- Compaction design: when compacting context, should we also compact the REPL?
- If so, how does compaction become syncing context with REPL state?
- Do different languages behave differently in a REPL? ~~Which language is the best?~~
- Serializing and persisting REPL state to support offline recovery
- How to cleanly introduce third-party dependencies into a REPL environment
- And more

---

## Acknowledgments

- [CodeAct (Executable Code Actions Elicit Better LLM Agents)](https://arxiv.org/abs/2402.01030)
- [Cloudflare Code Mode](https://blog.cloudflare.com/code-mode/)
- [RLM (Recursive Language Models)](https://arxiv.org/abs/2512.24601)
- [Pi and Pi Code Mode](https://pi.dev)
- [OpenCode](https://opencode.ai/)
