/**
 * Centralized API Key Resolution
 * Single source of truth for all API key lookups (SRP)
 */

type Env = Record<string, string | undefined>;

// Provider lock (TACHI_PROVIDER_LOCK=azure, see provider-lock.ts): while it is set, every
// provider without an Azure transport reports "no key", whatever is in the environment.
// ANY non-empty value locks — a mistyped value is rejected at startup, and until then it
// must fail closed rather than run unlocked.
export const isProviderLocked = (env: Env = process.env): boolean =>
  !!env.TACHI_PROVIDER_LOCK?.trim();

// Grok/xAI - supports both XAI_API_KEY (new) and GROK_API_KEY (legacy)
export const getGrokApiKey = (): string | undefined =>
  process.env.XAI_API_KEY || process.env.GROK_API_KEY;

export const hasGrokApiKey = (env: Env = process.env): boolean =>
  !isProviderLocked(env) && !!(env.XAI_API_KEY || env.GROK_API_KEY);

// Other providers (single key each)
export const getOpenAIApiKey = (): string | undefined => process.env.OPENAI_API_KEY;

// Azure OpenAI / Azure AI Foundry — an alternative transport for the OpenAI tools.
// Needs the endpoint plus ONE credential: an api key, or an Entra ID bearer token.
export interface AzureOpenAIConfig {
  /** Normalized base URL ending in `/v1`, e.g. `https://x.openai.azure.com/openai/v1`. */
  baseUrl: string;
  apiKey?: string;
  adToken?: string;
  apiVersion?: string;
  /** Raw `model=deployment,model=deployment` list. */
  deployments?: string;
}

/**
 * Accepts what people paste from the Azure portal and reduces it to the v1 base URL:
 * a bare resource host, a `/openai/v1` URL, or a legacy `/openai/deployments/<name>/...` URL
 * (query string dropped). A base already ending in `/v1` (e.g. an APIM proxy) is kept.
 * Returns undefined for anything that is not https — plain http only for a localhost mock.
 */
function normalizeAzureEndpoint(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  const isLocal = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocal)) return undefined;

  let path = url.pathname.replace(/\/+$/, "");
  if (!path.endsWith("/v1")) {
    const openaiAt = path.indexOf("/openai");
    path = `${openaiAt >= 0 ? path.slice(0, openaiAt) : path}/openai/v1`;
  }
  return `${url.origin}${path}`;
}

/**
 * True when the OpenAI tools are told to use Azure: `TACHI_OPENAI_TRANSPORT=azure`, or the
 * provider lock. The opt-in is a tachibot-namespaced variable on purpose — AZURE_OPENAI_* are
 * generic names that the openai SDK, LangChain, azd etc. export into people's shells, and
 * their mere presence must not reroute prompts or hide the OpenAI tools.
 * Any transport value other than "openai" counts as "Azure requested" so a typo fails closed.
 */
export const isAzureOpenAIRequested = (env: Env = process.env): boolean => {
  if (isProviderLocked(env)) return true;
  const transport = env.TACHI_OPENAI_TRANSPORT?.trim().toLowerCase();
  return !!transport && transport !== "openai";
};

/** The Azure config parsed from AZURE_OPENAI_*, or undefined when absent or unusable. Does NOT check the opt-in. */
export const getAzureOpenAIConfig = (env: Env = process.env): AzureOpenAIConfig | undefined => {
  const endpoint = env.AZURE_OPENAI_ENDPOINT?.trim();
  const apiKey = env.AZURE_OPENAI_API_KEY?.trim();
  const adToken = env.AZURE_OPENAI_AD_TOKEN?.trim();
  if (!endpoint || !(apiKey || adToken)) return undefined;
  const baseUrl = normalizeAzureEndpoint(endpoint);
  if (!baseUrl) return undefined;
  return {
    baseUrl,
    apiKey: apiKey || undefined,
    adToken: adToken || undefined,
    apiVersion: env.AZURE_OPENAI_API_VERSION?.trim() || undefined,
    deployments: env.AZURE_OPENAI_DEPLOYMENTS,
  };
};
/** Azure is validly selected: the lock, or exactly `TACHI_OPENAI_TRANSPORT=azure` (a typo is "requested" but not "selected"). */
export const isAzureOpenAISelected = (env: Env = process.env): boolean =>
  isProviderLocked(env) || env.TACHI_OPENAI_TRANSPORT?.trim().toLowerCase() === "azure";
export const hasAzureOpenAI = (env: Env = process.env): boolean => isAzureOpenAISelected(env) && !!getAzureOpenAIConfig(env);

// "OpenAI available" = a direct key OR an Azure deployment (same tools, different transport).
// Fail closed: once Azure is requested (or the lock is on), a leftover OPENAI_API_KEY never counts.
export const hasOpenAIApiKey = (env: Env = process.env): boolean =>
  isAzureOpenAIRequested(env) ? hasAzureOpenAI(env) : !!env.OPENAI_API_KEY;

export const getPerplexityApiKey = (): string | undefined => process.env.PERPLEXITY_API_KEY;
export const hasPerplexityApiKey = (env: Env = process.env): boolean => !isProviderLocked(env) && !!env.PERPLEXITY_API_KEY;

// Gemini/Google - supports both GOOGLE_API_KEY (preferred) and GEMINI_API_KEY (fallback),
// matching the precedence in src/tools/gemini-tools.ts
export const getGeminiApiKey = (): string | undefined =>
  process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY;
export const hasGeminiApiKey = (env: Env = process.env): boolean =>
  !isProviderLocked(env) && !!(env.GOOGLE_API_KEY || env.GEMINI_API_KEY);

export const getOpenRouterApiKey = (): string | undefined => process.env.OPENROUTER_API_KEY;
export const hasOpenRouterApiKey = (env: Env = process.env): boolean => !isProviderLocked(env) && !!env.OPENROUTER_API_KEY;

export const getQwenApiKey = (): string | undefined => process.env.QWEN_API_KEY;
export const hasQwenApiKey = (): boolean => !isProviderLocked() && !!process.env.QWEN_API_KEY;

export const getDeepSeekApiKey = (): string | undefined => process.env.DEEPSEEK_API_KEY;
export const hasDeepSeekApiKey = (): boolean => !isProviderLocked() && !!process.env.DEEPSEEK_API_KEY;

// Local LLM (Ollama / LM Studio / llama.cpp / vLLM — any OpenAI-compatible endpoint)
// No API key required; presence is implied by a running local server.
// Defaults target Ollama. Override via LOCAL_LLM_BASE_URL / LOCAL_LLM_MODEL.
export const getLocalLLMBaseUrl = (): string =>
  process.env.LOCAL_LLM_BASE_URL || "http://localhost:11434/v1"; // Ollama default (LM Studio: http://localhost:1234/v1)
export const getLocalLLMModel = (): string =>
  process.env.LOCAL_LLM_MODEL || "hermes3"; // Nous Hermes
export const getLocalLLMApiKey = (): string => process.env.LOCAL_LLM_API_KEY || "local"; // most local servers ignore this
// Treat local as "available" once the user has opted in by setting a base URL or model.
export const hasLocalLLM = (env: Env = process.env): boolean =>
  !!(env.LOCAL_LLM_BASE_URL || env.LOCAL_LLM_MODEL);
