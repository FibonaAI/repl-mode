# REPL Mode: Write Code, Not Tool Calls

**English** · [简体中文](README.zh-CN.md)

Give the model as much freedom as possible: no predefined tools, just a REPL where it writes code to do all of its work.

See the [blog post](docs/blog.md) for the full evaluation and analysis.

![REPL Mode: Write Code, Not Tool Calls](docs/assets/cover-gpt62-harnesses.png)

## Quick Start

Pi (1.6+):

```bash
pi install npm:pi-repl-mode
```

To silence the startup warning, disable built-in `codemode` in `pi config` or add to `~/.pi/agent/settings.json`:

```json
{
  "extensions": ["-builtin:codemode"]
}
```

Settings: [Pi](pi/README.md)

OpenCode (2.4+):

```bash
opencode plugin add opencode-repl-mode
```

Settings: [OpenCode](opencode/README.md)

> Security: code in the REPL is not checked against OpenCode's permissions, and there is no sandbox.

## Design

Today's models are already strong at coding. Predefined tools (reading and writing files, Bash, and so on) can be replaced by a programming language's standard library and third-party packages.

Give the model a persistent REPL to run code in, and it can **use, compose, and create tools directly in code**, reusing intermediate data and temporary functions in memory instead of spending context on them.

![REPL Mode Architecture and Workflow](docs/assets/arch-repl-mode-gpt62.png)

This idea aligns with [CodeAct](https://arxiv.org/abs/2402.01030) and sits where two existing approaches meet:

| Approach | Core idea | Prebuilt tool interface | Runtime persistence |
| --- | --- | --- | --- |
| [Code Mode](https://blog.cloudflare.com/code-mode/) | Orchestrate and call existing tools with code for efficiency | Predefined tool functions | Mostly stateless |
| [RLM](https://arxiv.org/abs/2512.24601) | Offload context into in-memory variables and recurse to handle ultra-long contexts | Built-in recursive sub-LM primitives | Persistent REPL |

REPL Mode combines **tool orchestration in code from Code Mode** with **context offloading and state persistence from RLM**: the model skips prepackaged tools and **uses the programming language itself as its thinking and action space inside a persistent REPL**.

## Results

Evaluated on Terminal-Bench 4.1 (63 CPU tasks × 5 runs, `reasoning_effort = max`, 272K context, 128K max output) with **GPT-6.2 Sol** and **GPT-6.2 Astra**. Across both Pi and OpenCode, REPL Mode (pure) cuts cost without sacrificing score:

![Pi and OpenCode: Pass Rate vs. Cost per Trial](docs/assets/overview-gpt62-harnesses.png)

| Harness | GPT-6.2 | Baseline (Score / Cost) | REPL Mode (pure) | Cost vs. Baseline |
| --- | --- | ---: | ---: | ---: |
| Pi | Sol | 63.17% / $0.978 | 61.59% / **$0.790** | **-19.2%** |
| Pi | Astra | 60.95% / $3.444 | 63.49% / **$2.998** | **-13.0%** |
| OpenCode | Sol | 60.95% / $0.985 | 59.68% / **$0.870** | **-11.7%** |
| OpenCode | Astra | 61.27% / $3.467 | 61.59% / **$3.238** | **-6.6%** |

For the full comparisons, ablations, behavior analysis, and cost breakdown, see the [blog post](docs/blog.md).

## License

MIT. See [LICENSE](LICENSE).
