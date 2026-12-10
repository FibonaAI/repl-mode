# REPL Mode

**English** · [简体中文](README.zh-CN.md)

Give the model as much freedom as possible: no prebuilt tools, just a REPL where it writes code to do all of its work.

<!-- Figure: score and cost charts comparing pi / opencode / codex / claude code / freehand. -->

## Quick start

Pi (1.6+):

```bash
pi install npm:pi-repl-mode
```

Settings: [Pi](pi/README.md)

OpenCode (2.4+):

```bash
opencode plugin add opencode-repl-mode
```

Settings: [OpenCode](opencode/README.md)

> Security: code in the REPL is not checked against OpenCode's permissions, and there is no sandbox.

## Idea

Today's models are already strong at coding. Predefined tools (reading and writing files, bash and so on) can all be
replaced by a programming language's standard library or third-party packages.

Give the model a persistent REPL to run code in, and it can **use, organize and create any tool directly in code**,
reusing intermediate data and temporary functions in memory instead of spending precious context on them.

This idea sits where two existing approaches meet:

| Approach | Core idea | Prebuilt tool interface | Runtime persistence |
| --- | --- | --- | --- |
| [Codemode](https://blog.cloudflare.com/code-mode/) | Orchestrate and call existing tools with code, for efficiency | Assorted tool functions | Mostly stateless |
| [RLM](https://github.com/alexzhang13/rlm) | Offload context into in-memory variables, decompose and recurse, to handle very long context | Built-in primitives such as recursive sub-LM calls | Persistent REPL |

REPL Mode combines **code-orchestrated tools from Codemode** with **context offloading and persistence from RLM**: the
model skips prepackaged tools, **uses the programming language itself as its space for thinking and acting, and keeps
working in the REPL**.

## Results

<!-- Benchmark table and figure: pass rate and cost per task against the hosts' built-in tools and other harnesses. -->

For the ablations, behavior analysis and cost breakdown, see the [blog post](docs/blog.md).

## License

MIT. See [LICENSE](LICENSE).
