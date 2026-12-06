/**
 * Enhanced Grok Tools with Live Search and Heavy Mode Support
 * Implements Grok-4 with proper model names and live search capability
 */

import { z } from "zod";
import { config } from "dotenv";
import * as path from 'path';
import { fileURLToPath } from 'url';
import { getGrokApiKey, hasGrokApiKey } from "../utils/api-keys.js";
import { readFilesIntoContext } from "../utils/file-reader.js";
import { tryOpenRouterGateway, isGatewayEnabled } from "../utils/openrouter-gateway.js";
import { link } from "../utils/ansi-renderer.js";
import { stripFormatting } from "../utils/format-stripper.js";
import { FORMAT_INSTRUCTION } from "../utils/format-constants.js";
import { composeSystemPrompt } from "../prompts/variants.js";
import { getTimeoutConfig, formatTimeout } from "../config/timeout-config.js";
import { withHeartbeat } from "../utils/streaming-helper.js";
// Note: renderOutput is applied centrally in server.ts safeAddTool() - no need to call it here

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
config({ path: path.resolve(__dirname, '../../../.env') });

// Grok API configuration
const GROK_API_KEY = getGrokApiKey();
const GROK_API_URL = "https://api.x.ai/v1/chat/completions";
const GROK_RESPONSES_URL = "https://api.x.ai/v1/responses"; // New Agent Tools API endpoint (Jan 2025)

// Unified GrokModel enum - single source of truth in grok-tools.ts
import { GrokModel } from './grok-tools.js';
import { modelFallbackEnabled, degradedBanner } from "../utils/fallback-policy.js";
export { GrokModel };

export interface GrokOptions {
  model?: GrokModel;
  temperature?: number;
  maxTokens?: number;
  useHeavy?: boolean;      // Request Heavy compute (requires subscription)
  enableLiveSearch?: boolean;  // Enable live web search
  searchSources?: number;   // Limit number of search sources (cost control)
  searchDomains?: string[]; // Restrict search to specific domains
  structuredOutput?: boolean; // Enable structured JSON output
}

/**
 * Enhanced Grok API call with live search support
 */
export async function callGrokEnhanced(
  messages: Array<{ role: string; content: string }>,
  options: GrokOptions = {}
): Promise<{ content: string; sources?: any[]; usage?: any }> {
  if (!GROK_API_KEY) {
    return { 
      content: `[Grok API key not configured. Add GROK_API_KEY or XAI_API_KEY to .env file]` 
    };
  }

  const {
    model = GrokModel.GROK_4_20_REASONING, // Updated: Use Grok 4.20 by default
    temperature = 0.7,
    maxTokens = options.useHeavy ? 100000 : 4000,
    enableLiveSearch = false,
    searchSources = 100, // Default to 100 sources for cost control
    searchDomains = [],
    structuredOutput = false
  } = options;

  try {
    // Use different endpoint and format for search vs non-search
    if (enableLiveSearch) {
      // NEW Agent Tools API (Jan 2025) - uses /v1/responses endpoint
      // with 'input' instead of 'messages' and tools array.
      // Respects options.model so grok_search (flagship) and grok_search_lite
      // (grok-4-1-fast, 10x cheaper) share this path.
      const searchRequestBody = {
        model,
        input: messages.map(m => ({ role: m.role, content: m.content })),
        tools: [
          { type: "web_search" },
          { type: "x_search" }
        ],
        temperature,
        max_output_tokens: maxTokens
      };

      console.error('[Grok Search Debug] Using Responses API:', GROK_RESPONSES_URL);
      console.error('[Grok Search Debug] Request:', JSON.stringify(searchRequestBody, null, 2));

      const searchTimeoutMs = getTimeoutConfig().search;
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), searchTimeoutMs);
      // The timer must cover the BODY too: headers can arrive while the agentic search
      // is still streaming, so clearing it right after fetch() resolved left a stalled
      // body read unbounded (with heartbeats hiding the hang from the MCP client).
      let data: any;
      try {
        const response = await fetch(GROK_RESPONSES_URL, {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${GROK_API_KEY}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify(searchRequestBody),
          signal: controller.signal
        });

        if (!response.ok) {
          const error = await response.text();
          throw new Error(`Grok API error: ${response.statusText} - ${error}`);
        }

        data = await response.json();
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') {
          throw new Error(`${model} live search exceeded ${formatTimeout(searchTimeoutMs)} (raise TACHI_SEARCH_TIMEOUT)`);
        }
        throw error;
      } finally {
        clearTimeout(timeoutId);
      }

      // Responses API format: output[] interleaves reasoning, web_search_call and
      // MULTIPLE "message" entries — agentic runs emit a preamble message ("I'll
      // search…"), run the searches, then emit the ANSWER as a later message.
      // .find() took the first message, so any narrated run returned the plan and
      // dropped the answer. Collect text + citations from EVERY message, in order.
      const texts: string[] = [];
      const sources: any[] = [];

      if (data.output && Array.isArray(data.output)) {
        for (const messageOutput of data.output) {
          if (messageOutput?.type !== "message" || !Array.isArray(messageOutput.content)) continue;
          for (const contentItem of messageOutput.content) {
            if (contentItem.type === "output_text" && contentItem.text) {
              texts.push(contentItem.text);
            }
            // Extract citations from annotations (NOT from top-level data.citations!)
            if (contentItem.annotations && Array.isArray(contentItem.annotations)) {
              for (const annotation of contentItem.annotations) {
                if (annotation.type === "url_citation") {
                  sources.push({
                    url: annotation.url,
                    title: annotation.title || annotation.url
                  });
                }
              }
            }
          }
        }
      }

      // No visible text is a FAILURE (e.g. status:"incomplete" when reasoning
      // exhausted max_output_tokens) — throw so the catch surfaces a real error
      // instead of a fake "No response from Grok" success.
      if (texts.length === 0) {
        const reason = data.incomplete_details?.reason;
        throw new Error(
          `${model} returned no visible text on /v1/responses ` +
          `(status: ${data.status ?? 'unknown'}${reason ? `, reason: ${reason}` : ''})`
        );
      }

      const content = texts.join("\n\n");

      return {
        content,
        sources,
        usage: data.usage
      };
    }

    // Standard chat completions for non-search requests
    const requestBody: any = {
      model,
      messages,
      temperature,
      max_tokens: maxTokens,
      stream: false
    };

    // Enable structured output if requested
    if (structuredOutput) {
      requestBody.response_format = { type: "json_object" };
    }

    const response = await fetch(GROK_API_URL, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${GROK_API_KEY}`,
        "Content-Type": "application/json",
        ...(options.useHeavy ? { 'X-Grok-Mode': 'heavy' } : {})
      },
      body: JSON.stringify(requestBody)
    });

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`Grok API error: ${response.statusText} - ${error}`);
    }

    const data = await response.json() as any;
    const content = data.choices?.[0]?.message?.content || "No response from Grok";

    return {
      content,
      sources: [],
      usage: data.usage
    };
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    // 4.5+ flagship rollouts are region-staged — fall back to grok-4.3
    if (/^grok-4\.[5-9]/.test(model) && errMsg.includes('not available in your region') && modelFallbackEnabled()) {
      console.error(`[Grok] ${model} region-blocked, falling back to grok-4.3`);
      const fb = await callGrokEnhanced(messages, { ...options, model: GrokModel.GROK_4_3 });
      return fb.content.startsWith('[Grok')
        ? fb
        : { ...fb, content: degradedBanner(model, GrokModel.GROK_4_3, 'not available in your region') + fb.content };
    }
    return {
      content: `[Grok error: ${errMsg}]`
    };
  }
}

/**
 * Enhanced Scout Tool with Grok-4 Live Search
 * Quick research with real-time web data
 */
export const grokScoutTool = {
  name: "grok_scout",
  description: "Quick research",
  parameters: z.object({
    query: z.string(),
    enableLiveSearch: z.boolean().optional(),
    searchSources: z.number().optional(),
    searchDomains: z.array(z.string()).optional(),
    variant: z.enum(["quick", "deep", "technical", "academic"]).optional()
  }),
  execute: async (args: any, { log }: any) => {
    const { query, enableLiveSearch = true, searchSources = 50, searchDomains, variant = "quick" } = args;
    const variantPrompts = {
      quick: "Provide a quick, concise overview with key facts",
      deep: "Conduct thorough research with multiple perspectives",
      technical: "Focus on technical details and implementation aspects",
      academic: "Provide scholarly analysis with citations"
    };

    const messages = [
      {
        role: "system",
        content: `You are a research assistant in research mode with live search capability.
${variantPrompts[variant as keyof typeof variantPrompts]}.
Use live search to find the most current and relevant information.
Cite your sources when using web data.
${FORMAT_INSTRUCTION}`
      },
      {
        role: "user",
        content: query
      }
    ];

    log?.info(`Grok Scout: ${variant} research with ${enableLiveSearch ? 'live search' : 'knowledge base'} (using grok-4.20 reasoning)`);

    const result = await callGrokEnhanced(messages, {
      model: GrokModel.GROK_4_20_REASONING, // 4.20 for low hallucination research
      enableLiveSearch,
      searchSources,
      searchDomains,
      temperature: 0.5, // Lower temperature for factual research
      maxTokens: 5000
    });

    // Format response with sources using ANSI
    if (result.sources && result.sources.length > 0) {
      const sourcesText = result.sources
        .slice(0, 5) // Limit to top 5 sources
        .map((s: any, i: number) => {
          const title = s.title || 'Source';
          const url = s.url || '';
          return `  ${link(url, `[${i + 1}] ${title}`)}`;
        })
        .join('\n');

      return stripFormatting(`${result.content}\n\nSources:\n${sourcesText}`);
    }

    return stripFormatting(result.content);
  }
};

/**
 * Enhanced Reasoning Tool with configurable Heavy mode
 */
export const grokReasonEnhanced = {
  name: "grok_reason_v4",
  description: "Deep reasoning",
  parameters: z.object({
    problem: z.string(),
    approach: z.enum(["analytical", "creative", "systematic", "first-principles", "multi-agent"]).optional(),
    context: z.string().optional(),
    useHeavy: z.boolean().optional(),
    enableLiveSearch: z.boolean().optional(),
    maxSteps: z.number().optional(),
    files: z.array(z.string()).optional().describe("File paths to read as code context. Supports line ranges: 'src/foo.ts:100-200'. Model sees ACTUAL CODE.")
  }),
  execute: async (args: any, { log }: any) => {
    const {
      problem,
      approach = "first-principles",
      context,
      useHeavy = false,
      enableLiveSearch = false,
      maxSteps = 5,
      files
    } = args;
    const approachPrompts = {
      analytical: "Break down the problem systematically and analyze each component",
      creative: "Think outside the box and consider unconventional solutions",
      systematic: "Follow a step-by-step logical process",
      "first-principles": "Break down to fundamental truths and build up from there",
      "multi-agent": "Consider multiple perspectives and synthesize them"
    };
    
    const fileContext = files?.length ? `\n\nSOURCE CODE:\n${readFilesIntoContext(files)}` : "";

    const messages = [
      {
        role: "system",
        content: `You are a reasoning assistant in ${useHeavy ? 'Heavy' : 'Standard'} reasoning mode.
${approachPrompts[approach as keyof typeof approachPrompts]}.
${context ? `Context: ${context}` : ''}
Maximum reasoning steps: ${maxSteps}
${enableLiveSearch ? 'Use live search for current information when needed.' : ''}
${FORMAT_INSTRUCTION}`
      },
      {
        role: "user",
        content: problem + fileContext
      }
    ];

    const modelName = useHeavy ? 'Grok-4-Heavy' : 'Grok-4.1';
    const costInfo = useHeavy ? '$3/$15 (expensive!)' : '$0.20/$0.50 (latest!)';
    log?.info(`Using ${modelName} (${approach}) with ${enableLiveSearch ? 'live search' : 'knowledge base'} - Cost: ${costInfo}`);

    const result = await callGrokEnhanced(messages, {
      model: useHeavy ? GrokModel.GROK_4_20_MULTI_AGENT : GrokModel.GROK_4_20_REASONING,
      useHeavy,
      enableLiveSearch,
      searchSources: 50,
      temperature: 0.7,
      maxTokens: useHeavy ? 100000 : 10000
    });

    // Add usage info if Heavy mode
    if (useHeavy && result.usage) {
      const costEstimate = (result.usage.total_tokens / 1000) * 0.015; // Rough estimate
      return stripFormatting(`${result.content}\n\n---\nHeavy mode used: ${result.usage.total_tokens} tokens (~$${costEstimate.toFixed(3)})`);
    }

    return stripFormatting(result.content);
  }
};

/**
 * Function Calling Tool - demonstrates Grok-4's function calling capability
 */
export const grokFunctionTool = {
  name: "grok_function",
  description: "Use Grok-4's function calling to integrate with external tools",
  parameters: z.object({
    task: z.string(),
    availableFunctions: z.array(z.object({
      name: z.string(),
      description: z.string(),
      parameters: z.any()
    })),
    useHeavy: z.boolean().optional().default(false)
  }),
  execute: async (args: any, { log }: any) => {
    // Convert to OpenAI-compatible tool format
    const tools = args.availableFunctions.map((fn: any) => ({
      type: "function",
      function: {
        name: fn.name,
        description: fn.description,
        parameters: fn.parameters
      }
    }));

    const messages = [
      {
        role: "system",
        content: "You are an assistant with function calling capability. Use the provided functions to complete the task."
      },
      {
        role: "user",
        content: args.task
      }
    ];

    // Make request with tools
    const requestBody = {
      model: args.useHeavy ? GrokModel.GROK_4_20_MULTI_AGENT : GrokModel.GROK_4_20_NON_REASONING,
      messages,
      tools,
      tool_choice: "auto", // Let Grok decide when to call functions
      max_tokens: args.useHeavy ? 50000 : 5000,
      temperature: 0.3 // Lower for function calling
    };

    log?.info(`Function calling with ${args.useHeavy ? 'Grok-4-Heavy ($3/$15)' : 'Grok-4.1-Fast ($0.20/$0.50, tool-calling optimized)'}`);

    try {
      const response = await fetch(GROK_API_URL, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${GROK_API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(requestBody)
      });

      const data = await response.json() as any;
      
      // Check if Grok made tool calls
      const toolCalls = data.choices?.[0]?.message?.tool_calls || [];

      if (toolCalls.length > 0) {
        const callsDesc = toolCalls.map((tc: any) =>
          `- ${tc.function.name}(${tc.function.arguments})`
        ).join('\n');

        return stripFormatting(`Grok-4 would call these functions:\n${callsDesc}\n\n${data.choices?.[0]?.message?.content || ''}`);
      }

      return stripFormatting(data.choices?.[0]?.message?.content || "No function calls made");
    } catch (error) {
      return stripFormatting(`Function calling error: ${error}`);
    }
  }
};

/** Pure prompt builder for grok_search — exported for tests and `tachibot config prompts`. */
export function buildGrokSearchPrompt(query: string, maxSearchResults: number, recency: string): string {
  const recencyPrompt = recency !== "all"
    ? `Focus on information from the last ${recency}.`
    : "";
  return composeSystemPrompt(`You are a research assistant with live search. Search for: "${query}".
${recencyPrompt}
Provide concise, factual results with sources.
Limit search to ${maxSearchResults} sources for cost control.`, "search");
}

/**
 * Cost-optimized Live Search Tool
 */
export const grokSearchTool = {
  name: "grok_search",
  description: "Web search with live X/Twitter and news grounding (Grok). Best for breaking events and social discussion; use grok_search_lite for the same search at lower cost. Put your QUERY in the 'query' parameter.",
  parameters: z.object({
    query: z.string(),
    sources: z.array(z.object({
      type: z.enum(["web", "news", "x", "rss"]),
      country: z.string().optional(),
      allowed_websites: z.array(z.string()).optional()
    })).optional(),
    max_search_results: z.number().optional(),
    recency: z.enum(["all", "day", "week", "month", "year"]).optional()
  }),
  execute: async (args: any, { log, reportProgress }: any) => {
    const { query, sources = [{ type: "web" }], max_search_results = 20, recency = "all" } = args;
    const messages = [
      {
        role: "system",
        content: buildGrokSearchPrompt(query, max_search_results, recency)
      },
      {
        role: "user",
        content: `Search for: ${query}`
      }
    ];

    log?.info(`Grok Search: ${max_search_results} sources, recency: ${recency} (using grok-4.7, verified grounded)`);

    // Extract domains from sources if specified
    const domains = sources
      ?.filter((s: any) => s.allowed_websites)
      ?.flatMap((s: any) => s.allowed_websites) || [];

    // Heartbeat keeps the MCP client's 60s request timeout from killing long searches
    const result = await withHeartbeat(
      () => callGrokEnhanced(messages, {
        model: GrokModel.GROK_4_7,  // best-cited grounded search as of 2026-10-14 (see GrokModel notes);
                                    // grok-4.5 never grounds on /v1/responses (grok_search_lite is the cheap tier)
        enableLiveSearch: true,
        searchSources: max_search_results,
        searchDomains: domains,
        temperature: 0.3, // Low temperature for factual search
        maxTokens: 3000
      }),
      reportProgress ?? (async () => {})
    );

    // Format sources with ANSI links
    let output = result.content;
    if (result.sources && result.sources.length > 0) {
      const sourcesText = result.sources
        .slice(0, 10)
        .map((s: any, i: number) => {
          const title = s.title || 'Source';
          const url = s.url || '';
          return `  ${link(url, `[${i + 1}] ${title}`)}`;
        })
        .join('\n');
      output += `\n\nSources:\n${sourcesText}`;
    }

    // Add cost info
    const estimatedCost = (max_search_results / 1000) * 0.025;
    output += `\n\nSearch used up to ${max_search_results} sources (~$${estimatedCost.toFixed(4)})`;

    return stripFormatting(output);
  }
};

/**
 * Check if Grok is available
 */
export function isGrokAvailable(): boolean {
  return hasGrokApiKey();
}

/**
 * Get Grok configuration status
 */
export function getGrokStatus(): {
  available: boolean;
  model: string;
  features: string[];
} {
  return {
    available: isGrokAvailable(),
    model: "grok-4.7",
    features: [
      'Grok 4.7 (grok-4.7): Flagship (Sep 21, 2026), 500K context, configurable reasoning effort ($2/$6, doubled above 200K prompt)',
      'Grok 4.7 also powers live search (grok_search) — best-cited grounded answers',
      'Grok 4.6 (grok-4.6): Previous flagship/search model, kept for explicit picks ($2/$6)',
      'Grok 4.3 (grok-4.3): Previous flagship, kept as fallback — 1M context, lowest verified hallucination ($1.25/$2.50)',
      'Live web search with citations',
      'Function calling',
      'Structured outputs',
      'Multi-modal (text, image)'
    ]
  };
}

/**
 * Get all enhanced Grok tools
 */
export function getEnhancedGrokTools() {
  if (!isGrokAvailable()) {
    return [];
  }
  
  return [
    grokScoutTool,
    grokReasonEnhanced,
    grokFunctionTool,
    grokSearchTool
  ];
}