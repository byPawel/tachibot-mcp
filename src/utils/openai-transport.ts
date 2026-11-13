/**
 * OpenAI transport resolution — where the OpenAI tools send requests and how they authenticate.
 *
 * Two transports speak the same Responses / Chat Completions wire format:
 *   - openai: api.openai.com, `Authorization: Bearer <OPENAI_API_KEY>`
 *   - azure:  <AZURE_OPENAI_ENDPOINT>/openai/v1, `api-key` header (or an Entra ID bearer token),
 *             and the request's `model` is the tenant's DEPLOYMENT name.
 *
 * Azure wins when both are configured: setting AZURE_OPENAI_ENDPOINT is an explicit opt-in,
 * usually made because traffic must stay inside the tenant. For the same reason it FAILS
 * CLOSED — an endpoint with no credential or an unusable URL yields no transport at all,
 * never a quiet fall-through to api.openai.com on a leftover OPENAI_API_KEY.
 */

import { getAzureOpenAIConfig, isAzureOpenAIRequested, isProviderLocked } from "./api-keys.js";

export interface OpenAITransport {
  provider: "openai" | "azure";
  /** Human label for error messages. */
  label: string;
  responsesUrl: string;
  chatUrl: string;
  headers: Record<string, string>;
  /** Model id → the name the endpoint expects (Azure deployment name; identity on OpenAI). */
  resolveModel(model: string): string;
}

type Env = Record<string, string | undefined>;

const OPENAI_BASE_URL = "https://api.openai.com/v1";

/**
 * Parse `model=deployment,model=deployment`. An entry that is not exactly one `a=b` pair is
 * dropped whole (so `a=b=typo` cannot select deployment `b`); the model then goes out under
 * its own id and Azure's 404 points at the mapping.
 */
function parseDeployments(raw: string | undefined): Map<string, string> {
  const map = new Map<string, string>();
  for (const pair of (raw ?? "").split(",")) {
    const parts = pair.split("=").map((s) => s.trim());
    if (parts.length === 2 && parts[0] && parts[1]) map.set(parts[0], parts[1]);
  }
  return map;
}

export function getOpenAITransport(env: Env = process.env): OpenAITransport | null {
  const azure = getAzureOpenAIConfig(env);
  if (azure) {
    const base = azure.baseUrl;
    const query = azure.apiVersion ? `?api-version=${encodeURIComponent(azure.apiVersion)}` : "";
    const deployments = parseDeployments(azure.deployments);
    return {
      provider: "azure",
      label: "Azure OpenAI",
      responsesUrl: `${base}/responses${query}`,
      chatUrl: `${base}/chat/completions${query}`,
      headers: azure.apiKey ? { "api-key": azure.apiKey } : { Authorization: `Bearer ${azure.adToken}` },
      resolveModel: (model) => deployments.get(model) ?? model,
    };
  }

  // Azure requested but broken, or the provider lock is on without Azure — fail closed
  if (isAzureOpenAIRequested(env) || isProviderLocked(env)) return null;

  const key = env.OPENAI_API_KEY;
  if (!key) return null;
  return {
    provider: "openai",
    label: "OpenAI",
    responsesUrl: `${OPENAI_BASE_URL}/responses`,
    chatUrl: `${OPENAI_BASE_URL}/chat/completions`,
    headers: { Authorization: `Bearer ${key}` },
    resolveModel: (model) => model,
  };
}
