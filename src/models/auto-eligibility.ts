/**
 * Opt-in auto: the rules that decide whether a role may follow its listed successor.
 * Pure: no fs, no network. The on-disk probe and hold state lives in auto-state.ts.
 *
 * Import rule: types only from roles.ts (roles.ts imports auto-state.ts, which imports this).
 */

import type { RoleDef } from "../config/roles.js";
import type { RoleCandidate } from "./catalog.js";

export const AUTO_LIMITS = {
  /** A listing older than this decides nothing. */
  maxCacheAgeHours: 168,
  /** Candidate price may be at most this multiple of the pinned price (input and output each). */
  /** Consecutive candidate failures ending in a pin hop before the candidate is held. */
  failureThreshold: 2,
  holdHours: 24,
  /** A successful probe older than this no longer qualifies the candidate. */
  probeMaxAgeHours: 168,
} as const;

/**
 * The parameters a successor must keep when the pin has them: the ones callOpenRouter sends on
 * every call (`max_tokens`, `temperature`) and reasoning control. The listing also shows
 * parameters TachiBot never sends (`logit_bias`, `seed`, `parallel_tool_calls`, ...) and optional
 * sampling knobs OpenRouter drops for a model without them; a successor missing those is still
 * followed (measured 2026-12-13: with every listed parameter required, GLM 5.4, DeepSeek V4 Pro
 * 0813 and MiniMax M4 were all refused over parameters no tool sends).
 */
export const REQUIRED_PARAMS: readonly string[] = ["max_tokens", "temperature", "reasoning"];

/**
 * The price limit the USER chose for auto, as a multiple of the pinned price; Infinity when they
 * chose none. There is no built-in limit: what a newer model may cost is the user's decision
 * (`tachibot config set auto.price_cap 3`, or TACHI_AUTO_PRICE_CAP, which wins). `off` = none.
 * An unreadable env value is ignored.
 */
export function autoPriceCap(env: NodeJS.ProcessEnv = process.env, configured?: number): number {
  const fromConfig = typeof configured === "number" && configured >= 1 ? configured : Infinity;
  const raw = env.TACHI_AUTO_PRICE_CAP?.trim().toLowerCase();
  if (!raw) return fromConfig;
  if (raw === "off" || raw === "none") return Infinity;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? n : fromConfig;
}

/** "$0.07/$1.40 → $1.40/$4.40 (input 20x, output 3.1x)", or "" when a price is not known. */
export function priceChange(c: RoleCandidate): string {
  if (![c.priceIn, c.priceOut, c.pinnedPriceIn, c.pinnedPriceOut].every((n) => typeof n === "number" && Number.isFinite(n))) return "";
  const x = (a: number, b: number) => (b > 0 ? `${Math.round((a / b) * 10) / 10}x` : "n/a");
  return `$${c.pinnedPriceIn}/$${c.pinnedPriceOut} → $${c.priceIn}/$${c.priceOut} per million tokens (input ${x(c.priceIn!, c.pinnedPriceIn!)}, output ${x(c.priceOut!, c.pinnedPriceOut!)})`;
}

/**
 * Error text, or null when auto may be switched on for the role.
 *  - OpenRouter chat model roles with a discovery rule: the successor comes from OpenRouter's
 *    listing and goes out through callOpenRouter, with the pin as its fallback.
 *  - OpenAI, Gemini and Grok roles: the successor comes from the provider's own model list
 *    (models/native-catalog.ts) and the call site tries it first, the pin next. The two
 *    watch-only roles cannot be set by hand, and auto is the one thing that may move them.
 *  - Jev: the successor comes from OpenRouter's listing and is sent to the System One endpoint.
 */
export function autoCapableError(role: RoleDef | undefined, id: string): string | null {
  if (!role) return `unknown role "${id}"`;
  if (role.kind !== "model") return `${id} is not a model role; auto follows model roles only`;
  if (role.provider === "openai" || role.provider === "grok") {
    return role.nativeFamily ? null : `${id} has no discovery rule; auto has nothing to follow`;
  }
  if (role.provider === "gemini" || role.provider === "openrouter") {
    return role.alias || role.family ? null : `${id} has no discovery rule; auto has nothing to follow`;
  }
  return `${id} runs on a provider auto does not cover`;
}

/**
 * Where a role's auto candidate takes effect: "resolve" = resolveRole returns it (the roles
 * sent through callOpenRouter); "call-site" = the role keeps resolving to its pin and the
 * provider's call path tries the candidate first.
 */
export function autoRoute(role: RoleDef): "resolve" | "call-site" {
  return role.provider === "openrouter" && role.id !== "model.jev" ? "resolve" : "call-site";
}

/** A successor's context and output may be this fraction of the pin's and still count as not smaller. */
const SIZE_TOLERANCE = 0.9;

const known = (n: number | undefined): n is number => typeof n === "number" && Number.isFinite(n);

export function checkEligible(
  c: RoleCandidate,
  cacheAgeHours: number,
  priceCap: number = Infinity,
): { ok: true } | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false as const, reason });
  if (cacheAgeHours > AUTO_LIMITS.maxCacheAgeHours) {
    return no(`the model listing is ${Math.round(cacheAgeHours)} h old (limit ${AUTO_LIMITS.maxCacheAgeHours} h); run: tachibot models --refresh`);
  }
  if (!c.newer) return no(`${c.candidate} is not newer than the pinned ${c.pinned} by its listed date`);
  if (!c.pinnedListed) return no(`the pinned ${c.pinned} is not in the listing, so nothing can be compared`);
  const missing = c.missingParams.filter((p) => REQUIRED_PARAMS.includes(p));
  if (missing.length) return no(`${c.candidate} lacks parameters the pinned model has: ${missing.join(", ")}`);
  const ctxKnown = known(c.contextLength) && known(c.pinnedContextLength);
  const outKnown = known(c.maxOutput) && known(c.pinnedMaxOutput);
  if (!ctxKnown && !c.limitsOptional) {
    return no("context length is not known for both models (an older listing cache lacks it; run: tachibot models --refresh)");
  }
  // 1,000,000 against 1,048,576 is the same "1M" window listed two ways: allow a 10% shortfall.
  if (ctxKnown && c.contextLength! < SIZE_TOLERANCE * c.pinnedContextLength!) return no(`${c.candidate} has a smaller context (${c.contextLength} < ${c.pinnedContextLength})`);
  if (!outKnown && !c.limitsOptional) return no("maximum output is not known for both models");
  if (outKnown && c.maxOutput! < SIZE_TOLERANCE * c.pinnedMaxOutput!) return no(`${c.candidate} has a smaller maximum output (${c.maxOutput} < ${c.pinnedMaxOutput})`);
  // Price is checked only when the user set a limit.
  if (Number.isFinite(priceCap)) {
    if (!known(c.priceIn) || !known(c.priceOut) || !known(c.pinnedPriceIn) || !known(c.pinnedPriceOut)) {
      return no("prices are not known for both models, so your price limit cannot be checked");
    }
    // 1e-9: 1.5 * 1.4 is 2.0999999999999996 in floating point; exactly-at-the-limit is allowed.
    const over = (price: number, pinned: number) => price > priceCap * pinned + 1e-9;
    if (over(c.priceIn, c.pinnedPriceIn) || over(c.priceOut, c.pinnedPriceOut)) {
      return no(`${c.candidate} costs $${c.priceIn}/$${c.priceOut} against $${c.pinnedPriceIn}/$${c.pinnedPriceOut} pinned, over your ${priceCap}x price limit (auto.price_cap)`);
    }
  }
  if (c.expiresAt) return no(`${c.candidate} expires on ${c.expiresAt}`);
  return { ok: true };
}
