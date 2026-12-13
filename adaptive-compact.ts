import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Usage } from "@earendil-works/pi-ai";
import { Type } from "typebox";

const MIN_RESERVE = 0.10;
const MAX_RESERVE = 0.25;
const MIN_REQUEST_USAGE = 0.60;
const METER_STATUS = "pi-but-it-compacts/usage";
const MINIMAL_PROMPT = "You are a coding agent running in Pi. Work in the project directory with the tools provided. Choose how to investigate, make changes, and verify the result.";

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
    if (!pi.getFlag("usage-meter")) return;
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

  pi.on("before_agent_start", ({ systemPromptOptions }) => {
    if (!pi.getFlag("minimal-prompt") || systemPromptOptions.customPrompt != null || systemPromptOptions.forceSystemPrompt != null) return;

    const shell = systemPromptOptions.selectedTools.includes("powershell")
      ? " The powershell tool runs PowerShell, using Windows paths."
      : "";
    systemPromptOptions.customPrompt = MINIMAL_PROMPT + shell;
  });

  pi.on("session_start", (_event, ctx) => {
    resetMeasurements();
    meterStartedAt = performance.now();
    totalTokens = 0;
    promptTokens = 0;
    cachedTokens = 0;
    totalCost = 0;
    updateMeter(ctx);
  });
  pi.on("session_tree", resetMeasurements);
  pi.on("model_select", resetMeasurements);
  pi.on("session_compact", (event, ctx) => {
    resetMeasurements();
    nextEligibleRun = run + 2;
    updateMeter(ctx, event.compactionEntry.usage);
  });
  pi.on("turn_end", ({ message }, ctx) => {
    if (message.role === "assistant") updateMeter(ctx, message.usage);
  });

  pi.on("agent_start", (_event, ctx) => {
    run += 1;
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
