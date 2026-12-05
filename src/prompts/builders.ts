/**
 * Registry of system-prompt builders: tool name (or `jury:<juror>`) -> the system prompt that
 * tool renders for placeholder arguments. Pure, no model call; used by the snapshot test and
 * by `tachibot config prompts`.
 */

import { buildGrokSearchPrompt } from "../tools/grok-enhanced.js";
import { buildGrokSearchLitePrompt } from "../tools/grok-search-lite-tool.js";
import { buildPerplexityAskPrompt } from "../tools/perplexity-tools.js";
import { buildOpenAISearchPrompt } from "../tools/openai-tools.js";
import { buildGeminiSearchPrompt } from "../tools/gemini-tools.js";
import { buildQwenCoderPrompt, buildKimiCodePrompt, buildMinimaxCodePrompt } from "../tools/openrouter-tools.js";
import type { PromptRole } from "./variants.js";
import { JUROR_REGISTRY, jurorSystemPrompt } from "../tools/jury-tool.js";

const PLACEHOLDER_QUERY = "<query>";
const PLACEHOLDER_DATE = "<date>";

export const PROMPT_BUILDERS: Record<string, () => string> = {
  grok_search: () => buildGrokSearchPrompt(PLACEHOLDER_QUERY, 20, "all"),
  grok_search_lite: () => buildGrokSearchLitePrompt(PLACEHOLDER_QUERY, 20, "all"),
  perplexity_ask: () => buildPerplexityAskPrompt(PLACEHOLDER_DATE),
  openai_search: () => buildOpenAISearchPrompt(PLACEHOLDER_DATE),
  gemini_search: () => buildGeminiSearchPrompt(""),
  qwen_coder: () => buildQwenCoderPrompt(undefined, undefined),
  kimi_code: () => buildKimiCodePrompt(undefined, undefined),
  minimax_code: () => buildMinimaxCodePrompt(undefined, undefined),
  ...Object.fromEntries(Object.keys(JUROR_REGISTRY).map((name) => [`jury:${name}`, () => jurorSystemPrompt(name)])),
};

/** Which prompt role (style preset family) each builder's tool uses. */
export const PROMPT_ROLE_OF: Record<string, PromptRole> = Object.fromEntries(
  Object.keys(PROMPT_BUILDERS).map((k) => [
    k,
    k.startsWith("jury:") ? "subagent" : ["qwen_coder", "kimi_code", "minimax_code"].includes(k) ? "coder" : "search",
  ]),
) as Record<string, PromptRole>;
