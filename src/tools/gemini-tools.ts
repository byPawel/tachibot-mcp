/**
 * Gemini Tools Implementation
 * Provides all Gemini capabilities directly in tachibot-mcp
 * No need for separate gemini-mcp server
 */

import { withAutoCandidate } from "../models/auto-call.js";
import { z } from "zod";
import { isProviderLocked } from "../utils/api-keys.js";
import { config } from "dotenv";
import * as path from "path";
import { fileURLToPath } from "url";
import { validateToolInput, ValidationContext } from "../utils/input-validator.js";
import { isProviderFailure } from "../utils/provider-failure.js";
import { modelFallbackEnabled, isBillingFailure, describeFailure, degradedBanner } from "../utils/fallback-policy.js";
import { GEMINI_MODELS } from "../config/model-constants.js";
import { tryOpenRouterGateway, isGatewayEnabled } from "../utils/openrouter-gateway.js";
import { stripFormatting } from "../utils/format-stripper.js";
import { FORMAT_INSTRUCTION } from "../utils/format-constants.js";
import {
  JUDGE_MODE_INSTRUCTIONS,
  JUDGE_METHOD,
  JUDGE_EPISTEMIC_LIMIT,
  JUDGE_BIAS_CONTROLS,
  JUDGE_FORMAT_EXCEPTION,
} from "../utils/judge-constants.js";
import { withHeartbeat } from "../utils/streaming-helper.js";
import { getTimeoutConfig } from "../config/timeout-config.js";
import { readFilesIntoContext } from "../utils/file-reader.js";
import { defineModelTool } from "./factory/define-model-tool.js";
import { filesField } from "./factory/base-schemas.js";
import { traceSpan, traceUsage } from "../utils/trace-bus.js";
import { composeSystemPrompt } from "../prompts/variants.js";
// Note: renderOutput is applied centrally in server.ts safeAddTool() - no need to import here

// Load .env here rather than relying on a sibling module to have done it.
//
// The old comment claimed "dotenv is loaded in server.ts before any imports". That is not
// true: server.ts is a 12-line bin dispatcher with ZERO static imports and no dotenv call
// at all, and server-main.ts's dotenvConfig({override:true}) runs in its module BODY —
// which ESM evaluates AFTER the entire static import graph, so it cannot reach the
// module-scope capture below.
//
// What actually made this work was import ORDER inside registry.ts: grok-tools.js (:43)
// calls config() at module scope, eleven lines before gemini-tools.js (:53) is reached, so
// process.env happened to be populated by the time we read it. Demonstrated:
//
//   import openrouter-tools alone      -> isOpenRouterAvailable() === false
//   import grok-tools first, then it   -> isOpenRouterAvailable() === true
//
// That coupling is invisible and load-bearing: reordering registry's imports, or dropping
// grok-tools, would silently unregister every Gemini tool. Loading dotenv here makes this
// module self-sufficient. Non-override, matching every other tool module, so an ambient
// var still wins — that precedence is deliberate (12-factor) and unchanged.
const __gtFilename = fileURLToPath(import.meta.url);
const __gtDirname = path.dirname(__gtFilename);
config({ path: path.resolve(__gtDirname, '../../../.env') });

// Gemini API configuration
const GEMINI_API_KEY = process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY;
const GEMINI_API_URL = "https://generativelanguage.googleapis.com/v1beta";

/**
 * Call Gemini API directly
 * @param validationContext - Context for input validation (default: 'llm-orchestration')
 *   - 'user-input': Strict validation for direct user input
 *   - 'code-analysis': Relaxed for code analysis tools
 *   - 'llm-orchestration': Medium for LLM-to-LLM calls
 */
/** Pull RetryInfo.retryDelay ("37s") out of a Google error body. Null when absent — and
 *  absence is itself a signal: Google omits RetryInfo for plan/daily caps, so a 429 with
 *  no retryDelay generally means waiting will not help. */
export function parseRetryDelayMs(body: string): number | null {
  const m = body.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/);
  return m ? Math.ceil(parseFloat(m[1]) * 1000) : null;
}

/** Transient statuses worth retrying, as they appear in the marker string we get back. */
const GEMINI_RETRYABLE =
  /\b(429|500|502|503|504|Too Many Requests|RESOURCE_EXHAUSTED|UNAVAILABLE|overloaded|Internal Server Error|Service Unavailable)\b/i;

const GEMINI_MAX_ATTEMPTS = 3;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Public entry point: retry transient Gemini failures, then degrade to the Flash tier.
 *
 * Previously a single 429 killed the call outright — no retry, no fallback — which for the
 * jury/council/diff_review/plan_critique judges meant the whole panel ran and billed and
 * then died at synthesis. Two stages here:
 *
 *   1. Retry on transient statuses, honouring RetryInfo.retryDelay when Google supplies it
 *      and using exponential backoff when it doesn't.
 *   2. Fall back Pro -> Flash. This helps when the cap is specific to the Pro PREVIEW model
 *      (preview models carry their own tighter quotas) but NOT when the key's whole quota
 *      is exhausted, since both tiers draw on it. Verified Aug 12 2026: with the key capped,
 *      3.6 Flash 429s too. That limitation is why judges also need a cross-provider stage,
 *      which lives in utils/judge-runner.ts rather than here — a Gemini helper silently
 *      answering as GPT would be a surprise to every other caller.
 */
/** Traced entry point — one span per call in the trace view (pass-through when TACHIBOT_TRACE_UI is off). */
export function callGemini(...args: Parameters<typeof callGeminiImpl>): Promise<string> {
  const [prompt, requested, ...rest] = args;
  // Opt-in auto: a probed successor of the pinned Pro model goes first, the pin next.
  return withAutoCandidate(requested ?? GEMINI_MODELS.GEMINI_3_PRO, "gemini", (model) =>
    traceSpan('model', `gemini:${model}`, prompt, () => callGeminiImpl(prompt, model, ...rest)));
}

async function callGeminiImpl(
  prompt: string,
  model: string = GEMINI_MODELS.GEMINI_3_PRO,
  systemPrompt?: string,
  temperature: number = 0.7,
  validationContext: ValidationContext = 'llm-orchestration',
  maxTokens: number = 18000
): Promise<string> {
  let last = "";
  for (let attempt = 1; attempt <= GEMINI_MAX_ATTEMPTS; attempt++) {
    last = await callGeminiAttempt(prompt, model, systemPrompt, temperature, validationContext, maxTokens);
    if (!isProviderFailure(last) || !GEMINI_RETRYABLE.test(last)) break;
    if (attempt === GEMINI_MAX_ATTEMPTS) break;
    const suggested = parseRetryDelayMs(last);
    const delay = Math.min(suggested ?? 1000 * 2 ** (attempt - 1), 15000);
    console.error(`⏳ [Gemini] ${model} transient failure (attempt ${attempt}/${GEMINI_MAX_ATTEMPTS}), retrying in ${delay}ms`);
    await sleep(delay);
  }

  // Gemini 4 Pro tier (Carbon, Neon, the deprecated Argon) -> gemini-3.1-pro-preview, on ANY failure:
  // a key/region without access gets a non-retryable 403/404 that the Flash stage below would skip.
  // The result carries a [degraded: …] banner naming the model that ACTUALLY answered and
  // why (judge-runner reports it), and a double failure keeps BOTH errors. Skipped when
  // TACHI_MODEL_FALLBACK=off or the failure is billing (another model bills the same key).
  const mayFallBack = isProviderFailure(last) && modelFallbackEnabled() && !isBillingFailure(last);
  if (mayFallBack && GEMINI_4_PRO_TIER.has(model)) {
    console.error(`🔻 [Gemini] ${model} failed, falling back to ${GEMINI_MODELS.GEMINI_3_1_PRO}`);
    const fb = await callGemini(prompt, GEMINI_MODELS.GEMINI_3_1_PRO, systemPrompt, temperature, validationContext, maxTokens);
    if (isProviderFailure(fb)) {
      return `[Gemini error: ${model} failed (${firstLine(last)}); fallback ${GEMINI_MODELS.GEMINI_3_1_PRO} failed too (${firstLine(fb)})]`;
    }
    // 3.1 Pro may itself have degraded to Flash — keep the innermost answering model
    const inner = parseDegradedBanner(fb);
    const reason = describeFailure(last) + (inner ? `; ${GEMINI_MODELS.GEMINI_3_1_PRO} also degraded` : "");
    return degradedBanner(model, inner?.answeredBy ?? GEMINI_MODELS.GEMINI_3_1_PRO, reason) + (inner ? inner.body : fb);
  }

  // Same-provider degrade: Pro -> Flash. Skipped when Flash was already the request.
  if (mayFallBack && GEMINI_RETRYABLE.test(last) && model !== GEMINI_MODELS.FLASH) {
    console.error(`🔻 [Gemini] ${model} exhausted, degrading to ${GEMINI_MODELS.FLASH}`);
    const flash = await callGeminiAttempt(prompt, GEMINI_MODELS.FLASH, systemPrompt, temperature, validationContext, maxTokens);
    if (!isProviderFailure(flash)) {
      return degradedBanner(model, GEMINI_MODELS.FLASH, describeFailure(last)) + flash;
    }
  }

  return last;
}

const firstLine = (s: string): string => s.trim().split("\n")[0].slice(0, 300);

/** Gemini 4 reasoning models that fall back to gemini-3.1-pro-preview when they fail. */
const GEMINI_4_PRO_TIER: ReadonlySet<string> = new Set([
  GEMINI_MODELS.GEMINI_4_CARBON,
  GEMINI_MODELS.GEMINI_4_NEON,
  GEMINI_MODELS.GEMINI_4_ARGON,
]);

/** Parse callGemini's leading "[degraded: X unavailable, answered by Y]" banner. */
export function parseDegradedBanner(text: string): { answeredBy: string; body: string } | null {
  const m = /^\[degraded: [^\]]*answered by ([^\]\s]+)\]\n\n/.exec(text);
  return m ? { answeredBy: m[1], body: text.slice(m[0].length) } : null;
}

async function callGeminiAttempt(
  prompt: string,
  model: string = GEMINI_MODELS.GEMINI_3_PRO,
  systemPrompt?: string,
  temperature: number = 0.7,
  validationContext: ValidationContext = 'llm-orchestration',
  maxTokens: number = 18000
): Promise<string> {
  // Argon caps output at 32K (Carbon/Neon and 3.x Pro/Flash: 65K) — clamp rather than 400
  if (model === GEMINI_MODELS.GEMINI_4_ARGON) maxTokens = Math.min(maxTokens, 32768);
  // Try OpenRouter gateway first if enabled
  if (isGatewayEnabled()) {
    const messages = [
      ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
      { role: 'user', content: prompt }
    ];
    const gatewayResult = await tryOpenRouterGateway(model, messages, {
      temperature,
      max_tokens: maxTokens
    });
    if (gatewayResult) {
      return gatewayResult;
    }
    // Gateway failed, fall through to direct API
    console.error(`🔀 [Gemini] Gateway returned null, falling back to direct API`);
  }

  if (!GEMINI_API_KEY) {
    return `[Gemini API key not configured. Add GOOGLE_API_KEY to .env file]`;
  }

  // Validate and sanitize prompt with context-aware rules
  const promptValidation = validateToolInput(prompt, validationContext);
  if (!promptValidation.valid) {
    return `[Error: ${promptValidation.error}]`;
  }
  const sanitizedPrompt = promptValidation.sanitized;

  // Validate and sanitize system prompt if provided
  let sanitizedSystemPrompt = systemPrompt;
  if (systemPrompt) {
    const systemValidation = validateToolInput(systemPrompt, validationContext);
    if (!systemValidation.valid) {
      return `[Error: ${systemValidation.error}]`;
    }
    sanitizedSystemPrompt = systemValidation.sanitized;
  }

  try {
    const url = `${GEMINI_API_URL}/models/${model}:generateContent?key=${GEMINI_API_KEY}`;

    const requestBody = {
      contents: [
        {
          parts: [
            {
              text: sanitizedSystemPrompt
                ? `${sanitizedSystemPrompt}\n\nUser request: ${sanitizedPrompt}\n\nProvide your complete response as visible text:`
                : `${sanitizedPrompt}\n\nProvide a complete, detailed response as visible text:`
            }
          ]
        }
      ],
      generationConfig: {
        temperature,
        maxOutputTokens: maxTokens,  // Default 6k, can be overridden per-call
        candidateCount: 1,
        topK: 40,
        topP: 0.95,
        stopSequences: []
      },
      // Configure safety settings to prevent false positives on technical content
      // BLOCK_ONLY_HIGH allows code blocks, technical terms, and LLM-to-LLM content
      safetySettings: [
        {
          category: "HARM_CATEGORY_HARASSMENT",
          threshold: "BLOCK_ONLY_HIGH"
        },
        {
          category: "HARM_CATEGORY_HATE_SPEECH",
          threshold: "BLOCK_ONLY_HIGH"
        },
        {
          category: "HARM_CATEGORY_SEXUALLY_EXPLICIT",
          threshold: "BLOCK_ONLY_HIGH"
        },
        {
          category: "HARM_CATEGORY_DANGEROUS_CONTENT",
          threshold: "BLOCK_ONLY_HIGH"
        }
      ]
    };

    const controller = new AbortController();
    const timeouts = getTimeoutConfig();
    const timeoutId = setTimeout(() => controller.abort(), timeouts.gemini);

    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(requestBody),
      signal: controller.signal
    });
    clearTimeout(timeoutId);

    if (!response.ok) {
      // Keep the BODY, not just statusText. Google puts the useful part there: which quota
      // was hit, and a RetryInfo.retryDelay when the limit is a transient per-minute
      // throttle rather than a plan/daily cap. Discarding it (as this did) turned every
      // failure into an indistinguishable "Too Many Requests".
      const body = await response.text().catch(() => "");
      const err: any = new Error(
        `Gemini API error: ${response.statusText}${body ? ` - ${body.slice(0, 400)}` : ""}`,
      );
      err.status = response.status;
      err.retryAfterMs = parseRetryDelayMs(body);
      throw err;
    }

    const data = await response.json() as any;
    traceUsage(data?.usageMetadata);

    // Debug logging for response structure
    if (!data.candidates?.[0]?.content?.parts?.[0]?.text) {
      console.warn('Gemini response missing text:', JSON.stringify(data, null, 2).substring(0, 500));
    }

    // Check for safety blocking BEFORE trying to extract text
    const candidate = data.candidates?.[0];
    if (candidate?.finishReason === 'SAFETY') {
      const safetyRatings = candidate.safetyRatings || [];
      const blockedCategories = safetyRatings
        .filter((r: any) => r.probability === 'HIGH' || r.probability === 'MEDIUM')
        .map((r: any) => r.category.replace('HARM_CATEGORY_', ''))
        .join(', ');

      return `[Gemini blocked response due to safety filters: ${blockedCategories || 'SAFETY'}. This is likely a false positive with technical content. The safety settings have been configured to BLOCK_ONLY_HIGH, but Gemini may still flag certain patterns. Try rephrasing the prompt or removing potentially sensitive keywords.]`;
    }

    // Handle different response structures
    const text = candidate?.content?.parts?.[0]?.text;

    // Extract and log token usage for cost tracking
    const usage = data.usageMetadata;
    if (usage) {
      const promptTokens = usage.promptTokenCount || 0;
      const outputTokens = usage.candidatesTokenCount || 0;
      const totalTokens = usage.totalTokenCount || 0;
      const thinkingTokens = usage.thoughtsTokenCount || 0;

      console.error(`📊 Gemini tokens: ${promptTokens} input, ${outputTokens} output${thinkingTokens > 0 ? `, ${thinkingTokens} thinking` : ''}, ${totalTokens} total`);
    }

    if (!text) {
      // Check if Gemini used only thinking tokens
      if (data.usageMetadata?.thoughtsTokenCount > 0 && !text) {
        return "[Gemini used thinking tokens but produced no output. Try a more specific prompt.]";
      }
      return "No response from Gemini";
    }

    return text;
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      return `[Gemini timeout: Request exceeded ${getTimeoutConfig().gemini / 1000}s. Model: ${model}]`;
    }
    return `[Gemini error: ${error instanceof Error ? error.message : String(error)}]`;
  }
}

/**
 * Gemini Query Tool
 * Direct querying of Gemini models for general information
 */
export const geminiQueryTool = defineModelTool({
  name: "gemini_query",
  description: "Query Gemini. Put your PROMPT in the 'prompt' parameter.",
  parameters: z.object({
    prompt: z.string().describe("Your question or request (REQUIRED - put your question here)"),
    model: z.enum(["gemini-3", "pro", "flash"])
      .optional()
      .default("gemini-3")
      .describe("Model variant - must be one of: gemini-3 (default), pro, flash"),
    ...filesField
  }),
  execute: async (args: { prompt: string; model?: string; files?: string[] }, { log, reportProgress }: any) => {
    let model: string = GEMINI_MODELS.GEMINI_3_PRO; // Default to Gemini 3
    if (args.model === "flash") {
      model = GEMINI_MODELS.FLASH;
    } else if (args.model === "pro") {
      model = GEMINI_MODELS.PRO;
    }
    // Skip validation - queries may contain code or LLM-generated content
    const fileContext = args.files?.length ? `\n\nSOURCE CODE:\n${readFilesIntoContext(args.files)}` : "";
    const reportFn = reportProgress ?? (async () => {});
    const result = await withHeartbeat(
      () => callGemini(args.prompt + fileContext, model, undefined, 0.7, 'llm-orchestration'),
      reportFn
    );
    return stripFormatting(result);
  }
});

/**
 * Gemini Brainstorm Tool
 * Collaborative problem-solving and ideation
 *
 * Note: skipValidation is used for internal LLM-to-LLM calls where input
 * has already been validated at the MCP entry point (server.ts).
 */
export const geminiBrainstormTool = defineModelTool({
  name: "gemini_brainstorm",
  description: "Convergent synthesis: cluster, refine, and prioritize raw ideas into structured hierarchies. Use AFTER divergent ideation to organize and rank ideas by impact/feasibility. Put your PROMPT in the 'prompt' parameter.",
  parameters: z.object({
    prompt: z.string().describe("The ideas or topic to organize and refine (REQUIRED - put raw ideas or topic here)"),
    claudeThoughts: z.string().optional().describe("Claude's initial thoughts or raw ideas to cluster and refine"),
    maxClusters: z.number().optional().default(5).describe("Number of idea clusters to create (default: 5)"),
    ...filesField
  }),
  execute: async (args: { prompt: string; claudeThoughts?: string; maxClusters?: number; files?: string[] }, { log, reportProgress }: any) => {
    const systemPrompt = `Convergent synthesis engine. Output consumed by automated toolchain.

TASK: Cluster and refine ideas into ${args.maxClusters || 5} prioritized groups.

TECHNIQUE [integration_reflection]: Synthesize convergent themes across all inputs. Find meta-patterns. Identify where different approaches complement each other.
TECHNIQUE [pattern_recognition]: Identify recurring themes, cause-and-effect relationships, structural similarities across domains, and anomalies.
TECHNIQUE [feasibility_analysis]: Rank by technical feasibility, economic viability, time requirements, and risk assessment.

PROCESS:
1. Extract all distinct ideas from the input.
2. Apply pattern_recognition: find recurring themes, causal links, cross-domain parallels.
3. Cluster ideas into ${args.maxClusters || 5} groups by theme.
4. Apply feasibility_analysis: within each cluster, rank by impact * feasibility.
5. Apply integration_reflection: synthesize the meta-pattern across clusters.
6. For each cluster: name, top ideas, combined score (1-10).

${args.claudeThoughts ? `PRIOR ANALYSIS TO BUILD ON:\n${args.claudeThoughts}` : ''}

OUTPUT:
Per cluster: Name | Score (1-10) | Top ideas (ranked) | Key insight
Final: Which cluster has highest expected value and why. State the meta-pattern.
No preamble. Structured output only.
${FORMAT_INSTRUCTION}`;

    const fileContext = args.files?.length
      ? `\n\nSOURCE CODE:\n${readFilesIntoContext(args.files)}`
      : "";

    const reportFn = reportProgress ?? (async () => {});
    const response = await withHeartbeat(
      () => callGemini(args.prompt + fileContext, GEMINI_MODELS.GEMINI_3_PRO, systemPrompt, 0.7, 'llm-orchestration'),
      reportFn
    );

    return stripFormatting(response);
  }
});

/**
 * Gemini Analyze Code Tool
 * Code quality and performance analysis
 */
export const geminiAnalyzeCodeTool = defineModelTool({
  name: "gemini_analyze_code",
  description: "Analyze code for bugs, quality, security, or performance issues. Put the CODE in the 'code' parameter, NOT in 'focus'.",
  parameters: z.object({
    code: z.string().describe("The actual source code to analyze (REQUIRED - put your code here)"),
    language: z.string().optional().describe("Programming language (e.g., 'typescript', 'python')"),
    ...filesField,
    focus: z.string().optional().default("general").describe("Analysis focus (e.g., quality, security, performance, bugs, general)")
  }),
  execute: async (args: { code: string; language?: string; files?: string[]; focus?: string }, { log, reportProgress }: any) => {
    const focusPrompts: Record<string, string> = {
      quality: "Focus on code quality, readability, and best practices",
      security: "Focus on security vulnerabilities and potential exploits",
      performance: "Focus on performance bottlenecks and optimization opportunities",
      bugs: "Focus on finding bugs, logic errors, and edge cases",
      general: "Provide a comprehensive analysis covering all aspects"
    };

    const focusText = focusPrompts[args.focus || 'general'] || `Focus on: ${args.focus}`;
    const systemPrompt = `Expert code reviewer. ${args.language || ''} code.
${focusText}.
${FORMAT_INSTRUCTION}`;

    const fileContext = args.files?.length
      ? `\n\nSOURCE CODE:\n${readFilesIntoContext(args.files)}`
      : "";

    // Skip validation - code analysis naturally contains patterns that trigger false positives
    const reportFn = reportProgress ?? (async () => {});
    const result = await withHeartbeat(
      () => callGemini(
        `Analyze this code:\n\n\`\`\`${args.language || ''}\n${args.code}\n\`\`\`${fileContext}`,
        GEMINI_MODELS.GEMINI_3_PRO,
        systemPrompt,
        0.3,
        'llm-orchestration'
      ),
      reportFn
    );
    return stripFormatting(result);
  }
});

/**
 * Gemini Analyze Text Tool
 * Text analysis and sentiment detection
 */
export const geminiAnalyzeTextTool = defineModelTool({
  name: "gemini_analyze_text",
  description: "Rhetorical analysis: dissect arguments for bias, logical fallacies, and persuasion tactics. Use for evaluating claims, detecting manipulation, or understanding argument structure. Put the TEXT in the 'text' parameter.",
  parameters: z.object({
    text: z.string().describe("The text to analyze (REQUIRED - put your text here)"),
    ...filesField,
    type: z.string()
      .optional()
      .default("rhetoric")
      .describe("Analysis type: rhetoric (bias/fallacies/persuasion), sentiment, summary, entities, key-points")
  }),
  execute: async (args: { text: string; files?: string[]; type?: string }, { log, reportProgress }: any) => {
    const analysisPrompts: Record<string, string> = {
      rhetoric: `TECHNIQUE [systematic_analysis]: Break down into components, examine relationships and dependencies, identify patterns, evaluate strengths/weaknesses.
TECHNIQUE [alternative_perspectives]: Analyze from 5 angles: naive reader, skeptical scientist, persuasion expert, logician, affected stakeholder.

PROCESS:
1. Identify the core claim(s) and thesis.
2. Map argument structure: premises → reasoning → conclusions.
3. Apply systematic_analysis: decompose into logical components, find dependencies.
4. Detect fallacies: ad hominem, straw man, false dichotomy, appeal to authority, etc.
5. Identify bias signals: loaded language, omitted context, false balance, cherry-picked data.
6. Map persuasion tactics: ethos (credibility), pathos (emotion), logos (logic).
7. Apply alternative_perspectives: how would each angle evaluate this text?

OUTPUT:
- CLAIMS: Core claims extracted
- STRUCTURE: Argument map (premises → conclusion)
- FALLACIES: Each with name, location in text, severity (critical/moderate/minor)
- BIAS: Direction, evidence, confidence (high/medium/low)
- PERSUASION: Tactics used with examples
- VERDICT: Overall reliability score (1-10) with justification`,
      sentiment: "Analyze the sentiment (positive, negative, neutral) with confidence scores",
      summary: "Provide a concise summary of the main points",
      entities: "Extract all named entities (people, places, organizations, etc.)",
      "key-points": "Identify and list the key points and main arguments"
    };

    const analysisText = analysisPrompts[args.type || 'rhetoric'] || `Perform ${args.type} analysis`;
    const systemPrompt = `Rhetorical analysis engine. Output consumed by automated toolchain.
${analysisText}
No preamble. Structured output only.
${FORMAT_INSTRUCTION}`;

    const fileContext = args.files?.length
      ? `\n\nSOURCE CODE:\n${readFilesIntoContext(args.files)}`
      : "";

    const reportFn = reportProgress ?? (async () => {});
    const result = await withHeartbeat(
      () => callGemini(
        `Analyze this text:\n\n${args.text}${fileContext}`,
        GEMINI_MODELS.GEMINI_3_PRO,
        systemPrompt,
        0.3,
        'llm-orchestration'
      ),
      reportFn
    );
    return stripFormatting(result);
  }
});

/**
 * Gemini Summarize Tool
 * Content summarization at different levels
 */
export const geminiSummarizeTool = defineModelTool({
  name: "gemini_summarize",
  description: "Summarization. Put the CONTENT in the 'content' parameter.",
  parameters: z.object({
    content: z.string().describe("The content to summarize (REQUIRED - put your text here)"),
    length: z.enum(["brief", "moderate", "detailed"])
      .optional()
      .default("moderate")
      .describe("Summary length - must be one of: brief, moderate, detailed"),
    format: z.enum(["paragraph", "bullet-points", "outline"])
      .optional()
      .default("paragraph")
      .describe("Output format - must be one of: paragraph, bullet-points, outline"),
    ...filesField
  }),
  execute: async (args: { content: string; length?: string; format?: string; files?: string[] }, { log, reportProgress }: any) => {
    const lengthGuides = {
      brief: "1-2 sentences capturing the essence",
      moderate: "1-2 paragraphs with main points",
      detailed: "Comprehensive summary preserving important details"
    };

    const formatGuides = {
      paragraph: "Write in paragraph form",
      "bullet-points": "Use bullet points for each main idea",
      outline: "Create a hierarchical outline structure"
    };

    const systemPrompt = `Create a ${args.length} summary. ${lengthGuides[(args.length as keyof typeof lengthGuides) || 'moderate']}.
${formatGuides[(args.format as keyof typeof formatGuides) || 'paragraph']}.

Focus on:
- Main ideas and key arguments
- Important facts and figures
- Conclusions and implications
${FORMAT_INSTRUCTION}`;

    // Skip validation for internal summarization calls
    const fileContext = args.files?.length ? `\n\nSOURCE CODE:\n${readFilesIntoContext(args.files)}` : "";
    const reportFn = reportProgress ?? (async () => {});
    const result = await withHeartbeat(
      () => callGemini(
        `Summarize this content:\n\n${args.content}` + fileContext,
        GEMINI_MODELS.GEMINI_3_PRO,
        systemPrompt,
        0.3,
        'llm-orchestration'
      ),
      reportFn
    );
    return stripFormatting(result);
  }
});

/**
 * Gemini Image Prompt Tool
 * Create detailed prompts for image generation
 */
export const geminiImagePromptTool = defineModelTool({
  name: "gemini_image_prompt",
  description: "Image prompt generation. Put the DESCRIPTION in the 'description' parameter.",
  parameters: z.object({
    description: z.string().describe("What you want in the image (REQUIRED - describe the image)"),
    style: z.string().optional().describe("Artistic style (e.g., 'watercolor', 'photorealistic')"),
    mood: z.string().optional().describe("Mood or atmosphere (e.g., 'serene', 'dramatic')"),
    details: z.string().optional().describe("Additional details to include")
  }),
  execute: async (args: { description: string; style?: string; mood?: string; details?: string }, { log, reportProgress }: any) => {
    const systemPrompt = `You are an expert at creating detailed image generation prompts.
Transform the user's description into a detailed, effective prompt for image generation.

Include:
1. Clear subject description
2. Artistic style and technique
3. Lighting and atmosphere
4. Composition and perspective
5. Color palette
6. Additional details for richness

Make it specific and visually descriptive.
${FORMAT_INSTRUCTION}`;

    const userPrompt = `Create an image prompt for: ${args.description}
${args.style ? `Style: ${args.style}` : ''}
${args.mood ? `Mood: ${args.mood}` : ''}
${args.details ? `Additional details: ${args.details}` : ''}`;

    // Skip validation for creative content generation
    const reportFn = reportProgress ?? (async () => {});
    const result = await withHeartbeat(
      () => callGemini(userPrompt, GEMINI_MODELS.GEMINI_3_PRO, systemPrompt, 0.7, 'llm-orchestration'),
      reportFn
    );
    return stripFormatting(result);
  }
});

/**
 * Gemini Judge Tool
 * Multi-perspective evaluation and synthesis (LLM-as-a-Judge)
 * Based on: Gu et al. "A Survey on LLM-as-a-Judge" (arXiv:2411.15594)
 * - CoT reasoning for evaluation quality
 * - Multi-trait decomposition across dimensions
 * - Position bias mitigation (don't favor first/last)
 * - Extract-then-synthesize (not pick-a-winner)
 */
export const geminiJudgeTool = defineModelTool({
  name: "gemini_judge",
  description: "Evaluate and synthesize multiple AI perspectives into a unified verdict. Put CONTENT in the 'perspectives' parameter.",
  parameters: z.object({
    perspectives: z.string().describe("The multiple AI perspectives/analyses to evaluate and synthesize (REQUIRED - put your content here)"),
    query: z.string().optional().describe("Fallback: content to judge (use 'perspectives' instead)"),
    text: z.string().optional().describe("Fallback: content to judge (use 'perspectives' instead)"),
    question: z.string().optional().describe("The original question being judged"),
    mode: z.enum(["synthesize", "evaluate", "rank", "resolve"])
      .optional()
      .default("synthesize")
      .describe("Judge mode: synthesize (merge best), evaluate (score each), rank (order by quality), resolve (settle conflicts)"),
    ...filesField
  }),
  execute: async (args: {
    perspectives?: string;
    query?: string;
    text?: string;
    question?: string;
    mode?: string;
    files?: string[];
  }, { log, reportProgress }: any) => {
    // Resolve perspectives from fallback params (AI clients sometimes use wrong param name)
    const perspectives = args.perspectives || args.query || args.text;
    if (!perspectives) {
      return "Error: No content provided. Pass perspectives to judge in the 'perspectives' parameter.";
    }
    args.perspectives = perspectives;
    const systemPrompt = `You are the presiding judge over a set of AI perspectives.
Evaluate them with intellectual rigor and fairness.

${JUDGE_MODE_INSTRUCTIONS[args.mode || 'synthesize']}

${JUDGE_METHOD}

${JUDGE_EPISTEMIC_LIMIT}

${JUDGE_BIAS_CONTROLS}

OUTPUT STRUCTURE:
🧠 SUB-CLAIMS ───
The 2-5 claims the perspectives turn on, each tagged AGREED / CONTESTED / UNVERIFIED

🧠 PER-PERSPECTIVE ───
What each one uniquely contributes, and its weakest point

🧠 RESOLUTION ───
Each CONTESTED sub-claim settled, with the reasoning that settled it and a
confidence level. Include the counter-case you tested and why it failed.

🧠 VERDICT ───
The unified answer. State plainly if it is not better than the best single input.

${FORMAT_INSTRUCTION}
${JUDGE_FORMAT_EXCEPTION}`;

    const userPrompt = args.question
      ? `QUESTION: ${args.question}\n\nPERSPECTIVES TO JUDGE:\n${args.perspectives}`
      : args.perspectives;

    const fileContext = args.files?.length
      ? `\n\nSOURCE CODE:\n${readFilesIntoContext(args.files)}`
      : "";

    const reportFn = reportProgress ?? (async () => {});
    const result = await withHeartbeat(
      () => callGemini(userPrompt + fileContext, GEMINI_MODELS.GEMINI_3_PRO, systemPrompt, 0.3, 'llm-orchestration'),
      reportFn
    );
    return stripFormatting(result);
  }
});

/**
 * Gemini Search Tool
 * Web search using Google Search grounding
 * Uses google_search_retrieval with dynamic retrieval config
 */
/** Pure prompt builder for gemini_search — exported for tests and `tachibot config prompts`. */
export function buildGeminiSearchPrompt(recencyPrompt: string): string {
  return composeSystemPrompt(`You are a research assistant with access to Google Search.
Search the web to answer the user's query with accurate, up-to-date information.
${recencyPrompt}

IMPORTANT:
- Always cite your sources with URLs
- Include publication dates when available
- If information seems outdated, note it
- Synthesize information from multiple sources when possible`,
    "search", process.env, undefined, { format: false },
  );
}

export const geminiSearchTool = defineModelTool({
  name: "gemini_search",
  description: "Web search via Gemini with Google Search grounding",
  parameters: z.object({
    query: z.string().describe("Search query"),
    recency: z.enum(["hour", "day", "week", "month", "year", "any"]).optional().default("any")
      .describe("Prefer results from this time range (enforced via prompt)"),
    mode: z.enum(["dynamic", "on", "off"]).optional().default("on")
      .describe("Search mode: 'on' always searches, 'dynamic' lets model decide, 'off' disables"),
    dynamicThreshold: z.number().min(0).max(1).optional().default(0.7)
      .describe("Confidence threshold for dynamic mode (0-1)")
  }),
  execute: async (args: {
    query: string;
    recency?: string;
    mode?: string;
    dynamicThreshold?: number;
  }, { log, reportProgress }: any) => {
    if (!GEMINI_API_KEY) {
      return `[Gemini API key not configured. Add GOOGLE_API_KEY to .env file]`;
    }

    // Build recency instruction for prompt
    const recencyInstructions: Record<string, string> = {
      hour: "Only use sources from the last hour. Reject older information.",
      day: "Prefer sources from the last 24 hours. Prioritize very recent information.",
      week: "Prefer sources from the last 7 days. Recent information is preferred.",
      month: "Prefer sources from the last 30 days.",
      year: "Prefer sources from 2025 or later.",
      any: ""
    };

    const recencyPrompt = recencyInstructions[args.recency || "any"];

    // Map mode to API values
    const modeMap: Record<string, string> = {
      dynamic: "MODE_DYNAMIC",
      on: "MODE_UNSPECIFIED",  // Default behavior = always search when relevant
      off: "MODE_OFF"
    };

    try {
      const url = `${GEMINI_API_URL}/models/${GEMINI_MODELS.FLASH}:generateContent?key=${GEMINI_API_KEY}`;

      const systemInstruction = buildGeminiSearchPrompt(recencyPrompt);

      const requestBody: any = {
        contents: [
          {
            role: "user",
            parts: [{ text: args.query }]
          }
        ],
        systemInstruction: {
          parts: [{ text: systemInstruction }]
        },
        tools: [
          {
            google_search: {}  // Enable Google Search grounding
          }
        ],
        generationConfig: {
          temperature: 0.3,
          maxOutputTokens: 8000,
          candidateCount: 1
        }
      };

      // Add dynamic retrieval config if using dynamic mode
      if (args.mode === "dynamic") {
        requestBody.tools = [
          {
            google_search_retrieval: {
              dynamic_retrieval_config: {
                mode: modeMap[args.mode],
                dynamic_threshold: args.dynamicThreshold || 0.7
              }
            }
          }
        ];
      }

      const searchController = new AbortController();
      const timeouts = getTimeoutConfig();
      const searchTimeoutId = setTimeout(() => searchController.abort(), timeouts.gemini);

      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(requestBody),
        signal: searchController.signal
      });
      clearTimeout(searchTimeoutId);

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Gemini Search API error: ${response.status} - ${errorText}`);
      }

      const data = await response.json() as any;
      traceUsage(data?.usageMetadata);

      // Extract response text
      const candidate = data.candidates?.[0];
      const text = candidate?.content?.parts?.[0]?.text;

      // Extract grounding metadata for sources
      const groundingMetadata = candidate?.groundingMetadata;
      let sources = "";

      if (groundingMetadata?.webSearchQueries) {
        sources += `\n\nSearch queries used: ${groundingMetadata.webSearchQueries.join(", ")}`;
      }

      if (groundingMetadata?.groundingChunks) {
        sources += "\n\nSOURCES:";
        for (const chunk of groundingMetadata.groundingChunks) {
          if (chunk.web) {
            sources += `\n- [${chunk.web.title || "Source"}](${chunk.web.uri})`;
          }
        }
      }

      // Log token usage
      const usage = data.usageMetadata;
      if (usage) {
        console.error(`📊 Gemini Search tokens: ${usage.promptTokenCount || 0} input, ${usage.candidatesTokenCount || 0} output, ${usage.totalTokenCount || 0} total`);
      }

      if (!text) {
        return "[No search results from Gemini]";
      }

      return text + sources;
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        return `[Gemini Search timeout: Request exceeded ${getTimeoutConfig().gemini / 1000}s. Model: ${GEMINI_MODELS.FLASH}]`;
      }
      return `[Gemini Search error: ${error instanceof Error ? error.message : String(error)}]`;
    }
  }
});

/**
 * Check if Gemini is available
 */
export function isGeminiAvailable(): boolean {
  return !isProviderLocked() && !!GEMINI_API_KEY;
}

/**
 * Get all Gemini tools
 */
export function getAllGeminiTools() {
  if (!isGeminiAvailable()) {
    return [];
  }

  return [
    geminiQueryTool,
    geminiBrainstormTool,
    geminiAnalyzeCodeTool,
    geminiAnalyzeTextTool,
    geminiSummarizeTool,
    geminiImagePromptTool,
    geminiJudgeTool,
    geminiSearchTool
  ];
}