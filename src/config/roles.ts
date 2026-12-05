/**
 * Role registry and resolver.
 *
 * Precedence for every role: env var > config file > pinned default.
 * Resolution never throws: a bad value falls through to the next source with a warning.
 *
 * Import rule: this module must NOT import model-constants.ts or openrouter-tools.ts (both
 * import it). Pins come from the leaf module model-pins.ts.
 */

import { loadUserConfig, type UserConfig } from "./user-config.js";
import { PINS } from "./model-pins.js";
import {
  hasGeminiApiKey,
  hasGrokApiKey,
  hasLocalLLM,
  hasOpenAIApiKey,
  hasOpenRouterApiKey,
  hasPerplexityApiKey,
  isProviderLocked,
  isAzureOpenAIRequested,
  isAzureOpenAISelected,
  getAzureOpenAIConfig,
} from "../utils/api-keys.js";

export type RoleKind = "choice" | "list" | "model";
export type RoleProvider = "gemini" | "openai" | "grok" | "perplexity" | "openrouter" | "mixed";
export type RoleSource = "env" | "config" | "auto" | "default";

export interface RoleDef {
  id: string;
  kind: RoleKind;
  label: string;
  /** Env var names, first set wins. */
  env: readonly string[];
  pinned: string;
  provider: RoleProvider;
  usedBy: readonly string[];
  choices?: readonly string[];
  /** OpenRouter rolling alias (discovery only; never sent as a model id). */
  alias?: string;
  /** Pattern of ids that belong to this model family (discovery). */
  family?: RegExp;
  /** Prefix OpenRouter's listing puts before a direct-provider id. */
  listingPrefix?: string;
  /** No env name, cannot be set; always resolves to its pin. */
  watchOnly?: boolean;
}

export interface ResolvedRole {
  id: string;
  value: string;
  source: RoleSource;
  warnings: string[];
}

const JURORS = [
  "grok", "openai", "qwen", "qwen_reason", "kimi", "perplexity",
  "minimax", "deepseek", "glm", "stepfun", "local",
] as const;

export const ROLES: readonly RoleDef[] = [
  { id: "judge", kind: "choice", label: "Judge", env: ["TACHI_JUDGE"], pinned: "gemini", provider: "mixed",
    usedBy: ["jury", "diff_review", "plan_critique"], choices: ["gemini", "openai"] },
  { id: "search", kind: "choice", label: "Search provider", env: ["TACHI_SEARCH", "DEFAULT_SEARCH_PROVIDER"],
    pinned: "perplexity", provider: "mixed", usedBy: ["tachi", "scout"],
    choices: ["perplexity", "grok", "openai", "gemini"] },
  { id: "jury", kind: "list", label: "Default jurors", env: ["TACHI_JURY_DEFAULT"],
    pinned: "grok,deepseek,kimi,openai", provider: "mixed", usedBy: ["jury"], choices: JURORS },
  { id: "planner", kind: "choice", label: "Planner tier", env: ["TACHI_PLANNER_TIER"], pinned: "quality",
    provider: "openrouter", usedBy: ["planner_maker"], choices: ["quality", "standard"] },
  { id: "model.gemini_pro", kind: "model", label: "Gemini Pro model", env: ["TACHI_GEMINI_PRO_MODEL"],
    pinned: PINS.geminiPro, provider: "gemini",
    usedBy: ["gemini_judge", "gemini_analyze_text", "gemini_analyze_code", "gemini_brainstorm", "jury"],
    alias: "~google/gemini-pro-latest", listingPrefix: "google/" },
  { id: "model.jury_openai", kind: "model", label: "Jury OpenAI model", env: ["TACHI_JURY_OPENAI_MODEL"],
    pinned: PINS.juryOpenai, provider: "openai", usedBy: ["jury"],
    alias: "~openai/gpt-sol-latest", listingPrefix: "openai/" },
  { id: "model.openai_flagship", kind: "model", label: "OpenAI flagship", env: [], watchOnly: true,
    pinned: PINS.openaiFlagship, provider: "openai",
    usedBy: ["openai_reason", "openai_brainstorm", "openai_code_review"],
    alias: "~openai/gpt-astra-latest", listingPrefix: "openai/" },
  { id: "model.grok", kind: "model", label: "Grok flagship", env: [], watchOnly: true,
    pinned: PINS.grok, provider: "grok",
    usedBy: ["grok_reason", "grok_code", "grok_debug", "grok_architect", "grok_brainstorm", "grok_search"],
    alias: "~x-ai/grok-latest", listingPrefix: "x-ai/" },
  { id: "model.jev", kind: "model", label: "Jev model", env: ["TACHI_MODEL_JEV"], pinned: PINS.jev,
    provider: "openrouter", usedBy: ["jev_decide"], alias: "~typesafe/jev-latest" },
  { id: "model.kimi", kind: "model", label: "Kimi model", env: ["TACHI_MODEL_KIMI"], pinned: PINS.kimi,
    provider: "openrouter", usedBy: ["kimi_thinking", "kimi_code", "kimi_decompose", "kimi_long_context", "jury"],
    alias: "~moonshotai/kimi-latest" },
  { id: "model.deepseek", kind: "model", label: "DeepSeek model", env: ["TACHI_MODEL_DEEPSEEK"],
    pinned: PINS.deepseek, provider: "openrouter", usedBy: ["deepseek_reason", "deepseek_algo", "jury"],
    alias: "~deepseek/deepseek-pro-latest" },
  { id: "model.glm", kind: "model", label: "GLM model", env: ["TACHI_MODEL_GLM"], pinned: PINS.glm,
    provider: "openrouter", usedBy: ["glm_reason", "jury"], alias: "~z-ai/glm-latest" },
  { id: "model.minimax", kind: "model", label: "MiniMax model", env: ["TACHI_MODEL_MINIMAX"],
    pinned: PINS.minimax, provider: "openrouter", usedBy: ["minimax_code", "minimax_agent", "jury"],
    family: /^minimax\/minimax-m\d+(\.\d+)?$/ },
  { id: "model.stepfun", kind: "model", label: "StepFun model", env: ["TACHI_MODEL_STEPFUN"],
    pinned: PINS.stepfun, provider: "openrouter", usedBy: ["stepfun_reason", "jury"],
    family: /^stepfun\/step-\d+(\.\d+)?(-preview)?$/ },
  { id: "model.qwen_max", kind: "model", label: "Qwen Max model", env: ["TACHI_MODEL_QWEN_MAX"],
    pinned: PINS.qwenMax, provider: "openrouter", usedBy: ["qwen_algo", "qwen_reason", "jury"],
    family: /^qwen\/qwen\d+(\.\d+)?-max(-\d{4})?$/ },
  { id: "model.qwen_coder", kind: "model", label: "Qwen Coder model", env: ["TACHI_MODEL_QWEN_CODER"],
    pinned: PINS.qwenCoder, provider: "openrouter",
    usedBy: ["qwen_coder", "qwen_competitive", "testgen", "jury"],
    family: /^qwen\/qwen\d+(\.\d+)?-coder-next$/ },
];

const MODEL_ID_RE = /^[A-Za-z0-9._:/-]{1,100}$/;

function findRole(id: string): RoleDef | undefined {
  return ROLES.find((r) => r.id === id);
}

function parseList(value: string): string[] {
  const out: string[] = [];
  for (const part of value.split(",")) {
    const p = part.trim();
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

/** Error text, or null when `value` is acceptable for the role. */
export function validateRoleValue(id: string, value: string): string | null {
  const role = findRole(id);
  if (!role) return `unknown role "${id}"`;
  if (role.watchOnly) return `${id} is watch-only and cannot be set`;
  if (role.kind === "choice") {
    return role.choices!.includes(value) ? null : `${id} must be one of: ${role.choices!.join(", ")} (got "${value}")`;
  }
  if (role.kind === "list") {
    const items = parseList(value);
    if (items.length === 0) return `${id} needs at least one item`;
    const bad = items.filter((i) => !role.choices!.includes(i));
    return bad.length ? `${id}: unknown item ${bad.map((b) => `"${b}"`).join(", ")}; available: ${role.choices!.join(", ")}` : null;
  }
  if (value.startsWith("~")) return `${id}: rolling aliases ("~...") are never valid model ids`;
  return MODEL_ID_RE.test(value) ? null : `${id}: model id must be 1-100 chars of [A-Za-z0-9._:/-]`;
}

function normalize(role: RoleDef, value: string): string {
  return role.kind === "list" ? parseList(value).join(",") : value;
}

export function resolveRole(
  id: string,
  env: NodeJS.ProcessEnv = process.env,
  config?: UserConfig,
): ResolvedRole {
  const warnings: string[] = [];
  const role = findRole(id);
  if (!role) return { id, value: "", source: "default", warnings };
  if (role.watchOnly) return { id, value: role.pinned, source: "default", warnings };

  let cfg = config;
  if (!cfg) {
    const loaded = loadUserConfig();
    cfg = loaded.config;
    warnings.push(...loaded.warnings);
  }

  for (const name of role.env) {
    const raw = env[name]?.trim();
    if (!raw) continue;
    const err = validateRoleValue(id, raw);
    if (err === null) return { id, value: normalize(role, raw), source: "env", warnings };
    warnings.push(`${name}: ${err}; ignored`);
    break; // an invalid first-set name is not shadowed by a later legacy name
  }

  const fromConfig = cfg.roles[id]?.trim();
  if (fromConfig) {
    const err = validateRoleValue(id, fromConfig);
    if (err === null) return { id, value: normalize(role, fromConfig), source: "config", warnings };
    warnings.push(`config roles.${id}: ${err}; ignored`);
  }

  return { id, value: role.pinned, source: "default", warnings };
}

export function resolveAllRoles(env: NodeJS.ProcessEnv = process.env, config?: UserConfig): ResolvedRole[] {
  const cfg = config ?? loadUserConfig().config;
  return ROLES.map((r) => resolveRole(r.id, env, cfg));
}

export function roleForPinnedModel(modelId: string): RoleDef | undefined {
  return ROLES.find((r) => r.kind === "model" && r.pinned === modelId);
}

// ---------------------------------------------------------------------------
// Availability
// ---------------------------------------------------------------------------

export interface KeySet {
  gemini: boolean;
  openai: boolean;
  grok: boolean;
  perplexity: boolean;
  openrouter: boolean;
  local?: boolean;
  locked?: boolean;
}

/**
 * Which providers are reachable. For the live process env this delegates to the has*ApiKey
 * helpers (the single source of truth). For an injected env it derives the same answer from
 * that env, using the env-aware Azure/lock helpers.
 */
export function detectKeys(env: NodeJS.ProcessEnv = process.env): KeySet {
  if (env === process.env) {
    return {
      gemini: hasGeminiApiKey(),
      openai: hasOpenAIApiKey(),
      grok: hasGrokApiKey(),
      perplexity: hasPerplexityApiKey(),
      openrouter: hasOpenRouterApiKey(),
      local: hasLocalLLM(),
      locked: isProviderLocked(),
    };
  }
  const locked = isProviderLocked(env);
  const azureOk = isAzureOpenAISelected(env) && !!getAzureOpenAIConfig(env);
  return {
    gemini: !locked && !!(env.GOOGLE_API_KEY || env.GEMINI_API_KEY),
    openai: isAzureOpenAIRequested(env) ? azureOk : !!env.OPENAI_API_KEY,
    grok: !locked && !!(env.XAI_API_KEY || env.GROK_API_KEY),
    perplexity: !locked && !!env.PERPLEXITY_API_KEY,
    openrouter: !locked && !!env.OPENROUTER_API_KEY,
    local: !!(env.LOCAL_LLM_BASE_URL || env.LOCAL_LLM_MODEL),
    locked,
  };
}

type Reachable = "gemini" | "openai" | "grok" | "perplexity" | "openrouter" | "local";

function reachable(provider: string, keys: KeySet): boolean {
  if (keys.locked) {
    // Under the lock only Azure-backed OpenAI and loopback local models are reachable.
    return (provider === "openai" && keys.openai) || (provider === "local" && !!keys.local);
  }
  return !!keys[provider as Reachable];
}

const PROVIDER_LABEL: Record<string, string> = {
  gemini: "Gemini", openai: "OpenAI", grok: "Grok", perplexity: "Perplexity",
  openrouter: "OpenRouter", local: "local LLM",
};

function whyUnavailable(provider: string, keys: KeySet): string {
  return keys.locked ? `${PROVIDER_LABEL[provider] ?? provider} blocked by provider lock` : `no ${PROVIDER_LABEL[provider] ?? provider} key`;
}

/** Which provider a juror name needs (mirrors JUROR_REGISTRY in jury-tool.ts). */
const JUROR_PROVIDER: Record<string, Reachable> = {
  grok: "grok", openai: "openai", qwen: "openrouter", qwen_reason: "openrouter", kimi: "openrouter",
  perplexity: "perplexity", minimax: "openrouter", deepseek: "openrouter", glm: "openrouter",
  stepfun: "openrouter", local: "local",
};

const SEARCH_FALLBACK_ORDER = ["perplexity", "grok", "openai", "gemini"] as const;

export interface EffectiveRole {
  preferred: string;
  source: RoleSource;
  effective: string | null;
  reason?: string;
}

export function resolveEffective(
  roleId: string,
  keys: KeySet = detectKeys(),
  env: NodeJS.ProcessEnv = process.env,
  config?: UserConfig,
): EffectiveRole {
  const resolved = resolveRole(roleId, env, config);
  const { value: preferred, source } = resolved;
  const role = findRole(roleId);
  const base = { preferred, source };
  if (!role) return { ...base, effective: null, reason: `unknown role "${roleId}"` };

  if (roleId === "judge") {
    if (reachable(preferred, keys)) return { ...base, effective: preferred };
    const other = preferred === "gemini" ? "openai" : "gemini";
    const reason = whyUnavailable(preferred, keys);
    if (reachable(other, keys)) return { ...base, effective: other, reason };
    return { ...base, effective: null, reason: keys.locked ? "no judge reachable under provider lock" : "no Gemini or OpenAI key" };
  }

  if (roleId === "search") {
    if (reachable(preferred, keys)) return { ...base, effective: preferred };
    const reason = whyUnavailable(preferred, keys);
    const next = SEARCH_FALLBACK_ORDER.find((p) => p !== preferred && reachable(p, keys));
    return next
      ? { ...base, effective: next, reason }
      : { ...base, effective: null, reason: "no search provider available" };
  }

  if (roleId === "jury") {
    const jurors = parseList(preferred);
    const kept = jurors.filter((j) => reachable(JUROR_PROVIDER[j], keys));
    const dropped = jurors.filter((j) => !kept.includes(j));
    const reason = dropped.length
      ? `dropped ${dropped.map((j) => `${j} (${whyUnavailable(JUROR_PROVIDER[j], keys)})`).join(", ")}`
      : undefined;
    return { ...base, effective: kept.length ? kept.join(",") : null, ...(reason ? { reason } : {}) };
  }

  // Model roles and the planner: usable only when the role's provider is reachable.
  const provider = role.provider;
  if (provider === "mixed" || reachable(provider, keys)) return { ...base, effective: preferred };
  return { ...base, effective: null, reason: whyUnavailable(provider, keys) };
}

export function selectSearchProvider(
  env: NodeJS.ProcessEnv = process.env,
  config?: UserConfig,
  keys: KeySet = detectKeys(env),
): { provider: "perplexity" | "grok" | "openai" | "gemini" | null; source: RoleSource | "fallback" } {
  const r = resolveEffective("search", keys, env, config);
  if (r.effective === null) return { provider: null, source: "fallback" };
  return {
    provider: r.effective as "perplexity" | "grok" | "openai" | "gemini",
    source: r.effective === r.preferred ? r.source : "fallback",
  };
}

// ---------------------------------------------------------------------------
// Panels
// ---------------------------------------------------------------------------

export type PanelName = "jury" | "diff_review" | "plan_critique";

/** Panelists of the two review panels and the provider each is gated on (see the tool files). */
const REVIEW_PANELS: Record<"diff_review" | "plan_critique", ReadonlyArray<{ name: string; provider: Reachable }>> = {
  diff_review: [
    { name: "kimi", provider: "openrouter" },
    { name: "deepseek", provider: "openrouter" },
    { name: "gpt", provider: "openai" },
  ],
  plan_critique: [
    { name: "deepseek", provider: "openrouter" },
    { name: "grok", provider: "grok" },
    { name: "gpt", provider: "openai" },
  ],
};

const PANEL_MIN: Record<PanelName, number> = { jury: 2, diff_review: 1, plan_critique: 1 };

export function canRunPanel(
  panel: PanelName,
  keys: KeySet = detectKeys(),
  env: NodeJS.ProcessEnv = process.env,
  config?: UserConfig,
): { ok: boolean; reason?: string; participants: string[]; judge: string | null } {
  const judge = resolveEffective("judge", keys, env, config).effective;
  let participants: string[];
  if (panel === "jury") {
    const eff = resolveEffective("jury", keys, env, config).effective;
    participants = eff ? eff.split(",") : [];
  } else {
    participants = REVIEW_PANELS[panel].filter((p) => reachable(p.provider, keys)).map((p) => p.name);
  }
  const min = PANEL_MIN[panel];
  if (participants.length < min) {
    return { ok: false, reason: `needs ${min} participant${min === 1 ? "" : "s"}`, participants, judge };
  }
  if (!judge) return { ok: false, reason: "no judge available", participants, judge };
  return { ok: true, participants, judge };
}
