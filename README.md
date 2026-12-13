# Pi, but it compacts

This extension for the [Pi coding agent](https://pi.dev/) summarizes older conversation history earlier when the context budget is filling quickly. It uses Pi's own compaction to retain recent messages and preserve the session history. A short system prompt and a usage meter are available as opt-in features.

## Try it

Clone or download this repository. From its root, load the extension for a single interactive session.

```sh
pi -e ./adaptive-compact.ts
```

To install the extension from your local checkout, use its absolute path.

```sh
pi install /path/to/pi-but-it-compacts
```

For Astra on native Windows, use the PowerShell tool alongside the compaction tool. The following command enables both optional features.

```powershell
pi --model openai-codex/gpt-6-astra -e ./adaptive-compact.ts --tools 'powershell,context_compaction' --minimal-prompt --usage-meter
```

If you prefer to expose only the shell to the model, use `--tools powershell`. Automatic compaction from the extension is still available. Keep Pi's built-in auto-compaction enabled for long agent runs.

## Optional features

- `--minimal-prompt` replaces Pi's default preamble with a short description of the environment and task. It respects an explicit system prompt, and Pi continues to load project instructions and tool declarations.
- `--usage-meter` shows context usage in the terminal alongside cumulative tokens, the cached share of input, estimated cost, and wall time since the session was opened or reloaded. The same totals are available when the model calls `context_compaction` with `action: "status"`. The meter counts completed assistant turns and compaction usage recorded by Pi.

## How it works

- After a completed interactive run, the extension measures context growth and reserves twice the recent growth, within 10% to 25% of the model's context window. This moves the automatic trigger between 75% and 90% of the window.
- The optional `context_compaction` tool reports estimated usage. At 60% or higher, the model can request a summary and supply a short `focus` on what to preserve. Pi runs the summary once the active run settles.
- After a compaction attempt, the extension waits one completed run before trying again. The summary instructions prioritize task requirements, decisions, changed files, test results and the next step.

To confirm the tool is available, ask Pi to report its context usage with `context_compaction`. The extension schedules compaction in interactive terminal sessions. Pi's [native compaction](https://docs.pi.dev/latest/compaction) handles pressure that arises while the agent is running.

## Tests

Run `npm test` with Node.js 22.19 or newer. The tests simulate Pi's extension API and exercise the compaction policy without calling a model.

The extension was inspired by [Freehand from Microsoft Research](https://github.com/microsoft/FreeHand).
