import type {
  ContextEditEntryDraft, ExtensionAPI, ExtensionContext, ProjectedSessionEntry,
  ToolResultEvent, TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import type { Usage } from "@earendil-works/pi-ai";
import { isDeepStrictEqual } from "node:util";
import { Type } from "typebox";

const MIN_RESERVE = 0.10;
const MAX_RESERVE = 0.25;
const MIN_REQUEST_USAGE = 0.60;
const METER_STATUS = "pi-but-it-compacts/usage";
const MINIMAL_PROMPT = "You are a coding agent running in Pi. Work in the project directory with the tools provided. Choose how to investigate, make changes, and verify the result.";
const CONTEXT_COMMAND = /^# pi-context(?:[ \t]+(.*))?$/;
const EDIT_MARKER = "[pi-context]";
const PAGE_SIZE = 24;

function freehandPrompt(shell: string) {
  return [
    `Pi runs on ${process.platform} with one ${shell === "powershell" ? "PowerShell" : "Bash"} tool. Each call accepts an optional timeout in seconds.`,
    "The runtime meter reports window usage, cumulative tokens, cached input, estimated cost, elapsed time and recent output IDs in order.",
    "You manage working memory through single-line shell comments. Send # pi-context list to see editable IDs and sizes (or # pi-context list 24 for the next page).",
    'A command like # pi-context {"a1b2c3d4":"Tests passed","1234abcd":null} replaces an earlier result or plain reply with your summary and hides another body. Use true to restore an original. Changes apply on the next turn.',
    "For a small image, start a command with # pi-image on its own line and print only base64 PNG or JPEG data below it (up to 48 KiB encoded).",
  ].join(" ");
}

function textEdit(targetId: string, text: string): ContextEditEntryDraft {
  return { type: "context_edit", targetId, replacement: { content: [{ type: "text", text }] } };
}

// Keep tool calls paired with results. Only projected shell outputs and plain
// assistant text are editable. Never resurrect entries hidden by another hook.
function editableEntries(entries: ProjectedSessionEntry[]) {
  const targets = new Map<string, {
    role: string;
    size: number;
    original: NonNullable<ContextEditEntryDraft["replacement"]>;
    edited: boolean;
  }>();
  for (const { sourceEntry, messages } of entries) {
    if (sourceEntry.type !== "message" || messages.length !== 1) continue;
    const raw = sourceEntry.message;
    const current = messages[0];
    if (raw.role === "toolResult") {
      if (raw.toolName !== "bash" && raw.toolName !== "powershell") continue;
    } else if (raw.role !== "assistant" || !raw.content.every(part => part.type === "text")) continue;
    if (current.role !== raw.role) continue;
    const edited = !isDeepStrictEqual(current.content, raw.content);
    const first = current.content[0];
    if (edited && !(first?.type === "text" && first.text.startsWith(EDIT_MARKER))) continue;
    let size = 0;
    for (const part of current.content) {
      if (part.type === "text") size += part.text.length;
      if (part.type === "image") size += part.data.length;
    }
    targets.set(sourceEntry.id, { role: raw.role, size, original: { content: raw.content }, edited });
  }
  return targets;
}

function planEdits(input: string, targets: ReturnType<typeof editableEntries>) {
  const list = /^list(?: +(\d+))?$/.exec(input);
  if (list) {
    const offset = Number(list[1] ?? 0);
    const rows = [...targets].reverse().slice(offset, offset + PAGE_SIZE)
      .map(([id, item]) => `${id} ${item.role} ${item.size} chars${item.edited ? " edited" : ""}`);
    if (offset + PAGE_SIZE < targets.size) rows.push(`More: # pi-context list ${offset + PAGE_SIZE}`);
    return { edits: [], receipt: rows.join("\n") || "No editable entries on this page." };
  }

  let request: unknown;
  try { request = JSON.parse(input); } catch { /* Report a usage error below. */ }
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    return { edits: [], receipt: "Expected # pi-context list or # pi-context followed by a JSON object." };
  }
  const changes = Object.entries(request);
  if (changes.length < 1 || changes.length > PAGE_SIZE || input.length > 8192) {
    return { edits: [], receipt: "Use 1–24 IDs and at most 8192 characters per edit command." };
  }
  const edits: ContextEditEntryDraft[] = [];
  for (const [id, value] of changes) {
    const target = targets.get(id);
    if (!target) return { edits: [], receipt: "Unknown or protected ID. Nothing changed. Use # pi-context list." };
    if (value === true && target.edited) {
      edits.push({ type: "context_edit", targetId: id, replacement: target.original });
    } else if (value === null || (typeof value === "string" && value.trim())) {
      edits.push(textEdit(id, `${EDIT_MARKER} ${value ?? "(hidden)"}`));
    } else {
      return { edits: [], receipt: "Use a nonempty summary, null to hide, or true for an edited ID. Nothing changed." };
    }
  }
  return { edits, receipt: `Updated context for ${edits.map(edit => edit.targetId).join(", ")}.` };
}

function contextCommands(event: TurnEndEvent, shell: string) {
  if (event.outcome !== "completed" || event.message.role !== "assistant") return;
  const drafts: ContextEditEntryDraft[] = [];
  for (const call of event.message.content) {
    if (call.type !== "toolCall" || call.name !== shell || typeof call.arguments.command !== "string") continue;
    const command = CONTEXT_COMMAND.exec(call.arguments.command.trim());
    if (!command) continue;
    const result = event.toolResults.find(result => result.toolCallId === call.id);
    if (!result || result.isError || result.toolName !== shell) continue;
    const resultId = event.context.contextEntries.find(({ sourceEntry }) =>
      sourceEntry.type === "message" && sourceEntry.message.role === "toolResult" &&
      sourceEntry.message.toolCallId === call.id && event.toolResultEntryIds.includes(sourceEntry.id))?.sourceEntry.id;
    if (!resultId) continue;
    const previous = event.context.contextEntries.filter(({ sourceEntry }) =>
      sourceEntry.id !== event.messageEntryId && !event.toolResultEntryIds.includes(sourceEntry.id));
    const { edits, receipt } = planEdits(command[1] ?? "", editableEntries(previous));
    drafts.push(...edits, textEdit(resultId, receipt));
  }
  if (drafts.length) return { entries: [...event.entries, ...drafts] };
}

// Image bytes must pass through the selected shell and its permission hooks.
// Never open a path supplied in a command result from the extension process.
function imageResult(event: ToolResultEvent) {
  if (event.isError || typeof event.input.command !== "string" || !/^# pi-image\r?\n/.test(event.input.command)) return;
  const data = event.content.map(part => part.type === "text" ? part.text : "").join("").replace(/\s/g, "");
  const bytes = data.length <= 48 * 1024 && data.length % 4 === 0 ? Buffer.from(data, "base64") : undefined;
  let mimeType: string | undefined;
  if (bytes && bytes.toString("base64") === data) {
    if (bytes.length >= 45 && bytes.toString("hex", 0, 8) === "89504e470d0a1a0a" &&
        bytes.subarray(-12).toString("hex") === "0000000049454e44ae426082") mimeType = "image/png";
    if (bytes.length > 4 && bytes.toString("hex", 0, 3) === "ffd8ff" &&
        bytes.subarray(-2).toString("hex") === "ffd9") mimeType = "image/jpeg";
  }
  if (!mimeType) {
    return { isError: true, content: [{ type: "text" as const, text: "Expected base64 PNG/JPEG up to 48 KiB encoded. Try a smaller thumbnail." }] };
  }
  return { content: [{ type: "image" as const, mimeType, data }] };
}

const SUMMARY_INSTRUCTIONS = [
  "Preserve the user's goal, requirements, and decisions still in force.",
  "Preserve the current state of the work, relevant file paths and symbols, changes made, and test results.",
  "Keep exact error messages or commands needed to resume. Drop repetitive logs and obsolete attempts.",
  "Record unresolved questions and the next concrete step. Distinguish verified facts from assumptions.",
].join(" ");

export default function adaptiveCompact(pi: ExtensionAPI) {
  let run = 0;
  let nextEligibleRun = 0;
  let startTokens: number | undefined;
  let recentGrowth = 0;
  let requestedFocus: string | undefined;
  let compacting = false;
  let meterStartedAt = performance.now();
  let totalTokens = 0;
  let promptTokens = 0;
  let cachedTokens = 0;
  let totalCost = 0;
  let turns = 0;
  let shell: string | undefined;
  let outputIds: string[] = [];

  pi.registerFlag("freehand", {
    type: "boolean",
    description: "Use one active shell, a short prompt, a per-turn meter and model-managed context",
    default: false,
  });

  pi.registerFlag("minimal-prompt", {
    type: "boolean",
    description: "Use a short system prompt when no custom prompt is configured",
    default: false,
  });
  pi.registerFlag("usage-meter", {
    type: "boolean",
    description: "Show context, tokens, cache reads, estimated cost, and elapsed time",
    default: false,
  });

  function resetMeasurements() {
    outputIds = [];
    startTokens = undefined;
    recentGrowth = 0;
    requestedFocus = undefined;
    nextEligibleRun = 0;
  }

  function shouldWait() {
    return compacting || run < nextEligibleRun;
  }

  function notify(ctx: ExtensionContext, message: string, level: "info" | "warning") {
    if (ctx.hasUI) ctx.ui.notify(message, level);
  }

  function meterTotals() {
    const cachedPercent = promptTokens ? Math.round(cachedTokens / promptTokens * 100) : 0;
    const seconds = Math.floor((performance.now() - meterStartedAt) / 1000);
    return `${totalTokens.toLocaleString("en-US")} tokens · ${cachedPercent}% cached input · ~$${totalCost.toFixed(4)} · ${seconds}s`;
  }

  function updateMeter(ctx: ExtensionContext, usage?: Usage) {
    if (!pi.getFlag("usage-meter") && !pi.getFlag("freehand")) return;
    if (usage) {
      totalTokens += usage.totalTokens;
      promptTokens += usage.input + usage.cacheRead + usage.cacheWrite;
      cachedTokens += usage.cacheRead;
      totalCost += usage.cost.total;
    }
    if (ctx.mode === "tui" && ctx.hasUI) {
      const percent = ctx.getContextUsage()?.percent;
      const context = percent == null ? "context pending" : `context ${percent.toFixed(1)}%`;
      ctx.ui.setStatus(METER_STATUS, `${context} · ${meterTotals()}`);
    }
  }

  pi.on("before_agent_start", ({ systemPromptOptions }, ctx) => {
    if (pi.getFlag("freehand")) {
      // Narrow the existing selection only. Respect --no-tools and explicit allowlists.
      const tools = systemPromptOptions.selectedTools;
      shell = tools.includes("powershell") ? "powershell" : tools.includes("bash") ? "bash" : undefined;
      if (!shell) {
        notify(ctx, "Freehand requires an active bash or powershell tool. Using adaptive mode.", "warning");
        return;
      }
      systemPromptOptions.selectedTools = [shell];
      if (systemPromptOptions.forceSystemPrompt == null) {
        const guide = freehandPrompt(shell);
        if (systemPromptOptions.customPrompt == null) {
          systemPromptOptions.customPrompt = `You are a coding agent. ${guide}`;
        } else {
          systemPromptOptions.sections.pi_context = guide;
        }
      }
      return;
    }
    if (!pi.getFlag("minimal-prompt") || systemPromptOptions.customPrompt != null || systemPromptOptions.forceSystemPrompt != null) return;

    const shellHint = systemPromptOptions.selectedTools.includes("powershell")
      ? " The powershell tool runs PowerShell, using Windows paths."
      : "";
    systemPromptOptions.customPrompt = MINIMAL_PROMPT + shellHint;
  });

  pi.on("session_start", (_event, ctx) => {
    resetMeasurements();
    meterStartedAt = performance.now();
    totalTokens = 0;
    promptTokens = 0;
    cachedTokens = 0;
    totalCost = 0;
    turns = 0;
    shell = undefined;
    updateMeter(ctx);
  });
  pi.on("session_tree", resetMeasurements);
  pi.on("model_select", resetMeasurements);
  pi.on("session_compact", (event, ctx) => {
    resetMeasurements();
    nextEligibleRun = run + 2;
    updateMeter(ctx, event.compactionEntry.usage);
  });
  pi.on("turn_end", (event, ctx) => {
    if (event.message.role === "assistant") {
      turns += 1;
      updateMeter(ctx, event.message.usage);
    }
    if (!shell) return;
    const result = contextCommands(event, shell);
    const receipts = new Set(result?.entries.flatMap(entry => entry.type === "context_edit" ? [entry.targetId] : []));
    outputIds = event.toolResultEntryIds.filter(id => !receipts.has(id));
    return result;
  });
  pi.on("context", ({ messages }, ctx) => {
    if (!shell) return;
    const usage = ctx.getContextUsage();
    const size = usage?.tokens == null || usage.contextWindow <= 0 ? "pending" :
      `~${usage.tokens}/${usage.contextWindow} (${(usage.tokens / usage.contextWindow * 100).toFixed(1)}%)`;
    const ids = outputIds.length ? ` · outputs ${outputIds.join(", ")}` : "";
    // This last message exists for one request only. It never enters the saved session.
    return { messages: [...messages, {
      role: "custom" as const, customType: METER_STATUS, display: false, timestamp: Date.now(),
      content: `[Pi meter · turn ${turns + 1} · context ${size} · ${meterTotals()}${ids}]`,
    }] };
  });
  pi.on("tool_call", event => {
    if (!shell || event.toolName !== shell || !("command" in event.input) || typeof event.input.command !== "string") return;
    const command = event.input.command.trim();
    if (/^# pi-context\b/.test(command) && /[\r\n]/.test(command)) {
      return { block: true, reason: "A pi-context command must occupy a single line." };
    }
  });
  pi.on("tool_result", event => {
    if (shell && event.toolName === shell) return imageResult(event);
  });
  pi.on("session_before_compact", ({ reason }, ctx) => {
    if (reason !== "threshold" || !pi.getFlag("freehand")) return;
    // Pi may check thresholds before before_agent_start on a resumed session.
    if (!shell && !pi.getActiveTools().some(name => name === "bash" || name === "powershell")) return;
    const usage = ctx.getContextUsage();
    if (usage?.tokens != null && usage.tokens < usage.contextWindow) return { cancel: true };
  });

  pi.on("agent_start", (_event, ctx) => {
    run += 1;
    outputIds = [];
    startTokens = ctx.getContextUsage()?.tokens ?? undefined;
    requestedFocus = undefined;
  });

  pi.registerTool({
    name: "context_compaction",
    label: "Context compaction",
    description: "Check the context budget or request a focused compaction after the current reply finishes. Compaction is available in interactive Pi sessions at 60% context usage or above.",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("status"), Type.Literal("request")]),
      focus: Type.Optional(Type.String({ maxLength: 400, description: "Specific facts that the summary should preserve" })),
    }),
    async execute(_id, { action, focus }, _signal, _onUpdate, ctx) {
      const usage = ctx.getContextUsage();
      let message: string;

      if (usage?.tokens == null || usage.contextWindow <= 0) {
        message = "Context usage is not available yet.";
      } else {
        const fraction = usage.tokens / usage.contextWindow;
        const status = `Context: ${usage.tokens} / ${usage.contextWindow} tokens (${(fraction * 100).toFixed(1)}%).`;
        if (action === "status") {
          message = status;
        } else if (ctx.mode !== "tui") {
          message = `${status} Compaction requests require interactive Pi.`;
        } else if (fraction < MIN_REQUEST_USAGE) {
          message = `${status} Compaction requests become available at 60%.`;
        } else if (requestedFocus !== undefined) {
          message = `${status} A request is already queued for the end of this run.`;
        } else if (shouldWait()) {
          message = `${status} A compaction just ran or is in progress. Try after another completed run.`;
        } else {
          requestedFocus = focus?.trim() ?? "";
          message = `${status} Compaction queued for when this run has settled. Continue the current task.`;
        }
      }

      if (action === "status" && pi.getFlag("usage-meter")) message += `\n${meterTotals()}`;
      return { content: [{ type: "text", text: message }], details: undefined };
    },
  });

  pi.on("agent_settled", (event, ctx) => {
    const focus = requestedFocus;
    requestedFocus = undefined;
    if (shell) return;

    // Calling ctx.compact during a run aborts the active operation.
    if (ctx.mode !== "tui" || event.aborted || !ctx.isIdle() || ctx.hasPendingMessages()) return;

    const usage = ctx.getContextUsage();
    if (usage?.tokens == null || usage.contextWindow <= 0) return;

    const { tokens, contextWindow } = usage;
    const growth = startTokens === undefined ? 0 : Math.max(0, tokens - startTokens);
    recentGrowth = Math.max(growth, recentGrowth / 2);
    if (shouldWait()) return;

    const reserve = Math.min(contextWindow * MAX_RESERVE, Math.max(contextWindow * MIN_RESERVE, recentGrowth * 2));
    const requested = focus !== undefined && tokens >= contextWindow * MIN_REQUEST_USAGE;
    if (!requested && contextWindow - tokens > reserve) return;

    compacting = true;
    nextEligibleRun = run + 2;
    const customInstructions = focus ? `${SUMMARY_INSTRUCTIONS}\nAdditional focus: ${focus}` : SUMMARY_INSTRUCTIONS;
    notify(ctx, "Compacting context…", "info");
    ctx.compact({
      customInstructions,
      onComplete: () => {
        compacting = false;
        notify(ctx, "Context compacted.", "info");
      },
      onError: (error) => {
        compacting = false;
        notify(ctx, `Context compaction failed: ${error.message}`, "warning");
      },
    });
  });
}
