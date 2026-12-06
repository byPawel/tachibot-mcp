/**
 * Tachi Tool - Smart Auto-Routing AI Assistant
 *
 * Just describe what you need, tachi figures out the rest.
 *
 * Usage:
 *   tachi "debug this null pointer error"     → auto-routes to Solve
 *   tachi "how does React useEffect work"     → auto-routes to Research
 *   tachi "is this SQL query safe"            → auto-routes to Verify
 *   tachi "brainstorm startup names"          → auto-routes to Creative
 *   tachi "anything" --mode=solve             → force specific mode
 */

import { z } from "zod";
import { defineModelTool } from "./factory/define-model-tool.js";
// import { renderBigText, icon } from "../utils/ink-renderer.js";

// Import tool executors
import { callGemini, isGeminiAvailable } from "./gemini-tools.js";
import { callGrok } from "./grok-tools.js";
import { callGrokEnhanced, GrokModel } from "./grok-enhanced.js";
import { callPerplexity } from "./perplexity-tools.js";
import { callOpenRouter, OpenRouterModel } from "./openrouter-tools.js";
import { callOpenAI, isOpenAIAvailable, openaiSearchTool } from "./openai-tools.js";
import { searchProviderChain, resolveRole, detectKeys, providerReachable } from "../config/roles.js";
import { isProviderFailure } from "../utils/provider-failure.js";
import { degradedBanner, describeFailure, isBillingFailure, modelFallbackEnabled } from "../utils/fallback-policy.js";
import { OPENAI_MODELS } from "../config/model-constants.js";
import { FORMAT_INSTRUCTION } from "../utils/format-constants.js";
import { stripFormatting } from "../utils/format-stripper.js";
import { PROVIDER_GROUPS, ALWAYS_ON_TOOLS, SKILLS } from "./provider-catalog.js";

// ============================================================================
// TYPES
// ============================================================================

type Mode = "research" | "solve" | "verify" | "creative" | "architect" | "judge";

interface RouteResult {
  mode: Mode;
  confidence: number;
  matchedKeywords: string[];
}

// ============================================================================
// SMART ROUTER (Keyword-based)
// ============================================================================

const ROUTE_PATTERNS: Record<Mode, RegExp[]> = {
  solve: [
    /\b(fix|debug|error|bug|crash|exception|issue|broken|failing)\b/i,
    /\b(implement|code|function|class|method|refactor)\b/i,
    /\b(typescript|javascript|python|rust|go|java|sql)\b/i,
    /\b(npm|yarn|pip|cargo|maven|gradle)\b/i,
  ],
  research: [
    /\b(what is|what are|how does|how do|explain|why|when)\b/i,
    /\b(search|find|look up|google|documentation)\b/i,
    /\b(difference between|compare|versus|vs)\b/i,
    /\b(best practices|recommended|should i)\b/i,
  ],
  verify: [
    /\b(check|validate|verify|correct|accurate|true|false)\b/i,
    /\b(review|audit|assess|evaluate|safe|secure)\b/i,
    /\b(is this|is it|does this|will this)\b/i,
    /\b(confirm|test|proof|evidence)\b/i,
  ],
  creative: [
    /\b(brainstorm|ideas|suggest|creative|innovative)\b/i,
    /\b(name|title|tagline|slogan|brand)\b/i,
    /\b(alternatives|options|possibilities|ways to)\b/i,
  ],
  architect: [
    /\b(architect|architecture|design|system design)\b/i,
    /\b(decision|choose|which|should i use)\b/i,
    /\b(tradeoff|trade-off|pros and cons|compare)\b/i,
    /\b(scale|scalability|microservice|monolith)\b/i,
  ],
  judge: [
    /\b(judge|verdict|evaluate|assess)\b/i,
    /\b(best|winner|better|worse|rank)\b/i,
    /\b(score|rate|rating|comparison)\b/i,
    /\b(final decision|conclude|conclusion)\b/i,
  ],
};

// Priority order: judge > architect > solve > research > verify > creative (default)
const MODE_PRIORITY: Mode[] = ["judge", "architect", "solve", "research", "verify", "creative"];

/**
 * Route query to best mode based on keyword matching
 */
function routeIntent(query: string): RouteResult {
  const results: Map<Mode, string[]> = new Map();

  // Check each mode's patterns
  for (const mode of MODE_PRIORITY) {
    const patterns = ROUTE_PATTERNS[mode];
    const matches: string[] = [];

    for (const pattern of patterns) {
      const match = query.match(pattern);
      if (match) {
        matches.push(match[0]);
      }
    }

    if (matches.length > 0) {
      results.set(mode, matches);
    }
  }

  // Find mode with most matches (respecting priority for ties)
  let bestMode: Mode = "creative"; // Default
  let bestCount = 0;
  let bestMatches: string[] = [];

  for (const mode of MODE_PRIORITY) {
    const matches = results.get(mode) || [];
    if (matches.length > bestCount) {
      bestMode = mode;
      bestCount = matches.length;
      bestMatches = matches;
    }
  }

  // Calculate confidence (0-1)
  const confidence = Math.min(bestCount / 3, 1);

  return {
    mode: bestMode,
    confidence,
    matchedKeywords: bestMatches,
  };
}

// ============================================================================
// MODE HANDLERS
// ============================================================================

// Clean emoji icons for each mode
const getModeIcon = (mode: Mode): string => ({
  research: '🔍',
  solve: '🔧',
  verify: '⚖️',
  creative: '💡',
  architect: '🏗',
  judge: '🎯',
}[mode]);


/**
 * Research Mode: Web search + synthesis.
 * Tries the `search` role's provider first, then the remaining usable ones in the selector's
 * order. Advances on a thrown error and on a returned provider-failure string; with the role
 * set, a later provider's answer is bannered and fallback-off / billing stop the chain.
 */
async function researchHandler(query: string): Promise<string> {
  // Role unset (default): the long-standing order Grok -> Perplexity -> Gemini, filtered by
  // lock-aware availability. A role set by env or config drives the chain instead.
  const keys = detectKeys();
  const roleSet = resolveRole("search").source !== "default";
  const chain = roleSet
    ? searchProviderChain()
    : (["grok", "perplexity", "gemini"] as const).filter((p) => providerReachable(p, keys));
  if (chain.length === 0) {
    if (keys.locked) {
      return "[No search provider available under the provider lock. Web search needs roles.search=openai (tachibot config set roles.search openai, or TACHI_SEARCH=openai) and AZURE_ALLOW_WEB_SEARCH=1 (Azure search uses Bing grounding, outside the compliance boundary). Run `doctor` for details.]";
    }
    return "[No search provider configured. Set PERPLEXITY_API_KEY, GROK_API_KEY, OPENAI_API_KEY or GOOGLE_API_KEY, or run `doctor`.]";
  }

  const attempt = async (provider: string): Promise<string> => {
    switch (provider) {
      case "grok": {
        // Live web access (recency: week for fresh results)
        const result = await callGrokEnhanced(
          [
            {
              role: "system",
              content: `You are a research assistant with live web search. Search for: "${query}".
Focus on recent, accurate information. Provide sources.${FORMAT_INSTRUCTION}`
            },
            { role: "user", content: query }
          ],
          {
            model: GrokModel.GROK_4_20_REASONING,
            enableLiveSearch: true,
            searchSources: 20,
            temperature: 0.3,
            maxTokens: 4000
          }
        );
        return result.content;
      }
      case "perplexity":
        return await callPerplexity([{ role: "user", content: query }]);
      case "openai":
        return String(await openaiSearchTool.execute({ query, searchContextSize: "medium" }, { log: () => {} }));
      default:
        return await callGemini(
          query,
          undefined,
          `You are a research assistant. Provide comprehensive, well-sourced information.${FORMAT_INSTRUCTION}`
        );
    }
  };

  // A role the user set is a model choice: a swap to another provider follows the fallback
  // policy (banner, TACHI_MODEL_FALLBACK=off, never on billing). The unset default chain keeps
  // its long-standing behaviour.
  let lastFailure = "";
  for (const provider of chain) {
    try {
      const out = await attempt(provider);
      if (!isProviderFailure(out)) {
        return roleSet && provider !== chain[0] ? degradedBanner(chain[0], provider, describeFailure(lastFailure)) + out : out;
      }
      lastFailure = out;
    } catch (error) {
      lastFailure = `[${provider} search failed: ${error instanceof Error ? error.message : String(error)}]`;
    }
    if (roleSet && (!modelFallbackEnabled() || isBillingFailure(lastFailure))) return lastFailure;
    console.error(`[tachi research] ${provider} failed, trying the next search provider`);
  }
  return lastFailure;
}

/**
 * Solve Mode: Code-focused reasoning
 * Uses Qwen for code debug + Grok search for context
 */
async function solveHandler(query: string): Promise<string> {
  const results: string[] = [];

  // Step 1: Qwen for code analysis/debug
  try {
    const qwenResult = await callOpenRouter(
      [
        { role: "system", content: `You are a coding assistant. Debug and solve the code problem. Provide working code.${FORMAT_INSTRUCTION}` },
        { role: "user", content: query }
      ],
      OpenRouterModel.QWEN3_CODER,
      0.2,
      6000
    );
    results.push(`🔧 QWEN ANALYSIS\n${'─'.repeat(30)}\n${qwenResult}`);
  } catch {
    // Qwen failed, continue with Grok
  }

  // Step 2: Grok search for additional context (if code-related keywords found)
  const needsSearch = /error|exception|bug|issue|not working|fails/i.test(query);
  if (needsSearch) {
    try {
      const searchResult = await callGrokEnhanced(
        [
          { role: "system", content: `Search for solutions to this coding problem. Find relevant Stack Overflow, docs, or GitHub issues.${FORMAT_INSTRUCTION}` },
          { role: "user", content: query }
        ],
        {
          model: GrokModel.GROK_4_20_REASONING,
          enableLiveSearch: true,
          searchSources: 10,
          temperature: 0.3,
          maxTokens: 2000
        }
      );
      results.push(`\n🔍 RELATED SOLUTIONS\n${'─'.repeat(30)}\n${searchResult.content}`);
    } catch {
      // Search failed, continue
    }
  }

  // Fallback if nothing worked
  if (results.length === 0) {
    return await callGemini(
      query,
      undefined,
      `You are a senior software engineer. Solve this problem step by step with code.${FORMAT_INSTRUCTION}`
    );
  }

  return results.join("\n\n");
}

/**
 * Verify Mode: Multi-model judge
 * Uses Gemini (preferred) or GPT for verification
 */
async function verifyHandler(query: string): Promise<string> {
  const judgePrompt = `You are a critical analyst and judge. For the given question or statement:
1. Analyze for correctness, accuracy, and potential issues
2. Provide a clear verdict: VALID, INVALID, or NEEDS MORE CONTEXT
3. Support your verdict with evidence and reasoning
4. List any caveats or edge cases
5. Confidence score (0-100%)${FORMAT_INSTRUCTION}`;

  // Try Gemini first (preferred judge)
  if (isGeminiAvailable()) {
    try {
      const result = await callGemini(query, undefined, judgePrompt);
      return `⚖️ GEMINI JUDGE\n${'─'.repeat(30)}\n${result}`;
    } catch {
      // Fall through to GPT
    }
  }

  // Try GPT as fallback judge
  if (isOpenAIAvailable()) {
    try {
      const result = await callOpenAI(
        [
          { role: "system", content: judgePrompt },
          { role: "user", content: query }
        ],
        OPENAI_MODELS.DEFAULT,
        0.3,
        4000
      );
      return `⚖️ GPT JUDGE\n${'─'.repeat(30)}\n${result}`;
    } catch {
      // Fall through to Grok
    }
  }

  // Final fallback: Grok
  try {
    const result = await callGrok([
      { role: "system", content: judgePrompt },
      { role: "user", content: query }
    ]);
    return `⚖️ GROK JUDGE\n${'─'.repeat(30)}\n${result}`;
  } catch (error) {
    return `[Verification failed: ${error instanceof Error ? error.message : "Unknown error"}]`;
  }
}

/**
 * Creative Mode: Brainstorming and ideation
 * Uses Gemini brainstorm
 */
async function creativeHandler(query: string): Promise<string> {
  try {
    const result = await callGemini(
      query,
      undefined,
      `You are a creative strategist. Generate innovative ideas:
1. Provide at least 5 distinct approaches or ideas
2. For each, explain the concept and potential benefits
3. Include one "wild card" unconventional idea
4. End with a recommended starting point${FORMAT_INSTRUCTION}`
    );
    return result;
  } catch (error) {
    return `[Creative generation failed: ${error instanceof Error ? error.message : "Unknown error"}]`;
  }
}

/**
 * Architect Mode: Multi-model architecture decisions
 * Pipeline: Grok search → GPT/Qwen/Kimi reasoning → Gemini judge
 */
async function architectHandler(query: string): Promise<string> {
  const results: string[] = [];

  // Step 1: Grok search for context and existing patterns
  try {
    const searchResult = await callGrokEnhanced(
      [
        { role: "system", content: `Search for architecture patterns, best practices, and real-world examples for this design decision.${FORMAT_INSTRUCTION}` },
        { role: "user", content: query }
      ],
      {
        model: GrokModel.GROK_4_20_REASONING,
        enableLiveSearch: true,
        searchSources: 15,
        temperature: 0.3,
        maxTokens: 2500
      }
    );
    results.push(`🔍 CONTEXT & PATTERNS\n${'─'.repeat(30)}\n${searchResult.content}`);
  } catch {
    // Search failed, continue
  }

  // Step 2: Multi-model reasoning (parallel would be better but sequential for now)
  const reasoningPrompt = `You are a senior software architect. Analyze this architecture decision:
${query}

Provide:
1. Key tradeoffs (pros/cons)
2. Scalability considerations
3. Your recommendation with reasoning${FORMAT_INSTRUCTION}`;

  // Try Qwen for technical analysis
  try {
    const qwenResult = await callOpenRouter(
      [
        { role: "system", content: reasoningPrompt },
        { role: "user", content: query }
      ],
      OpenRouterModel.QWEN3_CODER,
      0.3,
      3000
    );
    results.push(`\n🤖 QWEN ANALYSIS\n${'─'.repeat(30)}\n${qwenResult}`);
  } catch {
    // Continue
  }

  // Try GPT for additional perspective
  if (isOpenAIAvailable()) {
    try {
      const gptResult = await callOpenAI(
        [
          { role: "system", content: reasoningPrompt },
          { role: "user", content: query }
        ],
        OPENAI_MODELS.DEFAULT,
        0.3,
        3000
      );
      results.push(`\n🧠 GPT ANALYSIS\n${'─'.repeat(30)}\n${gptResult}`);
    } catch {
      // Continue
    }
  }

  // Step 3: Gemini as final judge
  if (isGeminiAvailable() && results.length > 0) {
    try {
      const judgeResult = await callGemini(
        `Based on these analyses, provide a FINAL RECOMMENDATION for: ${query}\n\n${results.join('\n\n')}`,
        undefined,
        `You are the final judge. Synthesize the analyses above and provide:
1. VERDICT: Clear recommendation
2. KEY REASONS: Top 3 reasons for this choice
3. RISKS: Main risks to watch for
4. NEXT STEPS: Concrete action items${FORMAT_INSTRUCTION}`
      );
      results.push(`\n⚖️ FINAL VERDICT (GEMINI)\n${'═'.repeat(30)}\n${judgeResult}`);
    } catch {
      // Judge failed
    }
  }

  if (results.length === 0) {
    return await callGemini(query, undefined, `You are a software architect. Provide architecture guidance.${FORMAT_INSTRUCTION}`);
  }

  return results.join("\n\n---\n");
}

/**
 * Judge Mode: Multi-model evaluation with final verdict
 * Uses all available models then Gemini as judge
 */
async function judgeHandler(query: string): Promise<string> {
  const results: string[] = [];
  const judgePrompt = `Evaluate and judge: ${query}

Provide:
1. Your assessment
2. Strengths and weaknesses
3. Score (1-10) with reasoning${FORMAT_INSTRUCTION}`;

  // Collect opinions from multiple models in parallel
  const modelPromises: Promise<void>[] = [];

  // Grok opinion
  modelPromises.push(
    callGrok([
      { role: "system", content: judgePrompt },
      { role: "user", content: query }
    ]).then(r => { results.push(`🦖 GROK\n${'─'.repeat(30)}\n${r}`); }).catch(() => {})
  );

  // Qwen opinion
  modelPromises.push(
    callOpenRouter(
      [{ role: "system", content: judgePrompt }, { role: "user", content: query }],
      OpenRouterModel.QWEN3_CODER, 0.3, 2000
    ).then(r => { results.push(`🤖 QWEN\n${'─'.repeat(30)}\n${r}`); }).catch(() => {})
  );

  // GPT opinion
  if (isOpenAIAvailable()) {
    modelPromises.push(
      callOpenAI(
        [{ role: "system", content: judgePrompt }, { role: "user", content: query }],
        OPENAI_MODELS.DEFAULT, 0.3, 2000
      ).then(r => { results.push(`🧠 GPT\n${'─'.repeat(30)}\n${r}`); }).catch(() => {})
    );
  }

  // Wait for all opinions
  await Promise.all(modelPromises);

  // Final judge: Gemini synthesizes all opinions
  if (isGeminiAvailable() && results.length > 0) {
    try {
      const finalVerdict = await callGemini(
        `You are the FINAL JUDGE. Based on these evaluations, provide the definitive verdict:\n\n${results.join('\n\n---\n')}\n\nOriginal question: ${query}`,
        undefined,
        `Synthesize all opinions above and deliver:
1. FINAL VERDICT: Clear winner/decision
2. CONSENSUS: Where models agreed
3. DISAGREEMENTS: Where they differed and why
4. CONFIDENCE: Your confidence level (0-100%)${FORMAT_INSTRUCTION}`
      );
      results.push(`\n⚖️ FINAL VERDICT (GEMINI JUDGE)\n${'═'.repeat(30)}\n${finalVerdict}`);
    } catch {
      // Judge failed
    }
  }

  if (results.length === 0) {
    return `[Judge mode failed: No model responses received]`;
  }

  return results.join("\n\n---\n");
}

/**
 * Execute the appropriate mode handler
 */
async function executeMode(mode: Mode, query: string): Promise<string> {
  switch (mode) {
    case "research":
      return await researchHandler(query);
    case "solve":
      return await solveHandler(query);
    case "verify":
      return await verifyHandler(query);
    case "creative":
      return await creativeHandler(query);
    case "architect":
      return await architectHandler(query);
    case "judge":
      return await judgeHandler(query);
  }
}

// ============================================================================
// CATALOG (no-query mode)
// ============================================================================

/**
 * Browsable catalog shown when tachi is called with no query: tools grouped by
 * provider (✓/✗ per group by key check) + the bundled skills. Uses the shared
 * provider-catalog so it stays in sync with the doctor tool and the registry.
 */
function renderCatalog(): string {
  const rule = "─".repeat(48);
  const lines: string[] = [];

  lines.push("TACHIBOT CATALOG");
  lines.push("═".repeat(48));
  lines.push('Call  tachi query="<your question>"  to auto-route, or use any');
  lines.push("tool below directly. Run  doctor  for a full setup diagnostic.");
  lines.push("");
  lines.push("TOOLS BY PROVIDER  (✓ key set · ✗ tools hidden until key added)");
  lines.push(rule);

  for (const g of PROVIDER_GROUPS) {
    const mark = g.available() ? "✓" : "✗";
    const hint = g.available() ? g.envHint : `set ${g.envHint}`;
    const note = g.note ? ` — ${g.note}` : "";
    lines.push(`${mark} ${g.label} (${hint})${note}`);
    lines.push(`    ${g.tools.join(", ")}`);
  }

  lines.push("✓ Always on (no key needed)");
  lines.push(`    ${ALWAYS_ON_TOOLS.join(", ")}`);
  lines.push("");
  lines.push(`SKILLS (${SKILLS.length})`);
  lines.push(rule);
  for (const s of SKILLS) {
    lines.push(`  /${s.name.padEnd(10)} ${s.desc}`);
  }

  return lines.join("\n");
}

// ============================================================================
// TOOL DEFINITION
// ============================================================================

export const tachiTool = defineModelTool({
  name: "tachi",
  description: `Smart AI assistant - just describe what you need. Put your QUERY in the 'query' parameter.

Auto-routes to the best mode based on your query:
• Research: "what is...", "how does...", "explain..."
• Solve: "fix...", "debug...", "implement...", "error..."
• Verify: "check...", "is this correct...", "review..."
• Creative: "brainstorm...", "ideas for...", "name..."
• Architect: "design...", "which should I use...", "tradeoffs..."
• Judge: "which is best...", "evaluate...", "compare..."

Call with NO query to browse the full tool + skill catalog (grouped by provider,
with ✓/✗ per key). Run 'doctor' for a full setup diagnostic.

Examples:
  tachi "debug this null pointer error"
  tachi "how does React useEffect work"
  tachi "microservices vs monolith for 10M users"
  tachi "judge: React vs Vue vs Svelte"
  tachi            (no query → catalog of every tool + skill)`,
  parameters: z.object({
    query: z
      .string()
      .optional()
      .describe("What you need help with. Leave empty to browse the full tool + skill catalog."),
    mode: z
      .enum(["auto", "research", "solve", "verify", "creative", "architect", "judge"])
      .default("auto")
      .optional()
      .describe("Force specific mode - must be one of: auto, research, solve, verify, creative, architect, judge"),
  }),
  execute: async (
    { query, mode = "auto" }: { query?: string; mode?: string },
    context: any
  ): Promise<string> => {
    const { log } = context;

    // No query → browsable catalog (tools grouped by provider + skills).
    if (!query || !query.trim()) {
      return renderCatalog();
    }

    // Prompt-improvement intent → present the two improvement paths instead of
    // routing to a model. TachiBot has two DIFFERENT prompt improvers and the
    // right one depends on what's actually wrong with the prompt; this menu is
    // the disambiguation, not another model call.
    if (/\bprompts?\b/i.test(query) &&
        /\b(improve|refine|rewrite|better|fix|update|optimi[sz]e|enhance|technique)\b/i.test(query)) {
      return stripFormatting(
        `IMPROVE A PROMPT — two different fixes, pick by symptom\n${'='.repeat(60)}\n\n` +
        `1. The ASK is messy (vague, rambling, buried constraints)\n` +
        `   → refine_prompt({ query: "<your prompt>", goal?, context? })\n` +
        `   Rewrites it into a goal-first brief and SHOWS ITS WORK:\n` +
        `   refined prompt + what changed + open questions. Cheap model,\n` +
        `   never executes anything — you review, then use the brief.\n\n` +
        `2. The ask is clear but the ANSWER needs structure\n` +
        `   → preview_prompt_technique({ technique: "auto", query: "<your task>" })\n` +
        `   Recommends the right thinking technique (contracts like scot,\n` +
        `   pre_mortem, bdd_spec) with reasons — then preview + execute it.\n\n` +
        `Both, for a messy ask AND structured output:\n` +
        `   refine_prompt first, approve the brief, then feed the brief to\n` +
        `   preview_prompt_technique → execute_prompt_technique.\n\n` +
        `Browse techniques: list_prompt_techniques (core) · all=true (all 37)\n` +
        `In Claude Code: /prompt refine <query> · /prompt <query>`
      );
    }

    // Route query to mode
    let resolvedMode: Mode;
    let routeInfo = "";

    if (mode === "auto") {
      const route = routeIntent(query);
      resolvedMode = route.mode;
      routeInfo = route.matchedKeywords.length > 0
        ? ` (matched: ${route.matchedKeywords.slice(0, 3).join(", ")})`
        : " (default)";
    } else {
      resolvedMode = mode as Mode;
    }

    log.info(`Tachi routing to ${resolvedMode}${routeInfo}`);

    // Build response with header
    const modeIcon = getModeIcon(resolvedMode);

    // Plain text header with structure
    let response = '';
    response += `\n${'━'.repeat(35)}\n`;
    response += `${modeIcon}  ${resolvedMode.toUpperCase()} MODE${routeInfo}\n`;
    response += `${'━'.repeat(35)}\n\n`;

    // Execute mode handler
    try {
      const result = await executeMode(resolvedMode, query);
      response += result;
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      log.error(`Tachi ${resolvedMode} mode failed`, { error: errorMsg });
      response += `[Error in ${resolvedMode} mode: ${errorMsg}]`;
    }

    return stripFormatting(response);
  },
});

// Export for registration (removed focus alias - was wasting tokens)
export function getTachiTools() {
  return [tachiTool];
}
