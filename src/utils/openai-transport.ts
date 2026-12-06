/**
 * OpenAI transport resolution — where the OpenAI tools send requests and how they authenticate.
 *
 * Two transports speak the same Responses / Chat Completions wire format:
 *   - openai: api.openai.com, `Authorization: Bearer <OPENAI_API_KEY>`
 *   - azure:  <AZURE_OPENAI_ENDPOINT>/openai/v1, `api-key` header (or an Entra ID bearer token),
 *             and the request's `model` is the tenant's DEPLOYMENT name.
 *
 * Azure is selected by `TACHI_OPENAI_TRANSPORT=azure` (or the provider lock), never by the
 * mere presence of AZURE_OPENAI_* in the environment. Once selected it wins over
 * OPENAI_API_KEY and FAILS CLOSED — a missing endpoint/credential or an unusable URL yields
 * no transport at all, never a quiet fall-through to api.openai.com.
 */

import { currentConfig, deploymentNameError, getUserConfigPath, loadUserConfig, type UserConfig } from "../config/user-config.js";
import { getAzureOpenAIConfig, isAzureOpenAIRequested, isAzureOpenAISelected } from "./api-keys.js";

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

export interface AzureDeployments {
  map: Map<string, string>;
  source: Record<string, "env" | "config">;
}

/**
 * The config for this env: the file a custom env names in TACHI_CONFIG_FILE, otherwise the
 * process's current config (never the default path on the strength of a custom env alone).
 * A read problem means "no config entries", never a throw.
 */
function configFor(env: Env): UserConfig | undefined {
  try {
    return env !== process.env && env.TACHI_CONFIG_FILE ? loadUserConfig(getUserConfigPath(env)).config : currentConfig();
  } catch {
    return undefined;
  }
}

/**
 * Model id -> Azure deployment name. Per model id: AZURE_OPENAI_DEPLOYMENTS (env) > the config
 * file's `azure.deployments` > absent (the id goes out unchanged). Config entries are
 * re-checked here so a value that slipped past load validation still cannot be used.
 */
export function resolveAzureDeployments(env: Env = process.env, config?: UserConfig): AzureDeployments {
  const map = parseDeployments(env.AZURE_OPENAI_DEPLOYMENTS);
  const source: Record<string, "env" | "config"> = {};
  for (const model of map.keys()) source[model] = "env";
  const fromConfig = (config ?? configFor(env))?.azure?.deployments ?? {};
  for (const [model, name] of Object.entries(fromConfig)) {
    if (map.has(model) || typeof name !== "string" || deploymentNameError(name)) continue;
    map.set(model, name);
    source[model] = "config";
  }
  return { map, source };
}

export function getOpenAITransport(env: Env = process.env, config?: UserConfig): OpenAITransport | null {
  const azureRequested = isAzureOpenAIRequested(env);
  const azure = isAzureOpenAISelected(env) ? getAzureOpenAIConfig(env) : undefined;
  if (azure) {
    const base = azure.baseUrl;
    const query = azure.apiVersion ? `?api-version=${encodeURIComponent(azure.apiVersion)}` : "";
    // Config deployments are read only here: with Azure not selected they have no effect.
    const deployments = resolveAzureDeployments(env, config).map;
    return {
      provider: "azure",
      label: "Azure OpenAI",
      responsesUrl: `${base}/responses${query}`,
      chatUrl: `${base}/chat/completions${query}`,
      headers: azure.apiKey ? { "api-key": azure.apiKey } : { Authorization: `Bearer ${azure.adToken}` },
      resolveModel: (model) => deployments.get(model) ?? model,
    };
  }

  // Azure requested (transport switch or provider lock) but the config is unusable — fail closed
  if (azureRequested) return null;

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
