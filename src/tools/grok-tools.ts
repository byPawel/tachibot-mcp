/**
 * Grok Tools Implementation
 * Provides Grok 4 reasoning and code analysis capabilities
 */

import { withAutoCandidate } from "../models/auto-call.js";
import { z } from "zod";
import { reasoningTimeoutMs } from '../config/timeout-config.js';
import { config } from "dotenv";
import * as path from 'path';
import { fileURLToPath } from 'url';
import { grokSearchTool } from './grok-enhanced.js';
import { defineModelTool } from './factory/define-model-tool.js';
import { filesField } from './factory/base-schemas.js';
import { validateToolInput, ValidationContext } from "../utils/input-validator.js";
import { getGrokApiKey, hasGrokApiKey } from "../utils/api-keys.js";
import { stripFormatting } from "../utils/format-stripper.js";
import { FORMAT_INSTRUCTION } from "../utils/format-constants.js";
import { tryOpenRouterGateway, isGatewayEnabled } from "../utils/openrouter-gateway.js";
import { withHeartbeat } from "../utils/streaming-helper.js";
import { readFilesIntoContext } from "../utils/file-reader.js";
import { modelFallbackEnabled, degradedBanner } from "../utils/fallback-policy.js";
import { traceSpan, traceUsage, lastMessageText } from "../utils/trace-bus.js";
// Note: renderOutput is applied centrally in server.ts safeAddTool() - no need to import here

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
config({ path: path.resolve(__dirname, '../../../.env') });

// Grok API configuration
const GROK_API_KEY = getGrokApiKey();
const GROK_API_URL = "https://api.x.ai/v1/chat/completions";

// Available Grok models - Updated 2026-08-14 with Grok 4.6 (verified against /v1/models)
export enum GrokModel {
  // Grok 4.6 (Aug 2026) - CURRENT LATEST — verified against /v1/models on 2026-08-14.
  // 500K ctx, $2/$6 (same as 4.5), cached input $0.50/M, no `-latest` alias yet.
  // Invokes web_search on the Agent Tools API. NOTE: 4.6 is not the *only* model
  // that grounds — an earlier note here claimed that and it was wrong. Re-probed
  // 2026-08-15 with tools:[web_search,x_search] asking today's date: grok-4.3
  // returned 2 web_search_call entries + 1 citation in 10.4s; grok-4.6 returned 2
  // calls + 2 citations in 36.4s. grok-4.5 remains the one that does NOT ground.
  // Grok 4.7 (Sep 21, 2026) - CURRENT FLAGSHIP. 500K ctx, $2/$6 (rates double above 200K prompt tokens), reasoning_effort. Verified 2026-09-29:
  // chat 200 served "grok-4.7"; on /v1/responses search it ran 5 search calls but returned 1 citation
  // vs 4.6's 18 for the same query. Re-verified 2026-10-14 over 3 queries: 4.7 now returns 19/79/2
  // unique citations vs 4.6's 2/4/2 and found newer facts — so grok_search moved to 4.7.
  GROK_4_7 = "grok-4.7",                                      // Flagship: reasoning/code/debug/architect + grounded search
  GROK_4_6 = "grok-4.6",                                      // Previous: 500K ctx, $2/$6 (search model until 2026-10-14)

  // Grok 4.5 (Jul 8, 2026) - previous flagship ("Opus-class")
  // 500K ctx (smaller than 4.3's 1M), $2/$6, configurable reasoning effort.
  // WARNING: does NOT invoke web_search on /v1/responses — do not pin search paths to it.
  GROK_4_5 = "grok-4.5",                                      // Flagship: 500K ctx, reasoning.effort low|high

  // Grok 4.3 (Apr 30, 2026) - previous flagship, kept as FALLBACK
  GROK_4_3 = "grok-4.3",                                      // Fallback: 1M ctx, $1.25/$2.50, lowest verified hallucination
  GROK_4_3_LATEST = "grok-4.3-latest",                        // Rolling alias for newest snapshot
  GROK_BUILD = "grok-build-0.1",                              // RETIRED by xAI Nov 19, 2026 (no longer served) — do NOT call

  // Grok 4.20 keys (Mar 2026) - DEPRECATED, retained for back-compat → now resolve to the current flagship
  GROK_4_20_REASONING = "grok-4.7",           // [deprecated] → grok-4.7
  GROK_4_20_NON_REASONING = "grok-4.7",       // [deprecated] → grok-4.7
  GROK_4_20_MULTI_AGENT = "grok-4.7",         // [deprecated] → grok-4.7 (architect passes high reasoning.effort)

  // Grok 4.1 fast models (Nov 2025) - BEST VALUE (10x cheaper)
  GROK_4_1_FAST_REASONING = "grok-4-1-fast-reasoning",     // Fast reasoning: 2M context, $0.20/$0.50
  GROK_4_1_FAST = "grok-4-1-fast-non-reasoning",           // Tool-calling optimized: 2M context, $0.20/$0.50

  // Grok 4 fast models (2025) - Still good
  CODE_FAST = "grok-code-fast-1",              // Coding specialist: 256K→2M, $0.20/$1.50, 92 tok/sec
  GROK_4_FAST_REASONING = "grok-4-fast-reasoning", // Cheap reasoning: 2M→4M, $0.20/$0.50
  GROK_4_FAST = "grok-4-fast-non-reasoning",   // Fast general: 2M→4M, $0.20/$0.50

  // Expensive/specialized (use sparingly)
  GROK_4_HEAVY = "grok-4-0709",                // Multi-agent: 256K→2M, $3/$15 (EXPENSIVE!)
  GROK_3 = "grok-3",                           // Legacy with search capability
}

/**
 * Call Grok API
 * @param validationContext - Context for input validation (default: 'llm-orchestration')
 *   - 'user-input': Strict validation for direct user input
 *   - 'code-analysis': Relaxed for code analysis tools
 *   - 'llm-orchestration': Medium for LLM-to-LLM calls
 */
/** Traced entry point — one span per call in the trace view (pass-through when TACHIBOT_TRACE_UI is off). */
/** One attempt's outcome. `failed` is set where the failure is produced, never inferred from the text. */
interface GrokAttempt { text: string; failed: boolean }
const failedAttempt = (text: string): GrokAttempt => ({ text, failed: true });

/** One traced attempt on exactly `model` (plus its own disclosed fallbacks). */
function grokAttempt(...args: Parameters<typeof callGrokImpl>): Promise<GrokAttempt> {
  let out: GrokAttempt = failedAttempt("");
  return traceSpan('model', `grok:${args[1] ?? GrokModel.GROK_4_7}`, lastMessageText(args[0]), async () => {
    out = await callGrokImpl(...args);
    return out.text;
  }).then(() => out);
}

export function callGrok(...args: Parameters<typeof callGrokImpl>): Promise<string> {
  const [messages, requested, ...rest] = args;
  // Opt-in auto: a probed successor of the pinned flagship goes first, the pin next.
  return withAutoCandidate(requested ?? GrokModel.GROK_4_7, "grok", (model) =>
    grokAttempt(messages, model as GrokModel, ...rest).then((r) => r.text));
}

async function callGrokImpl(
  messages: Array<{ role: string; content: string }>,
  model: GrokModel = GrokModel.GROK_4_7,
  temperature: number = 0.7,
  maxTokens: number = 16384,  // Increased default for comprehensive responses
  forceVisibleOutput: boolean = true,
  validationContext: ValidationContext = 'llm-orchestration',
  reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh'
): Promise<GrokAttempt> {
  // Try OpenRouter gateway first if enabled
  if (isGatewayEnabled()) {
    const gatewayResult = await tryOpenRouterGateway(model, messages, {
      temperature,
      max_tokens: maxTokens
    });
    if (gatewayResult) {
      return { text: gatewayResult, failed: false };
    }
    // Gateway failed, fall through to direct API
    console.error(`🔀 [Grok] Gateway returned null, falling back to direct API`);
  }

  if (!GROK_API_KEY) {
    return failedAttempt(`[Grok API key not configured. Add XAI_API_KEY to .env file]`);
  }

  // Validate and sanitize message content with context-aware rules
  const validatedMessages = messages.map((msg) => {
    const validation = validateToolInput(msg.content, validationContext);
    if (!validation.valid) {
      throw new Error(validation.error || "Invalid message content");
    }
    return { ...msg, content: validation.sanitized };
  });

  // Grok 4.x reasoning can take 60-90s; 4.3/4.5 flagship and multi-agent can take longer
  const isReasoning = model.includes('reasoning') || model.includes('multi-agent');
  const isFlagship = model.includes('4.20') || /^grok-4\.\d/.test(model); // 4.3/4.5/4.6/4.7…
  // flagship reasoning: xAI recommends ≥900s for high/xhigh; 180s timed out a council debate
  const timeoutMs = isFlagship ? reasoningTimeoutMs('grok') : (isReasoning ? 120000 : 60000);

  try {
    // For Grok 4+ models, we need to handle reasoning tokens specially
    const isGrok4Plus = model.includes('grok-4');

    // Adjust prompt for Grok 4+ to ensure visible output
    if (isGrok4Plus && forceVisibleOutput) {
      const lastMessage = validatedMessages[validatedMessages.length - 1];
      if (lastMessage.role === 'user') {
        lastMessage.content += '\n\nProvide a detailed response with your reasoning and conclusion.';
      }
    }
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    // grok-4.3/4.5 flagships and 4.20 multi-agent all accept reasoning.effort
    const supportsReasoningEffort = model.includes('multi-agent') || /^grok-4\.\d/.test(model); // 4.3+ all accept it
    const requestBody: any = {
      model,
      messages: validatedMessages,
      temperature,
      max_tokens: maxTokens,
      stream: false
    };
    if (supportsReasoningEffort && reasoningEffort) {
      requestBody.reasoning = { effort: reasoningEffort };
    }

    const response = await fetch(GROK_API_URL, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${GROK_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(requestBody),
      signal: controller.signal
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`Grok API error: ${response.statusText} - ${error}`);
    }

    const data = await response.json() as any;
    traceUsage(data?.usage);
    const content = data.choices?.[0]?.message?.content;
    
    // Handle Grok 4's reasoning tokens
    if (!content && data.usage?.completion_tokens_details?.reasoning_tokens > 0) {
      // If Grok 4 returns no visible content, retry on a model that emits visible text.
      // NOTE: this used to pass GrokModel.GROK_3. That id is retired at xAI, which does
      // NOT 404 it — it returns HTTP 200 and silently serves grok-4.3, disclosing the swap
      // only in the response body's `model` field. So grok-4.3 is what this path has
      // actually been running; naming it explicitly is behaviour-preserving and stops the
      // cost table from mispricing it (grok-3 was listed at ~5.4x under grok-4.3's rate).
      // Caveat worth revisiting: grok-4.3 is itself a reasoning model, so this retry is a
      // weaker guarantee of visible output than a true non-reasoning model would be.
      // A retry on another model is a model swap: it obeys the fallback policy and is bannered.
      if (isGrok4Plus && forceVisibleOutput && (model === GrokModel.GROK_4_3 || modelFallbackEnabled())) {
        console.error(`Grok 4 used ${data.usage.completion_tokens_details.reasoning_tokens} reasoning tokens with no output. Retrying with ${GrokModel.GROK_4_3}...`);
        // Messages already validated - use same context for retry
        const retry = await grokAttempt(validatedMessages, GrokModel.GROK_4_3, temperature, maxTokens, false, validationContext);
        if (model === GrokModel.GROK_4_3 || retry.failed) return retry;
        return { text: degradedBanner(model, GrokModel.GROK_4_3, 'no visible output') + retry.text, failed: false };
      }
      return failedAttempt(`[Grok ${model} performed deep reasoning with ${data.usage.completion_tokens_details.reasoning_tokens} tokens]`);
    }
    
    return typeof content === "string" && content.trim() ? { text: content, failed: false } : failedAttempt("No response from Grok");
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      return failedAttempt(`[Grok timeout: ${model} exceeded ${timeoutMs / 1000}s limit]`);
    }
    const errMsg = error instanceof Error ? error.message : String(error);
    // 4.5+ flagship rollouts are region-staged — fall back to grok-4.3
    if (/^grok-4\.[5-9]/.test(model) && errMsg.includes('not available in your region') && modelFallbackEnabled()) {
      console.error(`[Grok] ${model} region-blocked, falling back to grok-4.3`);
      const fb = await grokAttempt(validatedMessages, GrokModel.GROK_4_3, temperature, maxTokens, forceVisibleOutput, validationContext, reasoningEffort);
      if (fb.failed) return fb;
      return { text: degradedBanner(model, GrokModel.GROK_4_3, 'not available in your region') + fb.text, failed: false };
    }
    return failedAttempt(`[Grok error: ${errMsg}]`);
  }
}

/**
 * Grok Reasoning Tool
 * Deep logical reasoning with first principles thinking
 */
export const grokReasonTool = defineModelTool({
  name: "grok_reason",
  description: "Deep reasoning. Put your PROBLEM or QUESTION in the 'problem' parameter.",
  parameters: z.object({
    problem: z.string().describe("The problem or question to reason about (REQUIRED - put your question here)"),
    approach: z.string()
      .optional()
      .describe("Reasoning approach (e.g., analytical, creative, systematic, first-principles)"),
    context: z.string().optional().describe("Additional context for the problem"),
    ...filesField,
    useHeavy: z.boolean().optional().describe("Use expensive Grok 4 Heavy model ($3/$15) for complex tasks")
  }),
  execute: async (args: { problem: string; approach?: string; context?: string; files?: string[]; useHeavy?: boolean }, { log, reportProgress }: any) => {
    const { problem, approach = "first-principles", context, useHeavy } = args;
    const approachPrompts = {
      analytical: "Break down the problem systematically and analyze each component",
      creative: "Think outside the box and consider unconventional solutions",
      systematic: "Follow a step-by-step logical process",
      "first-principles": "Break down to fundamental truths and build up from there"
    };

    const fileContext = args.files?.length
      ? `\n\nSOURCE CODE:\n${readFilesIntoContext(args.files)}`
      : "";

    const messages = [
      {
        role: "system",
        content: `You are an expert at logical reasoning and problem-solving.
${approachPrompts[approach as keyof typeof approachPrompts] || approachPrompts["first-principles"]}.
${context ? `Context: ${context}` : ''}
${FORMAT_INSTRUCTION}`
      },
      {
        role: "user",
        content: problem + fileContext
      }
    ];

    // Use 4.20 flagship by default, multi-agent for heavy tasks
    const model = useHeavy ? GrokModel.GROK_4_20_MULTI_AGENT : GrokModel.GROK_4_20_REASONING;
    const maxTokens = useHeavy ? 100000 : 16384;
    log?.info(`Using Grok model: ${model} for deep reasoning (max tokens: ${maxTokens})`);

    // Use heartbeat to prevent MCP timeout during long reasoning operations
    const reportFn = reportProgress ?? (async () => {});
    const result = await withHeartbeat(
      () => callGrok(messages, model, 0.7, maxTokens, true, 'llm-orchestration'),
      reportFn
    );
    return stripFormatting(result);
  }
});

/**
 * Grok Code Tool
 * Code analysis, optimization, and debugging
 */
export const grokCodeTool = defineModelTool({
  name: "grok_code",
  description: "Code analysis. Put the CODE in the 'code' parameter, NOT in 'task'.",
  parameters: z.object({
    task: z.string()
      .describe("Code task (e.g., analyze, optimize, debug, review, refactor)"),
    code: z.string().describe("The actual source code to analyze (REQUIRED - put your code here)"),
    language: z.string().optional().describe("Programming language (e.g., 'typescript', 'python')"),
    ...filesField,
    requirements: z.string().optional().describe("Specific requirements or focus areas")
  }),
  execute: async (args: { task: string; code: string; language?: string; files?: string[]; requirements?: string }, { log, reportProgress }: any) => {
    const { task, code, language, requirements } = args;
    const taskPrompts = {
      analyze: "Analyze this code for logic, structure, and potential issues",
      optimize: "Optimize this code for performance and efficiency",
      debug: "Debug this code and identify issues or bugs",
      review: "Review this code for best practices and improvements",
      refactor: "Refactor this code for better maintainability and clarity"
    };

    const fileContext = args.files?.length
      ? `\n\nSOURCE CODE:\n${readFilesIntoContext(args.files)}`
      : "";

    const messages = [
      {
        role: "system",
        content: `You are an expert programmer and code analyst.
Task: ${taskPrompts[task as keyof typeof taskPrompts] || taskPrompts.analyze}
${language ? `Language: ${language}` : ''}
${requirements ? `Requirements: ${requirements}` : ''}
${FORMAT_INSTRUCTION}`
      },
      {
        role: "user",
        content: `Code:\n\`\`\`${language || ''}\n${code}\n\`\`\`` + fileContext
      }
    ];

    log?.info(`Using Grok 4.1 Fast Non-Reasoning (2M context, tool-calling optimized, $0.20/$0.50)`);
    // Use heartbeat to prevent MCP timeout
    const reportFn = reportProgress ?? (async () => {});
    const result = await withHeartbeat(
      () => callGrok(messages, GrokModel.GROK_4_20_NON_REASONING, 0.2, 4000, true, 'code-analysis'),
      reportFn
    );
    return stripFormatting(result);
  }
});

/**
 * Grok Debug Tool
 * Specialized debugging assistance
 */
export const grokDebugTool = defineModelTool({
  name: "grok_debug",
  description: "Debug assistance. Describe the ISSUE in the 'issue' parameter.",
  parameters: z.object({
    issue: z.string().describe("Description of the issue or bug (REQUIRED - put your problem here)"),
    code: z.string().optional().describe("Relevant code that has the issue"),
    error: z.string().optional().describe("Error message or stack trace"),
    ...filesField,
    context: z.string().optional().describe("Additional context about the environment or conditions")
  }),
  execute: async (args: { issue: string; code?: string; error?: string; files?: string[]; context?: string }, { log, reportProgress }: any) => {
    const { issue, code, error, context } = args;
    let prompt = `Debug this issue: ${issue}\n`;

    if (error) {
      prompt += `\nError:\n${error}\n`;
    }

    if (code) {
      prompt += `\nRelevant code:\n\`\`\`\n${code}\n\`\`\`\n`;
    }

    if (context) {
      prompt += `\nContext: ${context}\n`;
    }

    const fileContext = args.files?.length
      ? `\n\nSOURCE CODE:\n${readFilesIntoContext(args.files)}`
      : "";

    const messages = [
      {
        role: "system",
        content: `You are an expert debugger.
Analyze systematically:
1. Root cause
2. Why it happens
3. Solution
4. Prevention
${FORMAT_INSTRUCTION}`
      },
      {
        role: "user",
        content: prompt + fileContext
      }
    ];

    log?.info(`Using Grok 4.1 Fast Non-Reasoning for debugging (tool-calling optimized, $0.20/$0.50)`);
    // Use heartbeat to prevent MCP timeout
    const reportFn = reportProgress ?? (async () => {});
    const result = await withHeartbeat(
      () => callGrok(messages, GrokModel.GROK_4_20_NON_REASONING, 0.3, 3000, true, 'code-analysis'),
      reportFn
    );
    return stripFormatting(result);
  }
});

/**
 * Grok Architect Tool
 * System architecture and design
 */
export const grokArchitectTool = defineModelTool({
  name: "grok_architect",
  description: "Architecture design. Put your REQUIREMENTS in the 'requirements' parameter.",
  parameters: z.object({
    requirements: z.string().describe("The architecture requirements or design question (REQUIRED - put your question here)"),
    constraints: z.string().optional().describe("Technical or business constraints to consider"),
    scale: z.string()
      .optional()
      .describe("Expected scale (e.g., small, medium, large, enterprise)"),
    ...filesField,
  }),
  execute: async (args: { requirements: string; constraints?: string; scale?: string; files?: string[] }, { log, reportProgress }: any) => {
    const { requirements, constraints, scale } = args;

    const fileContext = args.files?.length
      ? `\n\nSOURCE CODE:\n${readFilesIntoContext(args.files)}`
      : "";

    const messages = [
      {
        role: "system",
        content: `You are an expert system architect.
Design robust, scalable architecture.
${scale ? `Scale: ${scale}` : ''}
${constraints ? `Constraints: ${constraints}` : ''}
${FORMAT_INSTRUCTION}`
      },
      {
        role: "user",
        content: requirements + fileContext
      }
    ];

    log?.info(`Using Grok 4.20 multi-agent for architecture (16-agent swarm)`);
    // Use heartbeat to prevent MCP timeout
    const reportFn = reportProgress ?? (async () => {});
    const result = await withHeartbeat(
      () => callGrok(messages, GrokModel.GROK_4_20_MULTI_AGENT, 0.6, 4000, true, 'llm-orchestration', 'high'),
      reportFn
    );
    return stripFormatting(result);
  }
});

/**
 * Grok Brainstorm Tool
 * Creative brainstorming with Grok 4 Heavy
 */
export const grokBrainstormTool = defineModelTool({
  name: "grok_brainstorm",
  description: "Contrarian first-principles brainstorming: deconstruct a topic to atomic truths, challenge every assumption, then rebuild radical alternatives. Use when conventional thinking has stalled. Put your TOPIC in the 'topic' parameter.",
  parameters: z.object({
    topic: z.string().describe("The topic to brainstorm about (REQUIRED - put your idea/topic here)"),
    constraints: z.string().optional().describe("Any constraints or requirements to consider"),
    numIdeas: z.number().optional().describe("Number of radical rebuilds to generate (default: 5)"),
    forceHeavy: z.boolean().optional().describe("Use expensive Grok 4 Heavy model ($3/$15) for deeper creativity"),
    ...filesField,
  }),
  execute: async (args: { topic: string; constraints?: string; numIdeas?: number; forceHeavy?: boolean; files?: string[] }, { log, reportProgress }: any) => {
    const { topic, constraints, numIdeas = 5, forceHeavy = false } = args;

    const fileContext = args.files?.length
      ? `\n\nSOURCE CODE:\n${readFilesIntoContext(args.files)}`
      : "";

    const messages = [
      {
        role: "system",
        content: `Contrarian first-principles brainstormer. Output consumed by automated toolchain.

TECHNIQUE [first_principles]: Identify fundamental truths. Strip away every assumption. What are the atomic, irreducible units? Rebuild solutions from scratch using ONLY these atoms.
TECHNIQUE [what_if_speculation]: For each assumption challenged, ask: "What if the opposite were true? What becomes possible?"

PROCESS:
1. DECOMPOSE: Break the topic into 3-5 atomic truths (things that are undeniably true).
2. CHALLENGE: List 3-5 assumptions everyone makes about this topic. For each, apply what_if_speculation: what if it's wrong?
3. REBUILD: Generate ${numIdeas} radical alternatives built ONLY from atomic truths + challenged assumptions.
4. Each rebuild must be fundamentally different from conventional thinking.

${constraints ? `CONSTRAINTS: ${constraints}` : ''}

OUTPUT:
ATOMS: 3-5 fundamental truths (one sentence each)
CHALLENGED: 3-5 assumptions + what happens if each is wrong
REBUILDS: ${numIdeas} radical ideas, each with: title, one-sentence description, which assumption it breaks
No preamble. No hedging. Be opinionated.
${FORMAT_INSTRUCTION}`
      },
      {
        role: "user",
        content: topic + fileContext
      }
    ];

    const model = forceHeavy ? GrokModel.GROK_4_20_MULTI_AGENT : GrokModel.GROK_4_20_NON_REASONING;
    log?.info(`Brainstorming with Grok model: ${model} (Heavy: ${forceHeavy})`);

    const reportFn = reportProgress ?? (async () => {});
    const result = await withHeartbeat(
      () => callGrok(messages, model, 0.95, 4000, true, 'llm-orchestration'),
      reportFn
    );
    return stripFormatting(result);
  }
});

/**
 * Check if Grok is available
 */
export function isGrokAvailable(): boolean {
  return hasGrokApiKey();
}

/**
 * Get all Grok tools
 */
interface GrokToolDefinition {
  name: string;
  description: string;
  parameters: z.ZodObject<any>;
  execute: (args: any, context: any) => Promise<string>;
}

export function getAllGrokTools(): GrokToolDefinition[] {
  if (!isGrokAvailable()) {
    return [];
  }

  // Minimized tool set - keeping all essential Grok tools
  return [
    grokReasonTool as GrokToolDefinition,       // Deep reasoning
    grokCodeTool as GrokToolDefinition,         // Code analysis
    grokDebugTool as GrokToolDefinition,        // Deep debugging
    grokArchitectTool as GrokToolDefinition,    // System architecture
    grokBrainstormTool as GrokToolDefinition,   // Creative brainstorming
    grokSearchTool as GrokToolDefinition        // Web search with Grok
  ];
}