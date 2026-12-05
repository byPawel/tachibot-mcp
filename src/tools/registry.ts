/**
 * Central tool registry — the single place that decides WHICH tools are
 * registered with the MCP server, mirroring the EXACT registration that lived
 * inline in `server.ts` before Task 2.1 of the tool-standardization codemod.
 *
 * BEHAVIOR-PRESERVATION CONTRACT (hard requirement — zero behavior change):
 *   `getAllTools()` returns a flat, ordered list of tool definitions that the
 *   server must hand to `safeAddTool(...)`. It evaluates the SAME
 *   `is*Available()` availability guards, in the SAME order, with the SAME
 *   async dynamic-import timing that `server.ts` previously used. The emitted
 *   `tools/list` payload and the conditional registration across every API-key
 *   scenario are therefore identical to the pre-refactor server.
 *
 * WHAT THIS REGISTRY DOES NOT OWN (deliberately, to preserve behavior):
 *   - The inline tools defined as `safeAddTool({...})` literals in server.ts
 *     (`think`, `focus`, `nextThought`, `usage_stats`, `continue_focus`). They
 *     close over server-local singletons (orchestrator, focusToolService,
 *     focusExecutionService, collaborativeOrchestrator). Rather than thread all
 *     of those dependencies through the registry, server.ts passes them in via
 *     the `inlineTools` argument so they flow through the SAME single
 *     `for (const t of getAllTools(...)) safeAddTool(t)` loop, at the front of
 *     the order. Their definitions are unchanged.
 *   - `registerWorkflowTools(server)` registers directly onto the FastMCP
 *     server (NOT via safeAddTool / not as a `{name, parameters, execute}`
 *     definition we can return), so it stays an explicit call in server.ts in
 *     its original position. It is intentionally OUT of `getAllTools()`.
 *
 * Availability guards preserved here (same env-time semantics as before):
 *   - isPerplexityAvailable()  → Perplexity tools
 *   - isGrokAvailable()        → Grok tools
 *   - isOpenAIAvailable()      → OpenAI tools (getter also self-guards → [])
 *   - isGeminiAvailable()      → Gemini tool array + Jury tool
 *   - isOpenRouterAvailable()  → Qwen/QwQ/Kimi/MiniMax + planner tools
 *   - areAdvancedModesAvailable() → advanced-mode tools (unconditional `true`)
 *   - local_query, workflow validators, tachi tools, prompt-technique tools →
 *     unconditional (profile membership still enforced downstream by
 *     safeAddTool/isToolEnabled, exactly as before).
 */

import type { z } from "zod";

import { getAllPerplexityTools, isPerplexityAvailable } from "./perplexity-tools.js";
import { getAllGrokTools, isGrokAvailable } from "./grok-tools.js";
import { debugTriageTool } from "./debug-triage-tool.js";
import { grokSearchLiteTool } from "./grok-search-lite-tool.js";
import { isOpenAIAvailable, getAllOpenAITools } from "./openai-tools.js";
import { specWriterTool } from "./spec-writer-tool.js";
import { refinePromptTool } from "./refine-prompt-tool.js";
import {
  isGeminiAvailable,
  geminiBrainstormTool,
  geminiAnalyzeCodeTool,
} from "./gemini-tools.js";
import { isOpenRouterAvailable } from "./openrouter-tools.js";
import { isProviderLocked } from "../utils/api-keys.js";
import { canRunPanel } from "../config/roles.js";
import { getAllAdvancedTools, areAdvancedModesAvailable } from "./advanced-modes.js";
import { getTachiTools } from "./tachi-tool.js";
import { getDoctorTools } from "./doctor-tool.js";
import { getPromptTechniqueTools } from "./prompt-technique-tools.js";
import { validateWorkflowTool, validateWorkflowFileTool } from "./workflow-validator-tool.js";

/**
 * Structural shape every registered tool satisfies — identical to server.ts's
 * `MCPTool` and `factory/define-model-tool.ts`'s `ModelTool`. Kept permissive
 * (`parameters: z.ZodType<any>`, `execute: (...args: any) => Promise<any>`) so
 * the union of every provider's concrete tool type assigns without widening any
 * tool definition. We do NOT touch the tools — only collect them.
 */
export interface RegistryTool {
  name: string;
  description: string;
  parameters: z.ZodType<any>;
  execute: (...args: any[]) => Promise<any>;
}

/**
 * Returns the full, ordered union of tools to register via `safeAddTool`, with
 * the SAME availability conditions and async import timing the server used
 * inline. Async because several provider blocks (gemini extras + jury,
 * openrouter + planner, local) were previously loaded via dynamic `import()`
 * inside `initializeServer()`; that timing is preserved here.
 *
 * @param inlineTools server-local inline tools (think/focus/nextThought/...)
 *        that close over server singletons; injected so they share the single
 *        registration loop. Pass `[]` (or omit) to register only provider tools.
 */
export async function getAllTools(
  inlineTools: RegistryTool[] = [],
): Promise<RegistryTool[]> {
  const tools: RegistryTool[] = [];

  // 0) Inline server.ts tools first — preserves their original (earliest)
  //    registration position. (think, focus, nextThought, usage_stats,
  //    continue_focus.)
  tools.push(...inlineTools);

  // --- Synchronous provider blocks (mirrors server.ts top-level order) -------

  // 1) Perplexity (custom API). Guard identical to server.ts.
  // Provider lock (TACHI_PROVIDER_LOCK): only the OpenAI block has an Azure transport, so the
  // other provider blocks are skipped outright. Checked here rather than inside each
  // is*Available(), because those read their key into a module-level const at import time.
  const locked = isProviderLocked();

  if (!locked && isPerplexityAvailable()) {
    tools.push(...(getAllPerplexityTools() as unknown as RegistryTool[]));
  }

  // 2) Grok (custom API).
  if (!locked && isGrokAvailable()) {
    tools.push(...(getAllGrokTools() as unknown as RegistryTool[]));
    // debug_triage — ranked-hypothesis bug triage (Grok flagship) — gated on Grok.
    tools.push(debugTriageTool as unknown as RegistryTool);
    // grok_search_lite — cheap live search (grok-4-1-fast, ~10x cheaper) — gated on Grok.
    tools.push(grokSearchLiteTool as unknown as RegistryTool);
  }

  // 3) OpenAI (GPT-5 suite). NB: getAllOpenAITools() ALSO self-guards (returns
  //    [] when unavailable); the outer guard is kept to mirror server.ts 1:1.
  if (isOpenAIAvailable()) {
    tools.push(...(getAllOpenAITools() as unknown as RegistryTool[]));
    // spec_writer — request → reviewable spec artifact (GPT-5.5) — gated on OpenAI.
    tools.push(specWriterTool as unknown as RegistryTool);
    // refine_prompt — opt-in prompt improver (gpt-5.4-mini) — gated on OpenAI.
    tools.push(refinePromptTool as unknown as RegistryTool);
  }

  // --- Async-import provider blocks (mirrors initializeServer() order) -------

  // 4) Gemini-specific tools (only when Gemini is available). The async
  //    import timing matches the original `await import(...)` inside
  //    initializeServer().
  if (!locked && isGeminiAvailable()) {
    const { geminiAnalyzeTextTool, geminiJudgeTool, geminiSearchTool } =
      await import("./gemini-tools.js");
    const geminiTools = [
      geminiBrainstormTool, // Creative brainstorming
      geminiAnalyzeCodeTool, // Code analysis
      geminiAnalyzeTextTool, // Text analysis (sentiment, summary, etc.)
      geminiJudgeTool, // Multi-perspective evaluation & synthesis
      geminiSearchTool, // Web search with Google Search grounding
    ];
    tools.push(...(geminiTools as unknown as RegistryTool[]));
  }

  // Panel tools register by capability, not by a Gemini key: an effective judge (Gemini or
  // OpenAI, lock-aware) plus the panel's minimum participants (see canRunPanel, roles.ts).
  // Keys only, never the `judge` role value, so editing the role does not change this set.
  if (canRunPanel("jury").ok) {
    const { juryTool } = await import("./jury-tool.js");
    tools.push(juryTool as unknown as RegistryTool);
  }
  if (canRunPanel("diff_review").ok) {
    const { diffReviewTool } = await import("./diff-review-tool.js");
    tools.push(diffReviewTool as unknown as RegistryTool);
  }
  if (canRunPanel("plan_critique").ok) {
    const { planCritiqueTool } = await import("./plan-critique-tool.js");
    tools.push(planCritiqueTool as unknown as RegistryTool);
  }

  // 5) OpenRouter (Qwen/QwQ/Kimi/MiniMax/DeepSeek/GLM/StepFun) + planner
  //    tools — gated on OpenRouter.
  if (!locked && isOpenRouterAvailable()) {
    const {
      qwenCoderTool,
      qwenAlgoTool,
      qwqReasoningTool,
      qwenCompetitiveTool,
      kimiThinkingTool,
      kimiCodeTool,
      kimiDecomposeTool,
      kimiLongContextTool,
      qwenReasonTool,
      minimaxCodeTool,
      minimaxAgentTool,
      deepseekReasonTool,
      deepseekAlgoTool,
      glmReasonTool,
      stepfunReasonTool,
    } = await import("./openrouter-tools.js");

    tools.push(
      ...([
        qwenCoderTool,
        qwenAlgoTool,
        qwqReasoningTool, // Qwen3.8-27B — multi-perspective deliberation (cheap)
        qwenCompetitiveTool,
        kimiThinkingTool,
        kimiCodeTool, // SWE-focused code (Kimi K2.5 - 76.8% SWE-Bench)
        kimiDecomposeTool, // Task decomposition (Kimi K2.5 Agent Swarm)
        kimiLongContextTool, // Long-context analysis (Kimi K3 - 1M)
        qwenReasonTool, // Heavy reasoning (Qwen3-Max-Thinking >1T params)
        minimaxCodeTool, // MiniMax M3 - 1M ctx, agentic/coding
        minimaxAgentTool, // MiniMax M3 - agentic workflows
        deepseekReasonTool, // DeepSeek V4 Pro — frontier reasoning/math (open-weight)
        deepseekAlgoTool, // DeepSeek V4 Pro — algorithmic code review (top AIME/CodeElo)
        glmReasonTool, // Zhipu GLM-5.1 — agentic reasoning (SWE-Bench Pro leader)
        stepfunReasonTool, // StepFun Step 5 Preview — efficient reasoning
      ] as unknown as RegistryTool[]),
    );

    // Planner tools (multi-model council for plan creation/execution) — gated
    // on OpenRouter, as before.
    const { plannerMakerTool, plannerRunnerTool, listPlansTool } = await import(
      "./planner-tools.js"
    );
    tools.push(
      ...([plannerMakerTool, plannerRunnerTool, listPlansTool] as unknown as RegistryTool[]),
    );

    // testgen — routed test generation (Qwen3-Coder-Next) — gated on OpenRouter.
    const { testgenTool } = await import("./testgen-tool.js");
    tools.push(testgenTool as unknown as RegistryTool);

    // security_review — dedicated security audit (DeepSeek V4 Pro) — gated on OpenRouter.
    const { securityReviewTool } = await import("./security-review-tool.js");
    tools.push(securityReviewTool as unknown as RegistryTool);

    // blog_writer — researched long-form via Kimi — gated on OpenRouter.
    const { blogWriterTool } = await import("./blog-writer-tool.js");
    tools.push(blogWriterTool as unknown as RegistryTool);

    // jev_decide — typed decisions (TypeSafe Jev, System One endpoint) — gated on OpenRouter.
    const { jevDecideTool } = await import("./jev-tool.js");
    tools.push(jevDecideTool as unknown as RegistryTool);
  }

  // 6) Local-model tools (Ollama / LM Studio / llama.cpp / vLLM). Registered
  //    unconditionally; profile membership enforced downstream by
  //    safeAddTool/isToolEnabled. Dynamic import preserves original timing.
  //    getAllLocalTools() is used so tools added via `npm run add-tool` are
  //    automatically included without touching registry.ts (Task 2.3 fix).
  const { getAllLocalTools } = await import("./local-tools.js");
  tools.push(...(getAllLocalTools() as unknown as RegistryTool[]));

  // NOTE: registerWorkflowTools(server) is intentionally NOT here — it
  // registers directly onto the FastMCP server, not via safeAddTool. It stays
  // an explicit call in server.ts.

  // 7) Workflow validator tools (unconditional).
  tools.push(validateWorkflowTool as unknown as RegistryTool);
  tools.push(validateWorkflowFileTool as unknown as RegistryTool);

  // 8) Advanced-mode tools (Verifier, Challenger, Scout, ...). Guard preserved
  //    (areAdvancedModesAvailable() is unconditional `true` today).
  if (areAdvancedModesAvailable()) {
    tools.push(...(getAllAdvancedTools() as unknown as RegistryTool[]));
  }

  // 9) Tachi tools (smart auto-routing AI assistant) — unconditional.
  tools.push(...(getTachiTools() as unknown as RegistryTool[]));

  // 9b) Doctor tool (setup diagnostic) — unconditional, zero-cost, no API key.
  tools.push(...(getDoctorTools() as unknown as RegistryTool[]));

  // 10) Prompt-technique tools (transparent prompt engineering) — unconditional.
  tools.push(...(getPromptTechniqueTools() as unknown as RegistryTool[]));

  return tools;
}
