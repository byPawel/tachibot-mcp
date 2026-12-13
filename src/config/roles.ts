/**
 * Role registry and resolver.
 *
 * Precedence for every role: env var > config file > opt-in auto > pinned default.
 * Auto (config `auto.<id>: true`) follows the listed successor of an OpenRouter model role once
 * it passed the checks in models/auto-eligibility.ts and a probe; see models/auto-state.ts.
 * Resolution never throws: a bad value falls through to the next source with a warning.
 *
 * Import rule: this module must NOT import model-constants.ts or openrouter-tools.ts (both
 * import it). Pins come from the leaf module model-pins.ts.
 */

import { loadUserConfig, type UserConfig } from "./user-config.js";
import { PINS } from "./model-pins.js";
import { isKeyShaped } from "./key-shape.js";
import { isLoopbackUrl } from "../utils/provider-lock.js";
import { decideAuto, type AutoFiles } from "../models/auto-state.js";
import { autoRoute } from "../models/auto-eligibility.js";

/** local-tools.ts default (Ollama) when LOCAL_LLM_BASE_URL is unset. */
const DEFAULT_LOCAL_LLM_URL = "http://localhost:11434/v1";
import {
  hasGeminiApiKey,
  hasGrokApiKey,
  hasLocalLLM,
  hasOpenAIApiKey,
  hasOpenRouterApiKey,
  hasPerplexityApiKey,
  isProviderLocked,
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
  /** Ids of this role's tier in the provider's OWN model list (direct providers; auto discovery). */
  nativeFamily?: RegExp;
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
  "minimax", "deepseek", "glm", "local",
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
    usedBy: ["gemini_judge", "gemini_analyze_text", "gemini_analyze_code", "gemini_brainstorm", "jury", "diff_review", "plan_critique"],
    alias: "~google/gemini-pro-latest", listingPrefix: "google/" },
  { id: "model.jury_openai", kind: "model", label: "Jury OpenAI model", env: ["TACHI_JURY_OPENAI_MODEL"],
    pinned: PINS.juryOpenai, provider: "openai",
    usedBy: ["jury", "openai_search", "openai_explain", "planner_maker", "diff_review", "plan_critique"],
    alias: "~openai/gpt-sol-latest", listingPrefix: "openai/", nativeFamily: /^gpt-\d+(\.\d+)?-sol$/ },
  { id: "model.openai_flagship", kind: "model", label: "OpenAI flagship", env: [], watchOnly: true,
    pinned: PINS.openaiFlagship, provider: "openai",
    usedBy: ["openai_reason", "openai_brainstorm", "openai_code_review", "diff_review", "plan_critique", "spec_writer", "tachi"],
    alias: "~openai/gpt-astra-latest", listingPrefix: "openai/", nativeFamily: /^gpt-\d+(\.\d+)?-astra$/ },
  { id: "model.grok", kind: "model", label: "Grok flagship", env: [], watchOnly: true,
    pinned: PINS.grok, provider: "grok",
    usedBy: ["grok_reason", "grok_code", "grok_debug", "grok_architect", "grok_brainstorm", "grok_search"],
    alias: "~x-ai/grok-latest", listingPrefix: "x-ai/", nativeFamily: /^grok-\d+\.\d+$/ },
  { id: "model.jev", kind: "model", label: "Jev model", env: ["TACHI_MODEL_JEV"], pinned: PINS.jev,
    provider: "openrouter", usedBy: ["jev_decide"], alias: "~typesafe/jev-latest" },
  { id: "model.kimi", kind: "model", label: "Kimi model", env: ["TACHI_MODEL_KIMI"], pinned: PINS.kimi,
    provider: "openrouter", usedBy: ["kimi_thinking", "kimi_code", "kimi_decompose", "kimi_long_context", "blog_writer", "diff_review", "jury"],
    alias: "~moonshotai/kimi-latest" },
  { id: "model.deepseek", kind: "model", label: "DeepSeek model", env: ["TACHI_MODEL_DEEPSEEK"],
    pinned: PINS.deepseek, provider: "openrouter", usedBy: ["deepseek_reason", "deepseek_algo", "diff_review", "plan_critique", "security_review", "jury"],
    alias: "~deepseek/deepseek-pro-latest" },
  { id: "model.glm", kind: "model", label: "GLM model", env: ["TACHI_MODEL_GLM"], pinned: PINS.glm,
    provider: "openrouter", usedBy: ["glm_reason", "jury"], alias: "~z-ai/glm-latest" },
  { id: "model.minimax", kind: "model", label: "MiniMax model", env: ["TACHI_MODEL_MINIMAX"],
    pinned: PINS.minimax, provider: "openrouter", usedBy: ["minimax_code", "minimax_agent", "jury"],
    family: /^minimax\/minimax-m\d+(\.\d+)?$/ },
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
  // Never a credential, never echoed (a list is checked item by item).
  if (isKeyShaped(value) || value.split(",").some((p) => isKeyShaped(p))) {
    return `${id}: the value looks like an API key (not shown); config and role values never hold credentials`;
  }
  if (role.kind === "choice") {
    return role.choices!.includes(value.toLowerCase()) ? null : `${id} must be one of: ${role.choices!.join(", ")} (got "${value}")`;
  }
  if (role.kind === "list") {
    const items = parseList(value);
    if (items.length === 0) return `${id} needs at least one item`;
    const bad = items.filter((i) => !role.choices!.includes(i) && !(id === "jury" && i === "hermes"));
    return bad.length ? `${id}: unknown item ${bad.map((b) => `"${b}"`).join(", ")}; available: ${role.choices!.join(", ")}` : null;
  }
  if (value.startsWith("~")) return `${id}: rolling aliases ("~...") are never valid model ids`;
  return MODEL_ID_RE.test(value) ? null : `${id}: model id must be 1-100 chars of [A-Za-z0-9._:/-]`;
}

function normalize(role: RoleDef, value: string): string {
  if (role.kind !== "list") return value;
  // "hermes" is a legacy alias of the local juror; mapped here so every reader sees one name.
  const items = parseList(value);
  return (role.id === "jury" ? [...new Set(items.map((i) => (i === "hermes" ? "local" : i)))] : items).join(",");
}

/** Choice and list values are lower-case words; accept any casing (TACHI_PLANNER_TIER=STANDARD, TACHI_JURY_DEFAULT=Grok,Kimi). */
function caseFold(role: RoleDef, value: string | undefined): string | undefined {
  return role.kind === "choice" || role.kind === "list" ? value?.toLowerCase() : value;
}

export function resolveRole(
  id: string,
  env: NodeJS.ProcessEnv = process.env,
  config?: UserConfig,
  autoFiles?: AutoFiles,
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
    const raw = caseFold(role, env[name]?.trim());
    if (!raw) continue;
    // Legacy DEFAULT_SEARCH_PROVIDER=both is a Scout-only mode (Scout reads it itself): not a role value.
    if (name === "DEFAULT_SEARCH_PROVIDER" && raw === "both") continue;
    const err = validateRoleValue(id, raw);
    if (err === null) return { id, value: normalize(role, raw), source: "env", warnings };
    warnings.push(`${name}: ${err}; ignored`);
    break; // an invalid first-set name is not shadowed by a later legacy name
  }

  const fromConfig = caseFold(role, cfg.roles[id]?.trim());
  if (fromConfig) {
    const err = validateRoleValue(id, fromConfig);
    if (err === null) return { id, value: normalize(role, fromConfig), source: "config", warnings };
    warnings.push(`config roles.${id}: ${err}; ignored`);
  }

  // Only the roles that go out through callOpenRouter get their auto candidate here. OpenAI,
  // Gemini, Grok and Jev keep resolving to the pin: their call sites try the candidate first
  // and the pin next (models/auto-call.ts), so the pin's own fallbacks and API rules stay in force.
  if (role.kind === "model" && autoRoute(role) === "resolve") {
    const auto = decideAuto(role, env, cfg, autoFiles);
    if (auto.state === "active") return { id, value: auto.candidate, source: "auto", warnings };
  }

  return { id, value: role.pinned, source: "default", warnings };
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

/** Which providers are reachable in `env`: one path, through the has*ApiKey helpers. */
export function detectKeys(env: NodeJS.ProcessEnv = process.env): KeySet {
  return {
    gemini: hasGeminiApiKey(env),
    openai: hasOpenAIApiKey(env),
    grok: hasGrokApiKey(env),
    perplexity: hasPerplexityApiKey(env),
    openrouter: hasOpenRouterApiKey(env),
    // Under the lock the fetch guard allows loopback only: a remote LOCAL_LLM_BASE_URL is not reachable.
    local: hasLocalLLM(env) && (!isProviderLocked(env) || isLoopbackUrl(env.LOCAL_LLM_BASE_URL || DEFAULT_LOCAL_LLM_URL)),
    locked: isProviderLocked(env),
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

/** Whether `provider` can be called at all from here (key present and, under the lock, allowed). */
export function providerReachable(provider: string, keys: KeySet = detectKeys()): boolean {
  return reachable(provider, keys);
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
  local: "local",
};

/** Order used to top up a default panel that has fewer than 2 reachable jurors. */
export const JUROR_TOP_UP_ORDER = ["grok", "deepseek", "kimi", "openai", "glm", "minimax", "qwen_reason", "perplexity", "local"] as const;

/** Every juror name that is reachable with `keys`. */
export function reachableJurors(keys: KeySet = detectKeys()): string[] {
  return Object.keys(JUROR_PROVIDER).filter((j) => reachable(JUROR_PROVIDER[j], keys));
}

/** Top `jurors` up from the other reachable jurors (fixed order) to at most 4. */
export function topUpJurors(jurors: string[], keys: KeySet = detectKeys()): { jurors: string[]; added: string[] } {
  const out = [...jurors];
  const added: string[] = [];
  for (const j of JUROR_TOP_UP_ORDER) {
    if (out.length >= 4) break;
    if (!out.includes(j) && reachable(JUROR_PROVIDER[j], keys)) { out.push(j); added.push(j); }
  }
  return { jurors: out, added };
}

/** Whether one juror can be called, and if not why (never throws; unknown names are unreachable). */
export function jurorReachability(name: string, keys: KeySet = detectKeys()): { ok: boolean; reason?: string } {
  const provider = JUROR_PROVIDER[name];
  if (!provider) return { ok: false, reason: "unknown juror" };
  return providerReachability(provider, keys);
}

/** Like providerReachable, with the reason when it is not (no key, or blocked by the lock). */
export function providerReachability(provider: string, keys: KeySet = detectKeys()): { ok: boolean; reason?: string } {
  return reachable(provider, keys) ? { ok: true } : { ok: false, reason: whyUnavailable(provider, keys) };
}

const SEARCH_FALLBACK_ORDER = ["perplexity", "grok", "openai", "gemini"] as const;

/** Under the lock openai_search registers only with AZURE_ALLOW_WEB_SEARCH=1 (Bing grounding). */
function searchAllowed(provider: string, keys: KeySet, env: NodeJS.ProcessEnv): boolean {
  return reachable(provider, keys) && !(keys.locked && provider === "openai" && env.AZURE_ALLOW_WEB_SEARCH !== "1");
}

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
    const searchOk = (p: string) => searchAllowed(p, keys, env);
    if (searchOk(preferred)) return { ...base, effective: preferred };
    const reason = keys.locked && preferred === "openai" && reachable("openai", keys)
      ? "web search not allowed under lock"
      : whyUnavailable(preferred, keys);
    const next = SEARCH_FALLBACK_ORDER.find((p) => p !== preferred && searchOk(p));
    return next
      ? { ...base, effective: next, reason }
      : {
          ...base,
          effective: null,
          reason: keys.locked && reachable("openai", keys) ? "web search not allowed under lock" : "no search provider available",
        };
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

/** The selected search provider first, then the remaining usable ones in fallback order. */
export function searchProviderChain(
  env: NodeJS.ProcessEnv = process.env,
  config?: UserConfig,
  keys: KeySet = detectKeys(env),
): Array<"perplexity" | "grok" | "openai" | "gemini"> {
  const first = selectSearchProvider(env, config, keys).provider;
  if (!first) return [];
  return [first, ...SEARCH_FALLBACK_ORDER.filter((p) => p !== first && searchAllowed(p, keys, env))];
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
  // The jury runs on ANY reachable jurors (a thin default panel is topped up), so capability
  // is decided over all of them, not over the `jury` role's default list.
  const count = panel === "jury" ? reachableJurors(keys).length : participants.length;
  if (count < min) {
    return { ok: false, reason: `needs ${min} participant${min === 1 ? "" : "s"}`, participants, judge };
  }
  if (!judge) return { ok: false, reason: "no judge available", participants, judge };
  return { ok: true, participants, judge };
}
