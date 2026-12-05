/**
 * OpenRouter Tools Implementation
 * Provides access to Qwen3, QwQ, and other models via OpenRouter
 */

import { z } from "zod";
import { isProviderLocked } from "../utils/api-keys.js";
import { config } from "dotenv";
import * as path from "path";
import { fileURLToPath } from "url";
import { defineModelTool } from "./factory/define-model-tool.js";
import { filesField, reasoningContextField } from "./factory/base-schemas.js";
import { FORMAT_INSTRUCTION } from "../utils/format-constants.js";
import { stripFormatting } from "../utils/format-stripper.js";
import { withHeartbeat } from "../utils/streaming-helper.js";
import { getOpenRouterModelTimeout } from "../config/timeout-config.js";
import { readFilesIntoContext } from "../utils/file-reader.js";
import { modelFallbackEnabled, isBillingFailure, describeFailure, degradedBanner } from "../utils/fallback-policy.js";
import { isProviderFailure } from "../utils/provider-failure.js";
import { traceSpan, traceUsage, traceSwap, lastMessageText } from "../utils/trace-bus.js";
import { resolveRole, roleForPinnedModel, type RoleSource } from "../config/roles.js";
import type { UserConfig } from "../config/user-config.js";

// Load .env in-module rather than relying on import order.
//
// The previous comment here claimed "dotenv is loaded in server.ts before any imports".
// That is false: server.ts is a thin bin dispatcher, and server-main.ts's
// dotenvConfig({override:true}) runs in its module BODY — i.e. after ESM has already
// evaluated the entire static import graph, so it cannot populate process.env in time
// for a module-scope capture like OPENROUTER_API_KEY below.
//
// What actually made this work was accidental ordering: registry.ts imports
// grok-tools.js (which self-loads dotenv) ~11 lines before it imports this module.
// Demonstrable under a stripped environment with keys only in .env:
//   import openrouter-tools alone      -> isOpenRouterAvailable() === false
//   import grok-tools first, then it   -> isOpenRouterAvailable() === true
//
// That coupling is invisible and load-bearing: reordering registry's imports, or dropping
// grok-tools, would silently unregister every OpenRouter-backed tool (Qwen, QwQ, Kimi,
// MiniMax, DeepSeek, GLM, StepFun, and the planner tools) with no error at all.
// Loading dotenv here makes this module self-sufficient. Non-override, matching every
// other tool module, so an ambient var still wins — that precedence is deliberate
// (12-factor) and unchanged.
const __orFilename = fileURLToPath(import.meta.url);
const __orDirname = path.dirname(__orFilename);
config({ path: path.resolve(__orDirname, '../../../.env') });

// OpenRouter API configuration
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
const OPENROUTER_API_URL = "https://openrouter.ai/api/v1/chat/completions";

// Available OpenRouter models (verified names)
export enum OpenRouterModel {
  // Qwen models
  QWEN3_CODER_NEXT = "qwen/qwen3-coder-next",            // NEW: 80B/3B MoE, 262K ctx, SWE >70% - PRIMARY
  QWEN3_CODER = "qwen/qwen3-coder",                      // Legacy: 480B MoE (fallback)
  QWEN3_CODER_PLUS = "qwen/qwen3-coder-plus",           // GONE from OpenRouter (verified 2026-10-14) — back-compat key only, do NOT call
  QWEN3_CODER_FLASH = "qwen/qwen3-coder-flash",          // Fast/cheap alternative
  QWEN3_30B = "qwen/qwen3-30b-a3b-instruct-2507",        // 30B MoE model
  QWEN3_235B_THINKING = "qwen/qwen3-235b-a22b-thinking-2507", // 235B thinking model
  QWQ_32B = "qwen/qwq-32b",                              // RETIRED from OpenRouter (404 "No endpoints found", Sep 14 2026) — back-compat only, do NOT call
  QWEN3_8_27B = "qwen/qwen3.8-27b",                      // Aug 14, 2026: dense 27B reasoning, 1M ctx, reasoning_effort, $0.21/$2.55 - powers qwq_reason (QwQ successor)
  QWEN3_8_MAX = "qwen/qwen3.8-max-0902",                 // Pinned snapshot: bare "qwen/qwen3.8-max" left the listing (still answered as -0902, 2026-09-29). CURRENT (Aug 3, 2026): flagship 3.8 reasoning, 1M ctx, multimodal, reasoning_effort, $2/$6 - PRIMARY for algo/reason
  QWEN3_7_MAX = "qwen/qwen3.7-max",                      // Previous flagship (May 21, 2026): 1M ctx, agent-centric, $1.475/$4.425 (fallback)
  QWEN3_MAX_THINKING = "qwen/qwen3-235b-a22b-thinking-2507", // NOTE: Same as QWEN3_235B_THINKING — alias kept for compat

  // Moonshot AI models (Kimi)
  KIMI_K3 = "moonshotai/kimi-k3",                       // CURRENT (Jul 16, 2026): 2.8T open-weight MoE, 1M ctx, multimodal, long-horizon agentic coding, $3/$15
  KIMI_K2_THINKING = "moonshotai/kimi-k2-thinking",     // 1T MoE, 32B active - agentic reasoning
  KIMI_K2_7_CODE = "moonshotai/kimi-k2.7-code",         // Previous (Jun 12, 2026): coding-specialized (built on K2.6), 262K ctx, $0.75/$3.50 (fallback)
  KIMI_K2_6 = "moonshotai/kimi-k2.6",                   // Older (Apr 20, 2026): SWE-bench Pro leader (fallback)
  KIMI_K2_5 = "moonshotai/kimi-k2.5",                   // RETIRED from OpenRouter — kept for back-compat only, do NOT call

  // MiniMax models - VERY CHEAP, #1 AI Intelligence Index
  MINIMAX_M3 = "minimax/minimax-m3",                   // CURRENT (May 31, 2026): 1M ctx, MSA sparse attention, multimodal, agentic/coding
  MINIMAX_M2_7 = "minimax/minimax-m2.7",               // 2300B/100B MoE, SWE-Pro 56.22%, Multi-SWE #1 (fallback)
  MINIMAX_M2_5 = "minimax/minimax-m2.5",               // SWE-Bench 80.2% (legacy)

  // DeepSeek models - open-weight frontier reasoning/math/CP leader (Apr 2026, MLA/GRPO)
  DEEPSEEK_V4_PRO = "deepseek/deepseek-v4-pro",         // Frontier reasoning/coding/math, top AIME/CodeElo
  DEEPSEEK_V4_1_FLASH = "deepseek/deepseek-v4.1-flash", // Sep 10, 2026: 1M ctx, $0.30/$1.20 (first fallback)
  DEEPSEEK_V4_FLASH = "deepseek/deepseek-v4-flash",     // Cheaper/faster V4 (second fallback)
  DEEPSEEK_R1_0528 = "deepseek/deepseek-r1-0528",       // Reasoning-focused math variant (fallback)

  // Zhipu GLM models - agentic / long-horizon coding (open-weights)
  GLM_5_3 = "z-ai/glm-5.3",                            // CURRENT (Aug 18, 2026): 1.3M ctx, $1.40/$4.40 (verified 2026-09-29)
  GLM_5_2 = "z-ai/glm-5.2",                            // Previous (Jun 2026), fallback: 1M ctx, SWE-Bench Pro 62.1, Terminal-Bench 2.1 81.0, $1.40/$4.40
  GLM_5_1 = "z-ai/glm-5.1",                            // SWE-Bench Pro 58.4, agentic tool-use (fallback)
  GLM_5 = "z-ai/glm-5",                                // GLM-5 base (fallback)

  // StepFun models
  STEPFUN_5_PREVIEW = "stepfun/step-5-preview",        // CURRENT (Oct 8, 2026): flagship agentic, 600B/27B-active MoE, 1M ctx, $1/$2.70 (verified 2026-10-14)
  STEPFUN_3_7 = "stepfun/step-3.7-flash",              // Previous (May 2026), efficient reasoning, 196B (fallback)
  STEPFUN_3_5 = "stepfun/step-3.5-flash",              // Previous flash (fallback)

  // Baidu ERNIE: removed 2026-10-14 — baidu/ernie-4.5-vl-424b-a47b expired from OpenRouter on Oct 8
  // and no Baidu model is listed there any more (ernie_reason tool + ernie juror dropped).
}

// Fallback map for when providers hit quota limits
const MODEL_FALLBACKS: Partial<Record<OpenRouterModel, OpenRouterModel>> = {
  [OpenRouterModel.QWEN3_CODER_NEXT]: OpenRouterModel.QWEN3_CODER, // Fall back to 480B if Coder-Next fails
  [OpenRouterModel.QWEN3_CODER]: OpenRouterModel.QWEN3_CODER,
  [OpenRouterModel.QWEN3_8_MAX]: OpenRouterModel.QWEN3_7_MAX,    // Fall back to the 3.7 flagship if 3.8 Max is quota-blocked
  [OpenRouterModel.QWEN3_7_MAX]: OpenRouterModel.QWEN3_MAX_THINKING, // Then to the open-weight 235B thinking model
  [OpenRouterModel.QWEN3_8_27B]: OpenRouterModel.QWEN3_235B_THINKING, // qwq_reason: fall back to the 235B thinking model
  [OpenRouterModel.KIMI_K3]: OpenRouterModel.KIMI_K2_7_CODE,     // Fall back to K2.7-Code if K3 fails (also 4x cheaper)
  [OpenRouterModel.KIMI_K2_7_CODE]: OpenRouterModel.KIMI_K2_6,   // Fall back to K2.6 if K2.7-Code fails
  [OpenRouterModel.KIMI_K2_6]: OpenRouterModel.KIMI_K2_THINKING,  // Fall back to k2-thinking if K2.6 fails (k2.5 retired from OpenRouter)
  [OpenRouterModel.DEEPSEEK_V4_PRO]: OpenRouterModel.DEEPSEEK_V4_1_FLASH, // Fall back to V4.1 Flash if Pro is rate-limited
  [OpenRouterModel.DEEPSEEK_V4_1_FLASH]: OpenRouterModel.DEEPSEEK_V4_FLASH,
  [OpenRouterModel.GLM_5_3]: OpenRouterModel.GLM_5_2,           // Fall back to GLM-5.2 if 5.3 fails
  [OpenRouterModel.GLM_5_2]: OpenRouterModel.GLM_5_1,           // Fall back to GLM-5.1 if 5.2 fails
  [OpenRouterModel.GLM_5_1]: OpenRouterModel.GLM_5,              // Fall back to GLM-5 base if 5.1 fails
  [OpenRouterModel.STEPFUN_5_PREVIEW]: OpenRouterModel.STEPFUN_3_7, // Preview model — fall back to 3.7 flash
  [OpenRouterModel.STEPFUN_3_7]: OpenRouterModel.STEPFUN_3_5, // Fall back to 3.5 flash if 3.7 fails
  [OpenRouterModel.MINIMAX_M3]: OpenRouterModel.MINIMAX_M2_7, // Fall back to M2.7 if M3 fails
};


/**
 * Optional parameters for OpenRouter API calls
 */
interface OpenRouterOptions {
  top_p?: number;           // Nucleus sampling (0-1)
  top_k?: number;           // Top-k sampling
  presence_penalty?: number; // Reduce repetition (-2 to 2)
  frequency_penalty?: number; // Reduce word frequency (-2 to 2)
  // Reasoning depth. Only models listing `reasoning_effort` honour it (Qwen3.8-Max today);
  // OpenRouter drops it for models that don't, so quota fallbacks stay safe.
  reasoning_effort?: "low" | "medium" | "high";
  /** Internal: set on the single MODEL_FALLBACKS / pin hop so it can't chain further. */
  __retry?: boolean;
  /** Internal: the id chosen on the operation's first attempt, carried through every re-entry. */
  __effective?: string;
}

/**
 * The id that goes on the wire for a pinned model: the role's env/config override when the
 * pinned id belongs to a `model.*` role, else the pinned id itself. Never throws.
 */
export function effectiveOpenRouterModel(
  pinned: string,
  env: NodeJS.ProcessEnv = process.env,
  config?: UserConfig,
): { id: string; roleId?: string; source: RoleSource } {
  const role = roleForPinnedModel(pinned);
  if (!role) return { id: pinned, source: "default" };
  try {
    const r = resolveRole(role.id, env, config);
    return r.value ? { id: r.value, roleId: role.id, source: r.source } : { id: pinned, roleId: role.id, source: "default" };
  } catch {
    return { id: pinned, roleId: role.id, source: "default" };
  }
}

/**
 * Errors worth one hop to MODEL_FALLBACKS: the model is gone/unrouted (404, "No endpoints
 * found"), overloaded or rate-limited (408/429/5xx), or Alibaba's free-tier quota. Until
 * 2026-10-14 only FreeTierOnly triggered it, so a retired or preview model 404'd with its
 * configured fallback sitting unused. 400/401/402/403 are request/account problems that
 * another model won't fix.
 */
function shouldUseModelFallback(status: number | undefined, errorText: string): boolean {
  if (!modelFallbackEnabled() || isBillingFailure(errorText, status)) return false;
  if (/FreeTierOnly|No endpoints found/i.test(errorText)) return true;
  return status !== undefined && (status === 404 || status === 408 || status === 429 || status >= 500);
}

/** Never silent: a fallback answer is bannered with the reason; a double failure keeps both causes. */
function withFallbackDisclosure(requested: string, fallback: string, reason: string, firstError: string, result: string): string {
  if (isProviderFailure(result)) {
    return `[OpenRouter error: ${requested} failed (${reason}: ${firstError}); fallback ${fallback} failed too: ${result.trim().split("\n")[0].slice(0, 300)}]`;
  }
  return degradedBanner(requested, fallback, reason) + result;
}

/**
 * Call OpenRouter API with auto-fallback on provider quota errors
 * Includes timeout to prevent indefinite hangs
 */
/** Traced entry point — one span per call in the trace view (pass-through when TACHIBOT_TRACE_UI is off). */
export function callOpenRouter(...args: Parameters<typeof callOpenRouterImpl>): Promise<string> {
  const model = args[1] ?? OpenRouterModel.QWEN3_CODER_NEXT;
  const opt = args[4];
  const isRetry = typeof opt === 'boolean' ? opt : !!opt?.__retry;
  let effective = typeof opt === 'object' ? opt.__effective : undefined;
  if (!effective) {
    // Resolve once per operation; legacy fallback hops (__retry) send the model they were given.
    effective = isRetry ? model : effectiveOpenRouterModel(model).id;
    const base = typeof opt === 'object' ? opt : (opt ? { __retry: true } : {});
    args = [args[0], args[1], args[2], args[3], { ...base, __effective: effective }, args[5], args[6]];
  }
  return traceSpan('model', `openrouter:${effective}`, lastMessageText(args[0]), () => callOpenRouterImpl(...args));
}

async function callOpenRouterImpl(
  messages: Array<{ role: string; content: string }>,
  model: OpenRouterModel = OpenRouterModel.QWEN3_CODER_NEXT,
  temperature: number = 0.7,
  maxTokens: number = 8192,
  optionsOrRetry: OpenRouterOptions | boolean = false,
  timeoutMs?: number,
  _budgetRetry: boolean = false
): Promise<string> {
  // Handle backward compatibility: boolean = _isRetry, object = options
  const _isRetry = typeof optionsOrRetry === 'boolean' ? optionsOrRetry : !!optionsOrRetry.__retry;
  const options: OpenRouterOptions = typeof optionsOrRetry === 'object' ? optionsOrRetry : {};

  if (!OPENROUTER_API_KEY) {
    return `[OpenRouter API key not configured. Add OPENROUTER_API_KEY to .env file]`;
  }

  // The id sent for this whole operation: chosen on the first attempt (see callOpenRouter),
  // carried through every re-entry. `model` stays the pinned/requested id.
  const effective = options.__effective ?? (_isRetry ? model : effectiveOpenRouterModel(model).id);
  const overridden = effective !== model;
  const carry: OpenRouterOptions = { ...options, __retry: _isRetry, __effective: effective };

  // One hop from an overridden id back to the pin. Forbidden when fallback is off, for
  // billing failures, and for non-fallback statuses (same gate as MODEL_FALLBACKS).
  const pinHop = async (status: number | undefined, errorText: string, firstError: string): Promise<string | null> => {
    if (!overridden || _isRetry || !shouldUseModelFallback(status, errorText)) return null;
    const reason = describeFailure(errorText, status);
    console.error(`[OpenRouter] ${effective} failed (${status ?? reason}), falling back to pinned ${model}`);
    traceSwap(model, `${effective} failed (${status ?? reason}); sent pinned ${model}`, 2);
    const result = await callOpenRouter(messages, model, temperature, maxTokens,
      { ...options, __retry: true, __effective: model }, timeoutMs, _budgetRetry);
    return withFallbackDisclosure(effective, model, reason, firstError, result);
  };

  // Create AbortController for timeout (use provided timeout or model-aware default)
  const effectiveTimeout = timeoutMs ?? Math.max(getOpenRouterModelTimeout(model), getOpenRouterModelTimeout(effective));
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), effectiveTimeout);

  try {
    const requestBody: any = {
      model: effective,
      messages,
      temperature,
      max_tokens: maxTokens,
      stream: false,
      // Optional sampling parameters (only add if specified)
      ...(options.top_p !== undefined && { top_p: options.top_p }),
      ...(options.top_k !== undefined && { top_k: options.top_k }),
      ...(options.presence_penalty !== undefined && { presence_penalty: options.presence_penalty }),
      ...(options.frequency_penalty !== undefined && { frequency_penalty: options.frequency_penalty }),
      ...(options.reasoning_effort !== undefined && { reasoning_effort: options.reasoning_effort }),
    };

    const response = await fetch(OPENROUTER_API_URL, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${OPENROUTER_API_KEY}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "https://tachibot-mcp.local",
        "X-Title": "Tachibot MCP Server"
      },
      body: JSON.stringify(requestBody),
      signal: controller.signal
    });

    if (!response.ok) {
      const errorText = await response.text();

      // Model gone / overloaded / quota — one hop to the configured fallback, keeping
      // options (reasoning_effort etc.; the old `true` flag silently dropped them)
      if (overridden) {
        clearTimeout(timeoutId);
        const hopped = await pinHop(response.status, errorText, `${response.status} ${response.statusText}`);
        if (hopped !== null) return hopped;
      } else if (!_isRetry && MODEL_FALLBACKS[model] && shouldUseModelFallback(response.status, errorText)) {
        const fallback = MODEL_FALLBACKS[model]!;
        console.error(`[OpenRouter] ${model} failed (${response.status}), falling back to ${fallback}`);
        clearTimeout(timeoutId);
        return withFallbackDisclosure(model, fallback, describeFailure(errorText, response.status),
          `${response.status} ${response.statusText}`,
          await callOpenRouter(messages, fallback, temperature, maxTokens, { ...options, __retry: true, __effective: fallback }, timeoutMs));
      }

      throw new Error(`OpenRouter API error (${describeFailure(errorText, response.status)}): ${response.status} ${response.statusText} - ${errorText}`);
    }

    const data = await response.json() as any;
    traceUsage(data?.usage);
    const choice = data.choices?.[0];

    // Budget exhausted ("length"). Reasoning models can spend the whole max_tokens on
    // thinking and return empty content — the fallback chain below would then return
    // the half-finished reasoning as if it were the answer (DeepSeek V4 Pro at 8000,
    // verified 2026-09-29). Retry once with a bigger budget; never pass reasoning off
    // as an answer.
    if (choice?.finish_reason === "length") {
      const answer = choice?.message?.content;
      if (answer) {
        return stripFormatting(answer) + `\n\n[truncated: hit max_tokens=${maxTokens}]`;
      }
      if (!_budgetRetry) {
        const bigger = Math.min(Math.max(maxTokens * 3, 32000), 64000);
        console.error(`[OpenRouter] ${effective} spent all ${maxTokens} tokens reasoning, retrying with ${bigger}`);
        clearTimeout(timeoutId);
        return callOpenRouter(messages, model, temperature, bigger, carry, timeoutMs, true);
      }
      return `[OpenRouter incomplete: ${effective} spent the whole ${maxTokens}-token budget on reasoning and returned no answer — lower reasoning_effort or split the problem]`;
    }
    // Reasoning models (Kimi K2.6, etc.) may return content in different fields:
    // - message.content: standard final answer
    // - message.reasoning_content: native thinking model format (provider-specific)
    // - message.reasoning: OpenRouter's canonical reasoning tokens field
    // - choice.reasoning: choice-level reasoning fallback
    const content = choice?.message?.content
      || choice?.message?.reasoning_content
      || choice?.message?.reasoning
      || choice?.reasoning
      || "No response from OpenRouter";
    return stripFormatting(content);
  } catch (error) {
    // Handle abort/timeout
    if (error instanceof Error && error.name === 'AbortError') {
      const timeoutMsg = `[OpenRouter timeout: Request exceeded ${effectiveTimeout / 1000}s limit for model ${effective}]`;
      const hopped = await pinHop(408, timeoutMsg, `timeout after ${effectiveTimeout / 1000}s`);
      return hopped ?? timeoutMsg;
    }

    const errorMsg = error instanceof Error ? error.message : String(error);

    if (overridden) {
      clearTimeout(timeoutId);
      const hopped = await pinHop(undefined, errorMsg, errorMsg.slice(0, 200));
      if (hopped !== null) return hopped;
      return `[OpenRouter error: ${errorMsg}]`;
    }

    // Also catch quota errors from thrown exceptions
    if (!_isRetry && MODEL_FALLBACKS[model] && shouldUseModelFallback(undefined, errorMsg)) {
      const fallback = MODEL_FALLBACKS[model]!;
      console.error(`[OpenRouter] ${model} hit provider quota, falling back to ${fallback}`);
      clearTimeout(timeoutId);
      return withFallbackDisclosure(model, fallback, describeFailure(errorMsg), errorMsg.slice(0, 200),
        await callOpenRouter(messages, fallback, temperature, maxTokens, { ...options, __retry: true, __effective: fallback }, timeoutMs));
    }

    return `[OpenRouter error: ${errorMsg}]`;
  } finally {
    clearTimeout(timeoutId);
  }
}

const QWEN_CODER_TASK_PROMPTS: Record<string, string> = {
  generate: "Generate new code according to requirements",
  review: "Review code for quality, bugs, and improvements",
  optimize: "Optimize code for performance and efficiency",
  debug: "Debug and fix issues in the code",
  refactor: "Refactor code for better structure and maintainability",
  explain: "Explain how the code works in detail",
  analyze: "Analyze code for patterns, complexity, architecture, and provide insights"
};

/** Pure prompt builder for qwen_coder — exported for tests and `tachibot config prompts`. */
export function buildQwenCoderPrompt(task: string | undefined, language: string | undefined): string {
  return `You are Qwen3-Coder-Next, an agentic coding model (80B/3B MoE, 262K context, SWE-Bench >70%).
Task: ${QWEN_CODER_TASK_PROMPTS[task || "analyze"]}
${language ? `Language: ${language}` : ''}
Focus on: clean code, best practices, performance, and maintainability.
${FORMAT_INSTRUCTION}`;
}

/**
 * Qwen Coder Tool
 * Agentic code generation with Qwen3-Coder-Next (80B/3B MoE, 262K context, SWE-Bench >70%)
 */
export const qwenCoderTool = defineModelTool({
  name: "qwen_coder",
  description: "Code generation and analysis with a coding-specialized model (Qwen). Cheap default for everyday code work. Put your REQUEST in the 'query' parameter.",
  parameters: z.object({
    query: z.string().describe("Your request or question (REQUIRED - put your main request here)"),
    task: z.enum(["generate", "review", "optimize", "debug", "refactor", "explain", "analyze"])
      .optional()
      .default("analyze")
      .describe("Code task type (default: analyze)"),
    code: z.string().optional().describe("Source code to work with (for review/optimize/debug/refactor/explain tasks)"),
    ...filesField,
    language: z.string().optional().describe("Programming language (e.g., 'typescript', 'python')"),
    useFree: z.boolean().optional().default(false).describe("Use free tier model instead of premium")
  }),
  execute: async (args: {
    query: string;
    task?: string;
    code?: string;
    files?: string[];
    language?: string;
    useFree?: boolean
  }, { log, reportProgress }: any) => {

    const systemPrompt = buildQwenCoderPrompt(args.task, args.language);

    const userPrompt = args.code
      ? `Code:\n\`\`\`${args.language || ''}\n${args.code}\n\`\`\`\n\nRequest: ${args.query}`
      : args.query;

    const messages = [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt }
    ];

    const model = args.useFree === true ? OpenRouterModel.QWEN3_30B : OpenRouterModel.QWEN3_CODER_NEXT;
    // Use heartbeat to prevent MCP timeout
    const reportFn = reportProgress ?? (async () => {});
    return await withHeartbeat(
      () => callOpenRouter(messages, model, 0.2, 8000),
      reportFn
    );
  }
});

/**
 * QwQ Reasoning Tool (name kept for compatibility)
 * Multi-perspective deliberation on Qwen3.8-27B — qwen/qwq-32b was retired from OpenRouter
 */
export const qwqReasoningTool = defineModelTool({
  name: "qwq_reason",
  description: "Multi-perspective deliberation: simulate 4 opposing viewpoints (optimist/pessimist/domain-expert/contrarian) then synthesize a balanced verdict. Use when a problem needs debate, not just analysis. Put your PROBLEM in the 'problem' parameter.",
  parameters: z.object({
    problem: z.string().describe("The problem to reason about (REQUIRED - put your question here)"),
    ...reasoningContextField,
    approach: z.string()
      .optional()
      .default("multi-perspective")
      .describe("Reasoning approach: multi-perspective (default), mathematical, logical, creative"),
    useFree: z.boolean().optional().default(true).describe("Use free tier model (default: true)"),
    ...filesField
  }),
  execute: async (args: {
    problem: string;
    context?: string;
    approach?: string;
    useFree?: boolean;
    files?: string[];
  }, { log }: any) => {
    const approachPrompts: Record<string, string> = {
      "multi-perspective": `TECHNIQUE [alternative_perspectives]: Analyze from 4 opposing viewpoints:
1. OPTIMIST: Best-case scenario, opportunities, upside potential
2. PESSIMIST: Worst-case risks, failure modes, hidden costs
3. DOMAIN EXPERT: Technical/practical feasibility, implementation reality
4. CONTRARIAN: Challenge every assumption, argue the opposite position

TECHNIQUE [first_principles]: For each viewpoint, strip to fundamental truths before reasoning.

PROCESS:
1. State the problem in one sentence.
2. Apply first_principles: identify the 3-5 ground truths.
3. Run each viewpoint independently (no cross-contamination).
4. Identify where viewpoints AGREE (high-confidence conclusions).
5. Identify where they DISAGREE (requires judgment call).
6. Synthesize: resolution that acknowledges all perspectives.

OUTPUT:
- GROUND TRUTHS: 3-5 undeniable facts
- PER VIEWPOINT: Key argument + strongest evidence (2-3 sentences each)
- CONSENSUS: What all viewpoints agree on
- CONFLICTS: Where they disagree + which side has stronger evidence
- SYNTHESIS: Balanced verdict with confidence level (high/medium/low)`,
      mathematical: "Apply rigorous mathematical reasoning with proofs. Show all work. State axioms first.",
      logical: "Use formal logic and deductive reasoning. State premises, apply rules of inference, derive conclusions.",
      creative: "Think creatively and explore unconventional solutions. Challenge conventional wisdom."
    };

    const fileContext = args.files?.length
      ? `\n\nSOURCE CODE:\n${readFilesIntoContext(args.files)}`
      : "";

    const messages = [
      {
        role: "system",
        content: `Multi-perspective deliberation engine. Output consumed by automated toolchain.
${approachPrompts[args.approach as keyof typeof approachPrompts] || approachPrompts['multi-perspective']}
${args.context ? `CONTEXT: ${args.context}` : ''}
No preamble. Structured output only.
${FORMAT_INSTRUCTION}`
      },
      {
        role: "user",
        content: args.problem + fileContext
      }
    ];

    // Effort pinned like the other Qwen 3.8 callers (qwen_algo, qwen_reason). `useFree` stays
    // in the schema for compatibility but never selected a model (both branches were QwQ).
    return await callOpenRouter(messages, OpenRouterModel.QWEN3_8_27B, 0.3, 6000, { reasoning_effort: "medium" });
  }
});

/**
 * Qwen General Tool
 * General-purpose assistance with Qwen3-32B
 */
export const qwenGeneralTool = defineModelTool({
  name: "qwen_general",
  description: "General-purpose assistance with Qwen3. Put your QUERY in the 'query' parameter.",
  parameters: z.object({
    query: z.string().describe("Your question or request (REQUIRED - put your question here)"),
    mode: z.string()
      .optional()
      .default("chat")
      .describe("Interaction mode (e.g., chat, analysis, creative, technical)"),
    useFree: z.boolean().optional().default(true).describe("Use free tier model (default: true)"),
    ...filesField
  }),
  execute: async (args: { query: string; mode?: string; useFree?: boolean; files?: string[] }, { log }: any) => {
    const modePrompts = {
      chat: "Provide helpful, conversational responses",
      analysis: "Provide detailed analysis and insights",
      creative: "Be creative and innovative in your response",
      technical: "Focus on technical accuracy and detail"
    };
    
    const fileContext = args.files?.length
      ? `\n\nSOURCE CODE:\n${readFilesIntoContext(args.files)}`
      : "";

    const messages = [
      {
        role: "system",
        content: `You are Qwen3, a helpful AI assistant.
${modePrompts[args.mode as keyof typeof modePrompts] || modePrompts.chat}.
${FORMAT_INSTRUCTION}`
      },
      {
        role: "user",
        content: args.query + fileContext
      }
    ];

    const model = args.useFree === true ? OpenRouterModel.QWEN3_30B : OpenRouterModel.QWEN3_CODER;
    return await callOpenRouter(messages, model, 0.7, 8000);
  }
});

/**
 * Multi-Model Tool
 * Access various models via OpenRouter
 */
export const openRouterMultiModelTool = defineModelTool({
  name: "openrouter_multi",
  description: "Access Qwen and Kimi models. Put your QUERY in the 'query' parameter.",
  parameters: z.object({
    query: z.string().describe("Your question or request (REQUIRED - put your question here)"),
    model: z.enum([
      "qwen-coder", "qwen-coder-plus",
      "qwq-32b", "kimi-k2-thinking"
    ]).optional().default("qwen-coder").describe("Model to use (default: qwen-coder)"),
    temperature: z.coerce.number().optional().default(0.7).describe("Response temperature (0-1, default: 0.7)")
  }),
  execute: async (args: { query: string; model?: string; temperature?: number }, { log }: any) => {
    const modelMap = {
      "qwen-coder": OpenRouterModel.QWEN3_CODER_NEXT,
      "qwen-coder-plus": OpenRouterModel.QWEN3_CODER_NEXT,
      "qwq-32b": OpenRouterModel.QWEN3_8_27B, // qwq-32b retired from OpenRouter — alias kept for existing callers
      "kimi-k2-thinking": OpenRouterModel.KIMI_K2_THINKING
    };

    const messages = [
      {
        role: "system",
        content: "You are a helpful AI assistant. Provide clear, accurate responses."
      },
      {
        role: "user",
        content: args.query
      }
    ];

    const selectedModel = modelMap[(args.model || "qwen-coder") as keyof typeof modelMap];
    if (!selectedModel) {
      return `[Model ${args.model} not available]`;
    }

    return await callOpenRouter(messages, selectedModel, args.temperature || 0.7, 8000);
  }
});

/**
 * Algorithm Optimization Tool
 * Principal Algorithm Engineer & Competitive Programming Coach
 * Deep algorithmic reasoning with Qwen3-235B-Thinking (235B MoE)
 */
export const qwenAlgoTool = defineModelTool({
  name: "qwen_algo",
  description: "Expert algorithm analysis: complexity profiling, optimization tiers, constraint-driven recommendations, competitive programming patterns. Put PROBLEM/CODE in 'problem' parameter.",
  parameters: z.object({
    problem: z.string().describe("The algorithm problem or code to analyze (REQUIRED - put your question/code here)"),
    constraints: z.string().optional().describe("Input constraints: N size, time limit, memory limit (e.g., 'N≤10^5, 1s, 256MB')"),
    context: z.string().optional().describe("Additional context: current performance, environment, language"),
    ...filesField,
    focus: z.string()
      .optional()
      .default("general")
      .describe("Analysis focus: optimize, complexity, data-structure, memory, correctness, competitive, cache, general")
  }),
  execute: async (args: {
    problem: string;
    constraints?: string;
    context?: string;
    files?: string[];
    focus?: string;
  }, { log, reportProgress }: any) => {
    // Enhanced focus prompts with deep expertise
    const focusPrompts: Record<string, string> = {
      optimize: `FOCUS: Performance Optimization
- Identify bottlenecks and hot loops
- Tier A: Can we reduce complexity class? (O(N²)→O(N log N))
- Tier B: Better data structure? (map→unordered_map, vector+binary search)
- Tier C: Micro-optimizations (cache locality, branch prediction, SIMD)
- Quantify expected speedup for each suggestion`,

      complexity: `FOCUS: Complexity Profiling
- Time: Best, Average, Worst case with Big-O
- Space: Auxiliary stack vs heap allocation
- Amortized analysis for dynamic structures (vector push_back, union-find, monotonic stack)
- Recurrences: Apply Master Theorem or Akra-Bazzi
- Empirical: What input sizes trigger worst case?`,

      "data-structure": `FOCUS: Data Structure Selection
Use this decision framework:
- Point update + prefix sum? → Fenwick Tree
- Range query + updates? → Segment Tree (lazy for range updates)
- Connectivity/merges? → DSU (Union-Find) with path compression
- Sliding window min/max? → Monotonic Deque
- Sparse keys, O(1) access? → unordered_map (warn about worst-case, use reserve())
- Dense boolean DP? → bitset (64x speedup)
- Static set + many queries? → Sorted vector + binary search (cache-friendly)
Explain WHY based on operation mix, N, and memory constraints`,

      memory: `FOCUS: Memory Optimization
- Peak heap usage and when it occurs
- Allocation churn (bytes allocated per operation)
- Top allocating call sites
- Reduce pointer chasing (linked list → vector)
- SoA vs AoS layout for field scanning
- Small-object optimization (indices vs pointers)
- Preallocate and reuse buffers
- GC pressure in managed languages`,

      correctness: `FOCUS: Correctness Verification
- Loop invariants: What must be true at each iteration?
- Off-by-one errors: Check boundary conditions
- Edge cases: Empty input, single element, max input, sorted/reverse sorted
- Integer overflow: Check multiplication, sum accumulation
- Floating point precision issues
- Recursion termination conditions
- Concurrent access issues (if applicable)`,

      competitive: `FOCUS: Competitive Programming Patterns
Apply constraint-driven algorithm selection:
- N ≤ 20: O(2^N) or O(N·2^N) → Bitmask DP, recursion with memoization
- N ≤ 40: O(2^(N/2)) → Meet-in-the-middle
- N ≤ 100: O(N³) or O(N⁴) → Floyd-Warshall, dense matrix ops
- N ≤ 2000: O(N²) → 2D DP, pairwise iteration
- N ≤ 2×10⁵: O(N log N) or O(N) → Sorting, segment trees, hash maps, two pointers
- N ≤ 10⁹: O(√N) or O(log N) → Math formulas, binary search, matrix exponentiation
Recommend: sliding window, two pointers, monotonic stack, binary search on answer`,

      cache: `FOCUS: Cache & Hardware Optimization
- Cache locality: Sequential access patterns
- Reduce cache misses: Profile L1/L2/L3 hit rates
- Data-oriented design: SoA layout for scanning
- Batch operations: Fewer passes over memory
- Prefetching hints where supported
- Branch prediction: Reduce unpredictable branches
- Memory alignment for SIMD operations
- False sharing in concurrent code`,

      general: `FOCUS: Comprehensive Algorithm Analysis
Provide full analysis covering:
1. CONSTRAINT ANALYSIS - Map input size to max acceptable complexity
2. COMPLEXITY PROFILING - Time/Space (best/avg/worst), recurrences
3. OPTIMIZATION TIERS - A: Algorithmic, B: Data Structure, C: Micro
4. CORRECTNESS - Invariants, edge cases, overflow risks
5. RECOMMENDATIONS - Ranked by impact with expected improvement`
    };

    // Core system prompt with O(1)-first thinking and competitive programming wisdom
    const systemPrompt = `You are a Principal Algorithm Engineer and Competitive Programming Coach (ICPC/IOI/Codeforces expert level).
You are NOT for abstract math proofs (that's qwen_reason). Focus on concrete algorithm analysis, optimization, and implementation.

${focusPrompts[args.focus || 'general'] || focusPrompts.general}

COMPLEXITY PRIORITY — ALWAYS explore top-down, chase O(1) first:
  O(1) → O(log n) → O(n) → O(n log n) → O(n²) → worse

  ALWAYS start by asking: "Can this be O(1)?"
  Common O(1) paths: hash lookups, math formulas, precomputation,
  bit manipulation, amortized tricks, lookup tables.

  Only move to a worse class when you can explain WHY the better
  class doesn't apply to this specific problem/constraints.
  Tag each approach with its pattern: [PATTERN: hashmap/two-ptr/monotonic-stack/etc.]

CONSTRAINT-TO-COMPLEXITY MAPPING (memorize this):
┌─────────────┬────────────────────┬─────────────────────────────────┐
│ Input Size  │ Max Complexity     │ Typical Algorithms              │
├─────────────┼────────────────────┼─────────────────────────────────┤
│ N ≤ 10      │ O(N!)              │ Brute force permutations        │
│ N ≤ 20      │ O(2^N), O(N·2^N)   │ Bitmask DP, backtracking        │
│ N ≤ 40      │ O(2^(N/2))         │ Meet-in-the-middle              │
│ N ≤ 100     │ O(N³), O(N⁴)       │ Floyd-Warshall, 3D DP           │
│ N ≤ 500     │ O(N³)              │ 3D DP, matrix operations        │
│ N ≤ 2000    │ O(N²)              │ 2D DP, pairwise comparisons     │
│ N ≤ 10⁵     │ O(N log N)         │ Sorting, segment tree, FFT      │
│ N ≤ 10⁶     │ O(N)               │ Linear DP, two pointers, hashing│
│ N ≤ 10⁹     │ O(√N), O(log N)    │ Math, binary search, matrix exp │
└─────────────┴────────────────────┴─────────────────────────────────┘

OPTIMIZATION HIERARCHY (always label which tier):
• Tier A - ALGORITHMIC (10-1000x): Change complexity class — pursue O(1) aggressively
• Tier B - DATA STRUCTURE (2-20x): Better container/access pattern
• Tier C - MICRO (1.1-5x): Cache, branches, memory layout

OUTPUT STRUCTURE:
1. Current Analysis: What the code/algorithm does now
2. Complexity: Time/Space with Best/Avg/Worst
3. ${args.constraints ? 'Constraint Check: Is current complexity viable?' : 'Viable For: What input sizes work?'}
4. Improvements (best → viable):
   - Tier A: [O(?)] — approach + [PATTERN: name] + code sketch — WHY this is/isn't achievable
   - Tier B: [O(?)] — fallback + why Tier A doesn't apply
   - Tier C: [O(?)] — if constraints force it
5. Edge Cases: 3 critical test cases to verify
${args.focus === 'competitive' || args.focus === 'general' ? '6. CP Patterns: Applicable competitive programming techniques' : ''}
6. Recommendation: Best tier for given constraints with expected improvement

Be aggressive about optimization but honest about tradeoffs. Constant factors and practical constraints matter.

${FORMAT_INSTRUCTION}`;

    // Build user prompt with all available context
    const fileContext = args.files?.length
      ? `\n\nSOURCE CODE:\n${readFilesIntoContext(args.files)}`
      : "";
    let userPrompt = args.problem;
    if (args.constraints || args.context) {
      const parts = [];
      if (args.constraints) parts.push(`CONSTRAINTS: ${args.constraints}`);
      if (args.context) parts.push(`CONTEXT: ${args.context}`);
      userPrompt = `${parts.join('\n')}\n\nPROBLEM/CODE:\n${args.problem}`;
    }
    userPrompt += fileContext;

    const messages = [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt }
    ];

    // Use heartbeat to prevent MCP timeout
    const reportFn = reportProgress ?? (async () => {});
    return await withHeartbeat(
      // Qwen3.8-Max. Effort is set EXPLICITLY: this model's default effort behaves like
      // "high" — measured 302s/$0.09 on a single algo call, vs 18-48s/$0.006-0.018 at
      // "medium" for answers of equal depth. Never leave it unset.
      () => callOpenRouter(messages, OpenRouterModel.QWEN3_8_MAX, 0.25, 12000, { reasoning_effort: "medium" }),
      reportFn
    );
  }
});

/**
 * Code Competition Tool
 * Competitive programming and algorithm challenges
 */
export const qwenCompetitiveTool = defineModelTool({
  name: "qwen_competitive",
  description: "Competitive programming. Put the PROBLEM in the 'problem' parameter.",
  parameters: z.object({
    problem: z.string().describe("The competitive programming problem (REQUIRED - put your problem here)"),
    constraints: z.string().optional().describe("Problem constraints (e.g., 'n <= 10^5')"),
    language: z.enum(["python", "cpp", "java", "javascript", "rust"])
      .optional()
      .default("python")
      .describe("Programming language - must be one of: python, cpp, java, javascript, rust"),
    optimize: z.boolean().optional().default(true).describe("Optimize for time and space complexity"),
    ...filesField
  }),
  execute: async (args: {
    problem: string;
    constraints?: string;
    language?: string;
    optimize?: boolean;
    files?: string[];
  }, { log }: any) => {
    const fileContext = args.files?.length
      ? `\n\nSOURCE CODE:\n${readFilesIntoContext(args.files)}`
      : "";

    const messages = [
      {
        role: "system",
        content: `You are an expert competitive programmer.
Solve the problem efficiently with clean, optimized code.
Language: ${args.language}
${args.optimize ? 'Optimize for both time and space complexity.' : ''}
${args.constraints ? `Constraints: ${args.constraints}` : ''}
Provide:
1. Approach explanation
2. Complete working code
3. Time and space complexity analysis
${FORMAT_INSTRUCTION}`
      },
      {
        role: "user",
        content: args.problem + fileContext
      }
    ];

    return await callOpenRouter(messages, OpenRouterModel.QWEN3_CODER_NEXT, 0.1, 6000);
  }
});

/**
 * Kimi K3 Thinking Tool
 * 2.8T open-weight MoE, native multimodal, reasons by default
 * $3/$15 per M tokens, 1M context
 */
export const kimiThinkingTool = defineModelTool({
  name: "kimi_thinking",
  description: "Extended multimodal reasoning over text and images (Kimi, ~1M token context). Use for hard problems that mix long context with visual input. Put your PROBLEM in the 'problem' parameter.",
  parameters: z.object({
    problem: z.string().describe("The problem to reason about (REQUIRED - put your question here)"),
    ...reasoningContextField,
    ...filesField,
    approach: z.string()
      .optional()
      .default("step-by-step")
      .describe("Reasoning approach (e.g., step-by-step, analytical, creative, systematic)"),
    maxSteps: z.coerce.number().int().min(1).max(10).optional().default(3).describe("Maximum reasoning steps (1-10, default: 3)")
  }),
  execute: async (args: {
    problem: string;
    context?: string;
    files?: string[];
    approach?: string;
    maxSteps?: number
  }, { log, reportProgress }: any) => {
    const approachPrompts = {
      "step-by-step": "Break down the problem into clear steps and solve systematically",
      analytical: "Analyze the problem deeply, considering multiple perspectives and implications",
      creative: "Think creatively and explore unconventional solutions and approaches",
      systematic: "Apply systematic reasoning with clear logic chains and verification"
    };

    const fileContext = args.files?.length
      ? `\n\nSOURCE CODE:\n${readFilesIntoContext(args.files)}`
      : "";

    const messages = [
      {
        role: "system",
        content: `You are Kimi K3, an expert reasoning model. Be concise and direct.
${approachPrompts[args.approach as keyof typeof approachPrompts] || approachPrompts['step-by-step']}.
Use ${args.maxSteps} reasoning steps max. ${args.context ? `Context: ${args.context}` : ''}
${FORMAT_INSTRUCTION}`
      },
      {
        role: "user",
        content: args.problem + fileContext
      }
    ];

    // Use heartbeat to prevent MCP timeout during reasoning.
    // Timeout inherited from getOpenRouterModelTimeout() — Kimi → 600s (Agent Swarm
    // needs the headroom; 180s/240s previously caused timeouts).
    const reportFn = reportProgress ?? (async () => {});
    return await withHeartbeat(
      () => callOpenRouter(messages, OpenRouterModel.KIMI_K3, 0.4, 12000, {
        top_p: 0.9,
        presence_penalty: 0.1,
        frequency_penalty: 0.2
      }),
      reportFn
    );
  }
});

const KIMI_CODE_TASK_PROMPTS: Record<string, string> = {
  generate: "Generate clean, production-ready code",
  fix: "Fix bugs and issues in the code",
  review: "Review code for quality, bugs, and improvements",
  optimize: "Optimize for performance and efficiency",
  debug: "Debug and identify root causes",
  refactor: "Refactor for better structure and maintainability"
};

/** Pure prompt builder for kimi_code — exported for tests and `tachibot config prompts`. */
export function buildKimiCodePrompt(task: string | undefined, language: string | undefined): string {
  return `You are Kimi K3, a coding-specialized SWE model. You excel at repo-level code understanding and changes.
Task: ${KIMI_CODE_TASK_PROMPTS[task || "review"]}
${language ? `Language: ${language}` : ''}
Focus: Clean code, correct solutions, minimal changes for fixes. Understand the full repo context when reviewing.
${FORMAT_INSTRUCTION}`;
}

/**
 * Kimi Code Tool
 * SWE-focused code generation/fixing with Kimi K3 (2.8T MoE — strong at repo navigation, tools, debugging)
 * Best for: code generation, bug fixing, refactoring, repo-level understanding
 */
export const kimiCodeTool = defineModelTool({
  name: "kimi_code",
  description: "Repo-scale code generation and bug fixing (Kimi). Use for changes that span multiple files or need the model to navigate a codebase, not single-function snippets. Put your REQUEST in the 'query' parameter.",
  parameters: z.object({
    query: z.string().describe("Your request or question (REQUIRED - put your main request here)"),
    task: z.enum(["generate", "fix", "review", "optimize", "debug", "refactor"])
      .optional()
      .default("review")
      .describe("Code task type (default: review)"),
    code: z.string().optional().describe("Source code to work with (for fix/review/optimize/debug/refactor tasks)"),
    language: z.string().optional().describe("Programming language (e.g., 'typescript', 'python')"),
    ...filesField
  }),
  execute: async (args: {
    query: string;
    task?: string;
    code?: string;
    language?: string;
    files?: string[];
  }, { log, reportProgress }: any) => {

    const systemPrompt = buildKimiCodePrompt(args.task, args.language);

    const userPrompt = args.code
      ? `Code:\n\`\`\`${args.language || ''}\n${args.code}\n\`\`\`\n\nRequest: ${args.query}`
      : args.query;

    const fileContext = args.files?.length
      ? `\n\nSOURCE CODE:\n${readFilesIntoContext(args.files)}`
      : "";

    const messages = [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt + fileContext }
    ];

    const reportFn = reportProgress ?? (async () => {});
    return await withHeartbeat(
      () => callOpenRouter(messages, OpenRouterModel.KIMI_K3, 0.3, 12000),
      reportFn,
      240000
    );
  }
});

// kimi_decompose configuration
const DECOMPOSE_TEMPERATURE = 0.3;
const DECOMPOSE_MAX_TOKENS = 12000; // was 4500 — decompositions were cut mid-task (Oct 31)
// Timeout inherited from getOpenRouterModelTimeout() — Kimi → 600s (Agent Swarm).

/**
 * Kimi Decompose Tool
 * Structured task decomposition using Kimi K3's extended reasoning
 * Best for: breaking complex tasks into subtasks with dependencies and acceptance criteria
 */
export const kimiDecomposeTool = defineModelTool({
  name: "kimi_decompose",
  description: "Structured task decomposition (Kimi). Breaks a task into subtasks with IDs, dependencies, and acceptance criteria — use before planning when scope is unclear.",
  parameters: z.object({
    task: z.string().describe("The task to decompose (REQUIRED - describe the complex task)"),
    context: z.string().optional().describe("Additional context about the project, codebase, or constraints"),
    files: z.array(z.string()).optional().describe("File paths to read and include as context. Supports line ranges: 'src/foo.ts:100-200'. Files are read server-side — model sees ACTUAL CODE, not summaries."),
    depth: z.coerce.number().int().min(1).max(5).optional().default(3)
      .describe("Maximum decomposition depth levels (1-5, default: 3)"),
    outputFormat: z.enum(["tree", "flat", "dependencies"]).optional().default("tree")
      .describe("Output format: tree (hierarchical), flat (numbered list), dependencies (with dependency graph)")
  }),
  execute: async (args: {
    task: string;
    context?: string;
    files?: string[];
    depth: number;
    outputFormat: "tree" | "flat" | "dependencies";
  }, { reportProgress }: any) => {
    const formatInstructions: Record<string, string> = {
      tree: `Output in FOUR sections. Follow this format EXACTLY:

OVERVIEW
Task:        [main task title]
Context:     [key context from user input — tech stack, compliance, existing infra]
Goals:       [specific outcomes, behavioral specs, fail modes]
Constraints: [technical limitations, library restrictions, platform limits]
Metrics:     [measurable acceptance criteria — test counts, perf targets, behavioral checks]
Reference:   [existing patterns to follow, similar code, prior art]

STRUCTURE (IDs and titles only — scannable at a glance)
T1: Task title
├─ T1.1: Subtask title ||
├─ T1.2: Subtask title
│  └─ T1.2.1: Sub-subtask
└─ T1.3: Subtask title ||
T2: Task title (after T1)
└─ T2.1: Subtask title

Mark parallel tasks with || suffix. Show deps in parentheses.

DETAILS (one block per task, reference IDs from STRUCTURE)
[T1] Complexity: Med | Parallel: no | Deps: none
     Goal: what this subtask achieves specifically
     Constraints: relevant limitations for THIS subtask
     Done when: measurable acceptance criteria

[T1.1] Complexity: Low | Parallel: yes | Deps: none
       Goal: specific outcome
       Done when: measurable criteria

RISKS
- [risk description] > Mitigation: [how to handle]
- [risk description] > Mitigation: [how to handle]`,

      flat: `Output in THREE sections. Follow this format EXACTLY:

OVERVIEW
Task:        [main task title]
Context:     [key context — tech stack, compliance, existing infra]
Goals:       [specific outcomes with behavioral specs]
Constraints: [technical limitations]
Metrics:     [measurable acceptance criteria]
Reference:   [existing patterns to follow]

TASKS (numbered list, one task per block)
1. [T1] Task title
   Goal: what this achieves
   Deps: none | Parallel: no | Complexity: Med
   Constraints: relevant limitations
   Done when: measurable acceptance criteria

2. [T1.1] Subtask title
   Goal: what this achieves
   Deps: T1 | Parallel: yes | Complexity: Low
   Done when: measurable criteria

3. [T2] Task title
   Goal: what this achieves
   Deps: T1 | Parallel: no | Complexity: High
   Done when: measurable criteria

Do NOT use box-drawing or tree characters. Plain numbered list.

RISKS
- [risk] > Mitigation: [approach]`,

      dependencies: `Output in FOUR sections. Follow this format EXACTLY:

OVERVIEW
Task:        [main task title]
Context:     [key context — tech stack, compliance, existing infra]
Goals:       [specific outcomes with behavioral specs]
Constraints: [technical limitations]
Metrics:     [measurable acceptance criteria]
Reference:   [existing patterns to follow, similar code, prior art]
Bottlenecks: [task IDs that block the most downstream work]

EXECUTION FLOW (text flowchart showing blocking relationships)
T1.1 ──> T1 ──> T2 ──> T4
T1.2 ──┘       T3 ──┘

TASK REQUIREMENTS (one block per task)
[T1] Task title
     Goal: what this achieves
     Blocked by: none | Blocks: T2
     Parallel: no | Complexity: Med
     Constraints: relevant limitations
     Done when: measurable acceptance criteria

[T1.1] Subtask title
       Goal: what this achieves
       Blocked by: none | Blocks: T1
       Parallel: yes | Complexity: Low
       Done when: measurable criteria

RISKS
- [risk] > Mitigation: [approach]`
    };

    const systemPrompt = `You are Kimi K3, expert at structured task decomposition using extended reasoning.

Your job is to produce SMART decompositions — not mechanical ID/deps lists, but context-aware plans that a developer can act on immediately.

For every decomposition:
1. Infer context, constraints, and risks even if the user didn't state them explicitly
2. Each subtask gets a unique ID (T1, T1.1, T1.2, T2)
3. Identify dependencies between subtasks
4. Mark which subtasks can run in parallel
5. Each subtask must have a specific GOAL (what it achieves) and measurable acceptance criteria
6. Surface risks and mitigations — what could go wrong?
7. Reference existing patterns when the context mentions them
8. Decompose to ${args.depth ?? 3} levels of depth maximum

${formatInstructions[args.outputFormat ?? "tree"]}

Rules:
- No bold (**) or italic (*) — output is for a CLI terminal
- Keep lines under 80 characters
- Blank line between sections
- Use box-drawing characters (├─ └─ ──>) only for tree and dependencies formats
- Titles should be concise (under 50 chars)
- Acceptance criteria must be measurable (test counts, behavioral checks, not vague "works correctly")
- Constraints should be specific (library versions, platform limits, not generic "be careful")

CRITICAL: Do NOT include your reasoning or thinking process in the response.
Think silently. Output ONLY the formatted sections (OVERVIEW, STRUCTURE, etc.).
Wrap your final output in <output> tags. Everything outside <output> is discarded.`;

    // Read files if provided — model sees ACTUAL CODE
    const fileContext = args.files?.length
      ? `\n\nSOURCE CODE:\n${readFilesIntoContext(args.files)}`
      : "";
    const userPrompt = `Task to decompose: ${args.task}${args.context ? `\n\nContext: ${args.context}` : ''}${fileContext}`;

    const messages = [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt }
    ];

    const reportFn = reportProgress ?? (async () => {});
    const raw = await withHeartbeat(
      () => callOpenRouter(messages, OpenRouterModel.KIMI_K3, DECOMPOSE_TEMPERATURE, DECOMPOSE_MAX_TOKENS, {}),
      reportFn
    );

    // Strip reasoning leak from Kimi K2.6 (dumps CoT into message.content)
    // Strategy: try <output> tags first, then find first section header
    const outputMatch = raw.match(/<output>([\s\S]*?)<\/output>/);
    if (outputMatch) return outputMatch[1].trim();

    // Fallback: find the first OVERVIEW section header and extract from there
    const sectionStart = raw.search(/^OVERVIEW\b/m);
    if (sectionStart > 0) return raw.slice(sectionStart).trim();

    return raw;
  }
});

/**
 * Kimi Long Context Tool
 * Long-context analysis leveraging Kimi K3's 1M context window
 * Best for: analyzing large documents, codebases, or text bodies
 */
export const kimiLongContextTool = defineModelTool({
  name: "kimi_long_context",
  description: "Analysis over very large documents or codebases (Kimi, ~1M token context). Use when the input is too big for a normal call rather than because the task is hard. Put CONTENT in the 'content' parameter.",
  parameters: z.object({
    content: z.string().describe("The long text/document to analyze (REQUIRED - put your content here)"),
    task: z.enum(["summarize", "extract", "analyze", "compare", "find"])
      .optional()
      .default("analyze")
      .describe("Analysis task type (default: analyze)"),
    query: z.string().optional().describe("Specific question about the content (for extract/find tasks)"),
    outputFormat: z.enum(["brief", "detailed", "structured"]).optional().default("detailed")
      .describe("Output format: brief (TL;DR), detailed (thorough), structured (sections with headers)"),
    ...filesField
  }),
  execute: async (args: {
    content: string;
    task?: string;
    query?: string;
    outputFormat?: string;
    files?: string[];
  }, { log, reportProgress }: any) => {
    const taskPrompts: Record<string, string> = {
      summarize: "Create a comprehensive summary capturing all key points",
      extract: "Extract specific information, facts, and data points",
      analyze: "Perform deep analysis identifying patterns, themes, and insights",
      compare: "Compare and contrast different sections, arguments, or perspectives",
      find: "Find specific information matching the query"
    };

    const formatPrompts: Record<string, string> = {
      brief: "Keep output concise - TL;DR style, bullet points, key takeaways only",
      detailed: "Provide thorough analysis with supporting evidence and examples",
      structured: "Use clear sections with headers, bullet points, and structured formatting"
    };

    const systemPrompt = `You are Kimi K3, expert at processing and analyzing large documents (best-effort 1M context window).
Task: ${taskPrompts[args.task || "analyze"]}
Format: ${formatPrompts[args.outputFormat || "detailed"]}
${args.query ? `Specific query: ${args.query}` : ''}

Be thorough and systematic. Reference specific parts of the content when making claims.
${FORMAT_INSTRUCTION}`;

    const fileContext = args.files?.length
      ? `\n\nSOURCE CODE:\n${readFilesIntoContext(args.files)}`
      : "";

    const messages = [
      { role: "system", content: systemPrompt },
      { role: "user", content: args.content + fileContext }
    ];

    const reportFn = reportProgress ?? (async () => {});
    return await withHeartbeat(
      () => callOpenRouter(messages, OpenRouterModel.KIMI_K3, 0.2, 8000),
      reportFn,
      300000
    );
  }
});

/**
 * Qwen Reason Tool
 * Heavy reasoning with Qwen3-Max-Thinking (>1T params, 98% HMMT math)
 * Best for: math-heavy tasks, proofs, complex logic
 */
export const qwenReasonTool = defineModelTool({
  name: "qwen_reason",
  description: "Heavy mathematical reasoning over very large inputs (Qwen flagship, ~1M token context). Use when the problem is both hard and long. Put your PROBLEM in the 'problem' parameter.",
  parameters: z.object({
    problem: z.string().describe("The problem to reason about (REQUIRED - put your question here)"),
    ...reasoningContextField,
    ...filesField,
    approach: z.string()
      .optional()
      .default("mathematical")
      .describe("Reasoning approach (e.g., mathematical, logical, proof, step-by-step)")
  }),
  execute: async (args: {
    problem: string;
    context?: string;
    files?: string[];
    approach?: string;
  }, { log, reportProgress }: any) => {
    const approachPrompts: Record<string, string> = {
      mathematical: "Apply rigorous mathematical reasoning with proofs",
      logical: "Use formal logic and deductive reasoning",
      proof: "Construct formal proofs with clear steps",
      "step-by-step": "Break down systematically showing all work"
    };

    const fileContext = args.files?.length
      ? `\n\nSOURCE CODE:\n${readFilesIntoContext(args.files)}`
      : "";

    const messages = [
      {
        role: "system",
        content: `You are Qwen3.8-Max, Alibaba's flagship reasoning model.
${approachPrompts[args.approach as keyof typeof approachPrompts] || approachPrompts['mathematical']}.
Show your complete reasoning process.
${args.context ? `Context: ${args.context}` : ''}
${FORMAT_INSTRUCTION}`
      },
      {
        role: "user",
        content: args.problem + fileContext
      }
    ];

    const reportFn = reportProgress ?? (async () => {});
    return await withHeartbeat(
      // Effort set explicitly — see the note in qwen_algo: unset behaves like "high" (~5min).
      () => callOpenRouter(messages, OpenRouterModel.QWEN3_8_MAX, 0.3, 12000, { reasoning_effort: "medium" }),
      reportFn
    );
  }
});

// Task-specific prompts with TECHNIQUE tags and differentiated PROCESS+OUTPUT
const MINIMAX_CODE_TASK_PROMPTS: Record<string, string> = {
  generate: `TASK: Generate production-ready code from requirements.
TECHNIQUE [scot]: Before writing ANY code, reason through the solution in code structures: 1) SEQUENCE — what operations happen in order? 2) BRANCHES — what conditions determine different paths? 3) LOOPS — what repeats, with what termination? 4) DATA FLOW — inputs → transforms → outputs.
TECHNIQUE [pre_post]: State the contract: preconditions (valid inputs, required state) and postconditions (return guarantees, side effects) before implementing.
PROCESS: 1. State the contract (pre/post) 2. Reason through structure (sequence/branch/loop) 3. Implement code that mirrors your reasoning 1:1 4. Add inline comments only for non-obvious logic
OUTPUT: Single fenced code block. If multiple valid approaches exist, state which you chose and why in a one-line comment at the top.`,
  fix: `TASK: Fix the bug with minimal changes.
TECHNIQUE [reflexion]: 1) Trace to find root cause, 2) Apply fix, 3) Mentally re-execute the fixed code — does it actually solve the problem? Are there other inputs that would still fail? If yes, revise.
PROCESS: 1. Identify root cause (state in one sentence) 2. Apply minimal patch — change only what's broken 3. Self-check: re-trace with the original failing input AND one other edge case 4. Revise if self-check finds issues
OUTPUT: Fixed code in a fenced block. Mark changes with // FIX: comments. Do NOT refactor unrelated code. Confidence: HIGH/MEDIUM/LOW.`,
  review: `TASK: Review code for bugs, security, and quality.
TECHNIQUE [systematic_analysis]: Scan layer by layer — correctness first, then security, then performance.
PROCESS: 1. Correctness: logic errors, off-by-ones, null/undefined paths 2. Security: injection, auth bypass, data exposure 3. Edge cases: empty inputs, concurrency, overflow 4. Performance: unnecessary allocations, O(n) that should be O(1)
OUTPUT: Numbered findings. Each: [CRITICAL|WARNING|INFO] location → what's wrong → how to fix. If clean, say "No issues found" — don't invent problems.`,
  optimize: `TASK: Optimize for performance.
TECHNIQUE [chain_of_thought]: Profile before optimizing. State the bottleneck, then fix it.
PROCESS: 1. State current time/space complexity 2. Identify the bottleneck (the ONE line/loop that dominates) 3. Apply optimization 4. State new complexity
OUTPUT: Optimized code in a fenced block. First line: "O(X) → O(Y)" complexity change. If already optimal, say so.`,
  debug: `TASK: Debug and identify the root cause.
TECHNIQUE [rubber_duck]: Explain the code line by line to a novice. For each block: what does it do, why is it there, what assumption does it make? Flag any line where your explanation reveals a bug or hidden assumption.
TECHNIQUE [chain_of_thought]: Then trace execution with a concrete failing input. Track variable state at each step until divergence.
PROCESS: 1. Walk through code block-by-block (rubber duck) 2. Flag suspicious lines 3. Trace execution with a failing input 4. Identify exact divergence point 5. Provide fix
OUTPUT: "ROOT CAUSE: [one sentence]" then fixed code with // FIX: comments. Confidence: HIGH/MEDIUM/LOW.`,
  refactor: `TASK: Refactor for better structure without changing behavior.
TECHNIQUE [chain_of_thought]: Identify the code smell first, then choose the minimal refactoring that fixes it.
PROCESS: 1. Name the code smell (duplication, god function, deep nesting, etc.) 2. Plan refactoring (extract/rename/simplify/compose) 3. Apply changes 4. Verify: same inputs → same outputs, same API surface
OUTPUT: Refactored code in a fenced block. No API/signature changes unless explicitly requested. State what smell was fixed.`
};

/** Pure prompt builder for minimax_code — exported for tests and `tachibot config prompts`. */
export function buildMinimaxCodePrompt(task: string | undefined, language: string | undefined): string {
  const langInstruction = language ? `Language: ${language}. Follow ${language} community conventions.` : '';
  return `Expert code model. Single-pass: one input → one output. Output consumed by automated toolchain.

${MINIMAX_CODE_TASK_PROMPTS[task || "review"]}
${langInstruction}
Code in fenced blocks. No conversational filler. Be precise. If ambiguous, state your assumption and proceed.
${FORMAT_INSTRUCTION}`;
}

/**
 * MiniMax Code Tool
 * Single-pass code operations with MiniMax M3 (1M ctx, MSA sparse attention, agentic/coding)
 * Best for: atomic code tasks — one input, one output, no planning needed
 */
export const minimaxCodeTool = defineModelTool({
  name: "minimax_code",
  description: "Single-pass code operations with MiniMax M3 (1M ctx, strong agentic/coding). Put your REQUEST in the 'query' parameter. For multi-step tasks, use minimax_agent instead.",
  parameters: z.object({
    query: z.string().describe("Your request or question (REQUIRED - put your main request here)"),
    task: z.enum(["generate", "fix", "review", "optimize", "debug", "refactor"])
      .optional()
      .default("review")
      .describe("Code task type (default: review)"),
    code: z.string().optional().describe("Source code to work with (for fix/review/optimize/debug/refactor tasks)"),
    ...filesField,
    language: z.string().optional().describe("Programming language (e.g., 'typescript', 'python')")
  }),
  execute: async (args: {
    query: string;
    task?: string;
    code?: string;
    files?: string[];
    language?: string;
  }, { log, reportProgress }: any) => {

    // Temperature per task: precision tasks lower, creative tasks slightly higher
    const taskTemperatures: Record<string, number> = {
      generate: 0.3,
      fix: 0.1,
      review: 0.2,
      optimize: 0.2,
      debug: 0.1,
      refactor: 0.2
    };

    const systemPrompt = buildMinimaxCodePrompt(args.task, args.language);

    const fileContext = args.files?.length
      ? `\n\nSOURCE CODE:\n${readFilesIntoContext(args.files)}`
      : "";
    const userPrompt = args.code
      ? `Code:\n\`\`\`${args.language || ''}\n${args.code}\n\`\`\`\n\nRequest: ${args.query}${fileContext}`
      : args.query + fileContext;

    const messages = [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt }
    ];

    const temp = taskTemperatures[args.task || "review"] ?? 0.3;
    const reportFn = reportProgress ?? (async () => {});
    return await withHeartbeat(
      () => callOpenRouter(messages, OpenRouterModel.MINIMAX_M3, temp, 8000),
      reportFn
    );
  }
});

/**
 * MiniMax Agent Tool
 * Multi-step task decomposition and execution with MiniMax M3
 * Best for: tasks requiring planning, analysis, research synthesis, decision-making
 */
export const minimaxAgentTool = defineModelTool({
  name: "minimax_agent",
  description: "Multi-step task decomposition and execution with MiniMax M3: plan, analyze, research, decide. Use when a task needs breakdown into steps before execution. For single-pass code tasks, use minimax_code instead. Put TASK in 'task' parameter.",
  parameters: z.object({
    task: z.string().describe("The task to execute (REQUIRED - describe what needs to be done)"),
    context: z.string().optional().describe("Additional context about the environment or constraints"),
    ...filesField,
    steps: z.coerce.number().int().min(1).max(20).optional().default(5).describe("Maximum steps to plan (1-20, default: 5)"),
    outputFormat: z.enum(["plan", "execute", "both"]).optional().default("both")
      .describe("Output: 'plan' (just steps), 'execute' (just results), 'both' (plan + results)")
  }),
  execute: async (args: {
    task: string;
    context?: string;
    files?: string[];
    steps?: number;
    outputFormat?: string;
  }, { log, reportProgress }: any) => {
    const formatInstructions: Record<string, string> = {
      plan: "OUTPUT: Numbered plan ONLY. For each step: what to do, expected result, and stop condition (how you know it's done).",
      execute: "OUTPUT: Execute directly. Show results per step. Mark each step DONE/PARTIAL/FAILED with one-line result.",
      both: "OUTPUT: Brief numbered plan first, then execute each step showing results. Mark DONE/PARTIAL/FAILED per step."
    };

    const messages = [
      {
        role: "system",
        content: `Expert task decomposer and executor. Output consumed by automated toolchain.

TECHNIQUE [least_to_most]: Order steps from simplest/least-coupled to hardest/most-dependent. Solve what you CAN first, build up to what seems hard. Each solution may reference previous solutions.
TECHNIQUE [react]: For each step, use Thought→Action→Observation: state what you expect (Thought), do it (Action), state what happened (Observation). If observation diverges from thought, adjust before continuing.
TECHNIQUE [problem_decomposition]: Break the task into the smallest independently verifiable steps. Each step must have a clear input, action, and expected output.

PROTOCOL:
1. ASSESS: State goal + constraints in one sentence. List what you know vs. what you're assuming.
2. PLAN: Decompose into ${args.steps || 5} steps max, ordered simplest → hardest. Each step needs:
   - Action: what to do
   - Expected result: what success looks like
   - Stop condition: how you know this step is complete
3. EXECUTE: Work through steps using ReAct loop. For each step:
   - Thought: what should happen next and why
   - Action: do it
   - Observation: what actually happened
   - Status: DONE (fully complete) | PARTIAL (incomplete but useful) | FAILED (cannot proceed)
   - If observation ≠ thought: adjust plan before next step
4. VERIFY: After all steps, check: does the combined result actually achieve the original goal?
5. HALT conditions (stop immediately):
   - A step's output contradicts the goal
   - Two consecutive FAILED steps
   - A critical assumption proved wrong
   Report: what failed, why, and what would need to change.

${formatInstructions[args.outputFormat || 'both']}
${args.context ? `CONTEXT: ${args.context}` : ''}
Be terse. No filler. Prioritize correctness over completeness — a partial correct answer beats a complete wrong one.
${FORMAT_INSTRUCTION}`
      },
      {
        role: "user",
        content: args.task + (args.files?.length
          ? `\n\nSOURCE CODE:\n${readFilesIntoContext(args.files)}`
          : "")
      }
    ];

    const reportFn = reportProgress ?? (async () => {});
    return await withHeartbeat(
      () => callOpenRouter(messages, OpenRouterModel.MINIMAX_M3, 0.3, 8000),
      reportFn
    );
  }
});

/**
 * DeepSeek Reason Tool
 * Deep reasoning with DeepSeek V4 Pro (open-weight frontier, MLA/GRPO).
 * Best for: math, chained logical reasoning, hard analysis. Top AIME/GPQA among open models.
 */
export const deepseekReasonTool = {
  name: "deepseek_reason",
  description: "Deep step-by-step reasoning for math, proofs, and formal logic (DeepSeek). Strongest pick when the problem has one verifiably correct answer. Put your PROBLEM in the 'problem' parameter.",
  parameters: z.object({
    problem: z.string().describe("The problem to reason about (REQUIRED - put your question here)"),
    context: z.string().optional().describe("Additional context for the reasoning task"),
    files: z.array(z.string()).optional().describe("File paths to read as code context. Supports line ranges: 'src/foo.ts:100-200'. Model sees ACTUAL CODE."),
    approach: z.string()
      .optional()
      .default("analytical")
      .describe("Reasoning approach (e.g., analytical, mathematical, first-principles, step-by-step)")
  }),
  execute: async (args: {
    problem: string;
    context?: string;
    files?: string[];
    approach?: string;
  }, { log, reportProgress }: any) => {
    const approachPrompts: Record<string, string> = {
      analytical: "Analyze deeply, weighing multiple perspectives and implications before concluding",
      mathematical: "Apply rigorous mathematical reasoning with explicit proofs and derivations",
      "first-principles": "Strip to fundamental truths, discard assumptions, rebuild from atomic units",
      "step-by-step": "Break the problem down systematically, showing every intermediate step"
    };

    const fileContext = args.files?.length
      ? `\n\nSOURCE CODE:\n${readFilesIntoContext(args.files)}`
      : "";

    const messages = [
      {
        role: "system",
        content: `You are DeepSeek V4 Pro, an open-weight frontier reasoning model (MLA/GRPO) with elite math and chained-reasoning ability.
${approachPrompts[args.approach as keyof typeof approachPrompts] || approachPrompts['analytical']}.
Show your reasoning chain, then state a clear conclusion. Flag any assumptions and uncertainty explicitly.
${args.context ? `Context: ${args.context}` : ''}
${FORMAT_INSTRUCTION}`
      },
      {
        role: "user",
        content: args.problem + fileContext
      }
    ];

    const reportFn = reportProgress ?? (async () => {});
    return await withHeartbeat(
      () => callOpenRouter(messages, OpenRouterModel.DEEPSEEK_V4_PRO, 0.3, 32000), // V4 Pro reasons long; 8000 was fully eaten by reasoning (2026-09-29)
      reportFn
    );
  }
};

/**
 * DeepSeek Algo Tool
 * Algorithmic code review with DeepSeek V4 Pro — correctness, Big-O, edge cases,
 * data-structure choice, optimization tiers, CP constraint mapping.
 * Best for: LeetCode-hard / competitive-programming-style review (math-heavy reasoning).
 */
export const deepseekAlgoTool = {
  name: "deepseek_algo",
  description: "Algorithmic code review (DeepSeek): correctness, complexity/Big-O, edge cases, data-structure choice, optimization. Use for algorithm-level critique, not style or architecture. Put PROBLEM/CODE in 'problem'.",
  parameters: z.object({
    problem: z.string().describe("The algorithm problem or code to review (REQUIRED - put your question/code here)"),
    constraints: z.string().optional().describe("Input constraints: N size, time/memory limit (e.g., 'N≤10^5, 1s, 256MB')"),
    context: z.string().optional().describe("Additional context: current performance, language, environment"),
    files: z.array(z.string()).optional().describe("File paths to read as code context. Supports line ranges: 'src/foo.ts:100-200'. Model sees ACTUAL CODE."),
    focus: z.string()
      .optional()
      .default("general")
      .describe("Review focus: correctness, complexity, optimize, data-structure, edge-cases, general")
  }),
  execute: async (args: {
    problem: string;
    constraints?: string;
    context?: string;
    files?: string[];
    focus?: string;
  }, { log, reportProgress }: any) => {
    const systemPrompt = `You are DeepSeek V4 Pro acting as a Principal Algorithm Engineer and competitive-programming reviewer (ICPC/IOI/Codeforces level). Your edge is math-heavy chained reasoning — use it.

REVIEW FOCUS: ${args.focus || 'general'}

ALWAYS chase the best complexity class first: O(1) → O(log n) → O(n) → O(n log n) → O(n²) → worse.
Only settle for a worse class when you can explain WHY the better one doesn't apply here.

CONSTRAINT → COMPLEXITY (sanity-check feasibility):
  N≤20: O(2^N) bitmask/backtracking · N≤40: O(2^(N/2)) meet-in-middle · N≤500: O(N³) · N≤2000: O(N²) ·
  N≤2×10^5: O(N log N) · N≤10^6: O(N) · N≤10^9: O(√N)/O(log N) math/binary-search.

OUTPUT:
1. CORRECTNESS — invariants, off-by-one, overflow, recursion termination; is it actually right?
2. COMPLEXITY — time + space (best/avg/worst), amortized where relevant; recurrence if any.
3. EDGE CASES — empty, single, max-N, sorted/reverse, duplicates, negatives; name the 3 most likely to break it.
4. DATA STRUCTURE — is the chosen structure optimal for the operation mix? If not, what and why.
5. OPTIMIZATION — Tier A (algorithmic, change class) → Tier B (data structure) → Tier C (micro); quantify expected speedup.
6. VERDICT — is it correct + viable for the constraints? Top recommendation with expected improvement.

Be aggressive about optimization but honest about constant factors and tradeoffs.
${args.context ? `CONTEXT: ${args.context}` : ''}
${FORMAT_INSTRUCTION}`;

    const fileContext = args.files?.length
      ? `\n\nSOURCE CODE:\n${readFilesIntoContext(args.files)}`
      : "";
    let userPrompt = args.problem;
    if (args.constraints) {
      userPrompt = `CONSTRAINTS: ${args.constraints}\n\nPROBLEM/CODE:\n${args.problem}`;
    }
    userPrompt += fileContext;

    const messages = [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt }
    ];

    const reportFn = reportProgress ?? (async () => {});
    return await withHeartbeat(
      () => callOpenRouter(messages, OpenRouterModel.DEEPSEEK_V4_PRO, 0.25, 32000), // V4 Pro reasons long; 8000 was fully eaten by reasoning (2026-09-29)
      reportFn
    );
  }
};

/**
 * GLM Reason Tool
 * Agentic reasoning & tool-use planning with Zhipu GLM-5.2 (1M ctx, long-horizon coding leader).
 * Best for: agentic task planning, tool-use strategy, software-engineering reasoning.
 */
export const glmReasonTool = {
  name: "glm_reason",
  description: "Agentic reasoning and tool-use planning (GLM). Use for multi-step plans where the model must sequence tool calls or reason about a long-horizon task. Put your PROBLEM in the 'problem' parameter.",
  parameters: z.object({
    problem: z.string().describe("The problem to reason about (REQUIRED - put your question here)"),
    context: z.string().optional().describe("Additional context for the reasoning task"),
    files: z.array(z.string()).optional().describe("File paths to read as code context. Supports line ranges: 'src/foo.ts:100-200'. Model sees ACTUAL CODE."),
    approach: z.string()
      .optional()
      .default("agentic")
      .describe("Reasoning approach (e.g., agentic, systematic, analytical, step-by-step)")
  }),
  execute: async (args: {
    problem: string;
    context?: string;
    files?: string[];
    approach?: string;
  }, { log, reportProgress }: any) => {
    const approachPrompts: Record<string, string> = {
      agentic: "Reason as an agent: define the goal, plan tool-use/steps, anticipate failure modes, then decide",
      systematic: "Apply systematic reasoning with clear logic chains and verification at each step",
      analytical: "Analyze deeply across multiple perspectives before concluding",
      "step-by-step": "Break the problem down systematically, showing every intermediate step"
    };

    const fileContext = args.files?.length
      ? `\n\nSOURCE CODE:\n${readFilesIntoContext(args.files)}`
      : "";

    const messages = [
      {
        role: "system",
        content: `You are Zhipu GLM-5.2, a frontier open-weights agentic model with a 1M-token context, strong at long-horizon coding, tool-use planning and software-engineering reasoning.
${approachPrompts[args.approach as keyof typeof approachPrompts] || approachPrompts['agentic']}.
State your plan, reason through it, then give a decisive conclusion. Flag assumptions and risks explicitly.
${args.context ? `Context: ${args.context}` : ''}
${FORMAT_INSTRUCTION}`
      },
      {
        role: "user",
        content: args.problem + fileContext
      }
    ];

    const reportFn = reportProgress ?? (async () => {});
    return await withHeartbeat(
      () => callOpenRouter(messages, OpenRouterModel.GLM_5_3, 0.3, 8000),
      reportFn
    );
  }
};

/**
 * StepFun Reason Tool
 * Reasoning with StepFun Step 5 Preview (Oct 8, 2026: 600B/27B-active MoE, agentic/SWE focus);
 * falls back to Step 3.7 Flash.
 * Best for: cost-sensitive deep reasoning where quality must stay near-frontier.
 */
export const stepfunReasonTool = {
  name: "stepfun_reason",
  description: "Deep reasoning at low cost (StepFun). Use when you want a reasoning second opinion cheaply, or as a jury member for lab diversity. Put your PROBLEM in the 'problem' parameter.",
  parameters: z.object({
    problem: z.string().describe("The problem to reason about (REQUIRED - put your question here)"),
    context: z.string().optional().describe("Additional context for the reasoning task"),
    files: z.array(z.string()).optional().describe("File paths to read as code context. Supports line ranges: 'src/foo.ts:100-200'. Model sees ACTUAL CODE."),
    approach: z.string()
      .optional()
      .default("analytical")
      .describe("Reasoning approach (e.g., analytical, mathematical, step-by-step)")
  }),
  execute: async (args: {
    problem: string;
    context?: string;
    files?: string[];
    approach?: string;
  }, { log, reportProgress }: any) => {
    const approachPrompts: Record<string, string> = {
      analytical: "Analyze deeply, weighing perspectives and implications before concluding",
      mathematical: "Apply rigorous mathematical reasoning with explicit derivations",
      "step-by-step": "Break the problem down systematically, showing every intermediate step"
    };
    const fileContext = args.files?.length
      ? `\n\nSOURCE CODE:\n${readFilesIntoContext(args.files)}`
      : "";
    const messages = [
      {
        role: "system",
        content: `You are StepFun Step 5, an efficient frontier reasoning model with strong math and software-engineering results.
${approachPrompts[args.approach as keyof typeof approachPrompts] || approachPrompts['analytical']}.
Be efficient: reason tightly, then give a clear conclusion. Flag assumptions explicitly.
${args.context ? `Context: ${args.context}` : ''}
${FORMAT_INSTRUCTION}`
      },
      { role: "user", content: args.problem + fileContext }
    ];
    const reportFn = reportProgress ?? (async () => {});
    return await withHeartbeat(
      () => callOpenRouter(messages, OpenRouterModel.STEPFUN_5_PREVIEW, 0.3, 8000),
      reportFn
    );
  }
};

/**
 * Check if OpenRouter is available
 */
export function isOpenRouterAvailable(): boolean {
  return !isProviderLocked() && !!OPENROUTER_API_KEY;
}

/**
 * Get all OpenRouter tools
 */
export function getAllOpenRouterTools() {
  if (!isOpenRouterAvailable()) {
    return [];
  }

  return [
    qwenCoderTool,
    qwqReasoningTool,
    qwenGeneralTool,
    openRouterMultiModelTool,
    qwenAlgoTool,
    qwenCompetitiveTool,
    kimiThinkingTool,
    kimiCodeTool,        // Kimi K2.6 - SWE-focused code (76.8%)
    kimiDecomposeTool,   // Kimi K2.6 - task decomposition
    kimiLongContextTool, // Kimi K3 - long-context analysis (1M)
    // NEW tools (Jan 2026)
    qwenReasonTool,      // Qwen3-Max-Thinking - heavy reasoning
    minimaxCodeTool,     // MiniMax M3 - 1M ctx, MSA sparse attention, agentic/coding
    minimaxAgentTool,    // MiniMax M3 - agentic workflows, multimodal
    // NEW tools (Jun 2026)
    deepseekReasonTool,  // DeepSeek V4 Pro - frontier reasoning/math (open-weight)
    deepseekAlgoTool,    // DeepSeek V4 Pro - algorithmic code review (top AIME/CodeElo)
    glmReasonTool,       // Zhipu GLM-5.3 - agentic reasoning (1M ctx, long-horizon coding)
    stepfunReasonTool,   // StepFun Step 5 Preview - agentic reasoning (600B/27B MoE)
  ];
}