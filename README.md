# Pi, but it compacts

[![Tests](https://github.com/ISevenDev7/pi-but-it-compacts/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/ISevenDev7/pi-but-it-compacts/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

An extension for the [Pi coding agent](https://pi.dev/) with two ways to manage context. The default mode asks Pi to summarize earlier when the window fills quickly. The optional `--freehand` mode lets the model shorten selected outputs during a run.

## Try it

Tested with Pi 1.10.0. Clone or download this repository. Run the commands from the repository root, or replace `./adaptive-compact.ts` with its absolute path when working on another project.

### Freehand mode on Windows

```powershell
pi -e ./adaptive-compact.ts --freehand --tools powershell --model openai-codex/gpt-6-astra
```

Omit `--model` to use your configured model. For Git Bash, Linux, macOS or WSL, try the Bash version.

```sh
pi -e ./adaptive-compact.ts --freehand --tools bash
```

### Adaptive mode

```sh
pi -e ./adaptive-compact.ts
```

To install the extension from your local checkout, use its absolute path.

```sh
pi install /path/to/pi-but-it-compacts
```

For Astra on native Windows with both optional features enabled, run

```powershell
pi --model openai-codex/gpt-6-astra -e ./adaptive-compact.ts --tools 'powershell,context_compaction' --minimal-prompt --usage-meter
```

Keep Pi's built-in auto-compaction enabled for overflow recovery in both modes. Installing the extension once via `pi install` lets you omit `-e ./adaptive-compact.ts` in future sessions.

## How Freehand mode works

- The extension narrows the active tools to PowerShell or Bash. If both are enabled, it picks PowerShell. If neither is allowed, it falls back to adaptive mode without enabling a shell. Pi runs commands under its normal permissions and supports a model-selected timeout in seconds.
- A short preamble describes the environment and available operations. Pi retains project instructions. An explicit custom prompt stays in place and gets a separate reference section. A forced prompt takes precedence.
- The model receives one transient meter per request. It includes the turn, estimated context, cumulative tokens, cached share of input, estimated USD, elapsed time and recent output IDs. Meter totals start fresh on session load. Provider pricing and usage determine the estimates.
- The extension skips its adaptive trigger and cancels Pi's routine threshold compaction while the estimated context fits. A full or unknown window, overflow recovery and manual `/compact` remain under Pi's control.

### Editing working memory

These are **commands for the model to send through its shell tool**. Pasting them into a normal terminal would only produce comments. The extension handles a successful single-line comment at the end of the turn.

| Shell command | Effect on subsequent requests |
| --- | --- |
| `# pi-context list` | List up to 24 editable IDs, newest first, with sizes in characters. |
| `# pi-context list 24` | Show the next page. |
| `# pi-context {"a1b2c3d4":"All 12 tests passed","f0e1d2c3":null}` | Replace one body with a model-written summary and hide the other behind a placeholder. |
| `# pi-context {"a1b2c3d4":true}` | Restore the original body while the entry is still in the active context. |

Each JSON command can target up to 24 IDs in 8,192 characters. Invalid targets reject the whole command. Only shell results and plain text assistant replies are eligible. User instructions, tool calls and reasoning blocks stay intact. Pi stores branch-local [context edits](https://docs.pi.dev/latest/extensions) in the session. The original output remains in the log, so hiding text does **not** erase sensitive data. A later full compaction can move an entry outside the editable window.

For vision models, the shell can return a small image. The first line must be `# pi-image` and the remaining command must print only base64 PNG or JPEG data, up to 48 KiB encoded. For example, the model can send this PowerShell command.

```powershell
# pi-image
[Convert]::ToBase64String([IO.File]::ReadAllBytes("thumbnail.png"))
```

## Adaptive mode options

- `--minimal-prompt` replaces Pi's default preamble with a short description of the environment and task. It respects an explicit system prompt, and Pi continues to load project instructions and tool declarations.
- `--usage-meter` shows context usage in the terminal alongside cumulative tokens, the cached share of input, estimated cost, and wall time since the session was opened or reloaded. The same totals are available when the model calls `context_compaction` with `action: "status"`. The meter counts completed assistant turns and compaction usage recorded by Pi.

### When Pi summarizes

- After a completed interactive run, the extension measures context growth and reserves twice the recent growth, within 10% to 25% of the model's context window. This moves the automatic trigger between 75% and 90% of the window.
- The optional `context_compaction` tool reports estimated usage. At 60% or higher, the model can request a summary and supply a short `focus` on what to preserve. Pi runs the summary once the active run settles.
- After a compaction attempt, the extension waits one completed run before trying again. The summary instructions prioritize task requirements, decisions, changed files, test results and the next step.

To confirm the tool is available, ask Pi to report its context usage with `context_compaction`. The extension schedules compaction in interactive terminal sessions. Pi's [native compaction](https://docs.pi.dev/latest/compaction) handles pressure that arises while the agent is running.

## Tests

Run `npm test` with Node.js 22.19 or newer for the isolated policy tests. For type checks and real Pi sessions with scripted model responses, run

```sh
npm ci --ignore-scripts
npm run typecheck
npm run test:pi
```

The integration suite runs local shell commands in a temporary directory. Windows runs both PowerShell and Git Bash. Other platforms run Bash. No API key or paid model request is needed.

GitHub Actions runs the type check and both test suites on Windows, Linux, and macOS.

## Comparison

This independent extension takes inspiration from [Freehand by Microsoft Research](https://github.com/microsoft/FreeHand). It uses Pi's own session log, tool execution and recovery. The original Freehand provides a freely editable transcript. This extension limits edits to selected message bodies and can use PowerShell on native Windows.

To measure the effect, start each trial from the same project revision in a fresh session. Compare standard Pi, adaptive mode and Freehand mode with the same task, model, reasoning level and provider. Record passing tests, elapsed time, cache reads and cost per completed task. Performance on Astra has not been benchmarked here.
