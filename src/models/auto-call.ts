/**
 * Opt-in auto at a direct call site (Gemini, Grok, Jev): try the probed successor first and
 * the pinned model next. callOpenRouter and callOpenAI have their own loops and do not use this.
 */

import { ROLES, resolveRole, roleForPinnedModel, type RoleProvider } from "../config/roles.js";
import { loadUserConfig, type UserConfig } from "../config/user-config.js";
import { describeFailure, degradedBanner, isBillingFailure, modelFallbackEnabled, withoutModelSwaps } from "../utils/fallback-policy.js";
import { isGatewayEnabled } from "../utils/openrouter-gateway.js";
import { isProviderFailure } from "../utils/provider-failure.js";
import { announceAutoOnce, decideAuto, recordAutoFailure, recordAutoSuccess } from "./auto-state.js";

/**
 * The probed successor of `model` when `model` is the pinned id of a `provider` role with auto
 * on, else null. Never throws. Off in gateway mode, where the id is rewritten for OpenRouter.
 */
export function autoCandidateForPin(model: string, provider: RoleProvider, env: NodeJS.ProcessEnv = process.env): string | null {
  try {
    if (provider !== "openrouter" && isGatewayEnabled()) return null;
    const role = roleForPinnedModel(model);
    if (!role || role.provider !== provider) return null;
    const config = loadUserConfig().config;
    if (explicitlyChosen(model, env, config)) return null;
    const d = decideAuto(role, env, config);
    if (d.state !== "active" || d.candidate === model) return null;
    announceAutoOnce(role.id, d.candidate, model);
    return d.candidate;
  } catch {
    return null;
  }
}

/**
 * True when some role has `model` as a value the user set (env or config file). A call site sees
 * only the model id, so an id the user chose by hand is never replaced by auto: neither for the
 * role that set it, nor because it happens to be another role's pin.
 */
export function explicitlyChosen(model: string, env: NodeJS.ProcessEnv, config: UserConfig): boolean {
  const noAuto = { ...config, auto: {} };
  return ROLES.some((r) => {
    if (r.kind !== "model") return false;
    const res = resolveRole(r.id, env, noAuto);
    return res.source !== "default" && res.value === model;
  });
}

/** Answers that are not provider failures by shape but carry no content. */
const EMPTY_ANSWER = /^\s*\[(Gemini used thinking tokens|Grok \S+ performed deep reasoning)/;

const BANNER = /^\[degraded: [^\]]*answered by ([^\]\s]+)\]\n\n/;
const firstLine = (s: string): string => s.trim().split("\n")[0].slice(0, 300);

/**
 * Run `call` with the auto successor of `model` when there is one, falling back to `model`.
 * A successor that fails, or that only produced an answer through its own fallback, counts as
 * a failure (two in a row hold it); the pinned model's answer then carries the degraded banner.
 * `banner: false` is for callers whose output must stay machine-readable (Jev's JSON).
 */
export async function withAutoCandidate(
  model: string,
  provider: RoleProvider,
  call: (model: string) => Promise<string>,
  opts: { banner?: boolean } = {},
): Promise<string> {
  const candidate = autoCandidateForPin(model, provider);
  if (!candidate) return call(model);
  // The candidate answers itself or fails: no provider-internal model swap under it.
  const first = await withoutModelSwaps(() => call(candidate));
  const failed = isProviderFailure(first) || EMPTY_ANSWER.test(first);
  if (!failed && !BANNER.test(first)) {
    recordAutoSuccess(candidate);
    return first;
  }
  // Billing failures bill the same account on any model; with fallback off there is no swap.
  if (isBillingFailure(first) || !modelFallbackEnabled()) return first;
  const reason = failed ? describeFailure(first) : "answered only through its own fallback";
  if (recordAutoFailure(candidate, reason)) {
    console.error(`[tachibot] auto: ${candidate} is held after repeated failures; ${model} runs until a fresh probe succeeds`);
  }
  console.error(`[tachibot] auto: ${candidate} failed (${reason}), falling back to pinned ${model}`);
  const pinned = await call(model);
  if (isProviderFailure(pinned)) {
    return `[${provider} error: ${candidate} failed (${firstLine(first)}); pinned ${model} failed too (${firstLine(pinned)})]`;
  }
  if (opts.banner === false) return pinned;
  // The pin may itself have degraded: keep the model that actually answered.
  const inner = BANNER.exec(pinned);
  return degradedBanner(candidate, inner ? inner[1] : model, reason) + (inner ? pinned.slice(inner[0].length) : pinned);
}
