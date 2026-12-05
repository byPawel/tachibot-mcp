/**
 * Judge runner — keeps a panel's synthesis alive when Gemini is unavailable.
 *
 * WHY THIS EXISTS. Every panel tool (jury, diff_review, plan_critique, and /council's
 * resolution step) fans out to N models, pays for all N, and then asks Gemini to
 * synthesize. A single Gemini failure at that last step threw away the entire panel —
 * the expensive part had already completed and been billed.
 *
 * WHY NOT JUST FALL BACK TO FLASH. callGemini already retries and degrades Pro -> Flash.
 * That covers a cap specific to the Pro *preview* model. It does NOT cover the common
 * case: quota is billed per KEY, so when the key is exhausted every Gemini tier fails
 * together. Verified Aug 12 2026 — with the key capped, gemini-3.6-flash returned the
 * same RESOURCE_EXHAUSTED as gemini-3.1-pro-preview. Surviving that needs a different
 * provider, which is what this adds.
 *
 * WHY IT ISN'T INSIDE callGemini. A function named callGemini that silently answers as
 * GPT would astonish its other ~10 callers. The cross-provider hop is a judging policy,
 * so it lives with the judges.
 *
 * Escalation order follows the `judge` role (resolveEffective): the effective judge first,
 * the other provider second.
 *   gemini: callGemini (which internally retries, then degrades Pro -> Flash)
 *   openai: gpt sol tier at high reasoning effort — different vendor, different quota
 *   3. give up, and let the CALLER decide how to degrade. For a jury that means
 *      returning the raw juror perspectives unsynthesized, which is far more useful
 *      than an error string: the panel already ran and the user already paid for it.
 */

import { callGemini, parseDegradedBanner } from "../tools/gemini-tools.js";
import { callOpenAI } from "../tools/openai-tools.js";
import { OPENAI_MODELS, OPENAI_REASONING, GEMINI_MODELS } from "../config/model-constants.js";
import { isProviderFailure } from "./provider-failure.js";
import { modelFallbackEnabled } from "./fallback-policy.js";
import { resolveEffective, providerReachable, detectKeys } from "../config/roles.js";
import { traceSwap } from "./trace-bus.js";

export interface JudgeResult {
  /** Synthesized verdict, or null when every judge was unavailable. */
  text: string | null;
  /** Which model actually produced it — for honest attribution in the output. */
  judge: string | null;
  /** True when something other than the effective judge answered (or it degraded to another model). */
  degraded: boolean;
  /** Set when the effective judge differs from the configured one for lack of a key (not a degradation). */
  reason?: string;
}

type JudgeName = "gemini" | "openai";

async function askGemini(prompt: string, systemPrompt: string, temperature: number, maxTokens: number): Promise<JudgeResult | null> {
  const gemini = await callGemini(
    prompt,
    GEMINI_MODELS.GEMINI_3_PRO,
    systemPrompt,
    temperature,
    "llm-orchestration",
    maxTokens,
  );
  if (isProviderFailure(gemini)) return null;
  // callGemini prefixes a banner naming the model that actually answered when it
  // degraded (Argon -> 3.1 Pro, and/or Pro -> Flash).
  const banner = parseDegradedBanner(gemini);
  return {
    text: gemini,
    judge: banner ? banner.answeredBy : GEMINI_MODELS.GEMINI_3_PRO,
    degraded: banner !== null,
  };
}

async function askOpenAI(prompt: string, systemPrompt: string, temperature: number, maxTokens: number): Promise<JudgeResult | null> {
  const openai = await callOpenAI(
    [
      { role: "system", content: systemPrompt },
      { role: "user", content: prompt },
    ],
    OPENAI_MODELS.SOL,
    temperature,
    maxTokens,
    OPENAI_REASONING.HIGH,
  );
  if (isProviderFailure(openai)) return null;
  // callOpenAI prefixes the same banner when a sol fallback answered — credit that model.
  const banner = parseDegradedBanner(openai);
  return { text: openai, judge: banner ? banner.answeredBy : OPENAI_MODELS.SOL, degraded: banner !== null };
}

export async function runJudge(
  prompt: string,
  systemPrompt: string,
  temperature = 0.3,
  maxTokens = 18000,
): Promise<JudgeResult> {
  const keys = detectKeys();
  const role = resolveEffective("judge", keys);
  // No judge reachable: under the lock never attempt a locked-out provider; otherwise keep the
  // legacy order (the calls fail fast and visibly) so a missing key still yields a clear failure.
  if (role.effective === null && keys.locked) {
    console.error(`💀 [Judge] ${role.reason ?? "no judge reachable"}`);
    return { text: null, judge: null, degraded: true };
  }
  const first = (role.effective ?? role.preferred) as JudgeName;
  const second: JudgeName = first === "gemini" ? "openai" : "gemini";
  const ask = (n: JudgeName) => (n === "gemini" ? askGemini : askOpenAI)(prompt, systemPrompt, temperature, maxTokens);
  // The reason is a note, not a degradation: the effective judge answered as designed.
  const note = role.effective !== null && role.effective !== role.preferred && role.reason ? { reason: role.reason } : {};

  const primary = await ask(first);
  if (primary) return { ...primary, ...note };

  // TACHI_MODEL_FALLBACK=off: no cross-provider escalation — callers degrade visibly
  if (!modelFallbackEnabled()) {
    console.error(`💀 [Judge] ${first} unavailable and model fallback is off (TACHI_MODEL_FALLBACK)`);
    return { text: null, judge: null, degraded: true };
  }
  if (!providerReachable(second, keys)) {
    console.error(`💀 [Judge] ${first} unavailable and ${second} is not reachable (${keys.locked ? "provider lock" : "no key"})`);
    return { text: null, judge: null, degraded: true };
  }
  const secondModel = second === "openai" ? OPENAI_MODELS.SOL : GEMINI_MODELS.GEMINI_3_PRO;
  console.error(`🔻 [Judge] ${first} unavailable, escalating to ${secondModel}`);
  traceSwap(secondModel, `${first} judge unavailable; escalated to ${second}`, 2);
  const fallback = await ask(second);
  if (fallback) return { ...fallback, degraded: true };

  console.error(`💀 [Judge] All judges unavailable — caller must degrade`);
  return { text: null, judge: null, degraded: true };
}

/** Banner for a verdict produced by anything other than the preferred judge. */
export function judgeAttribution(result: JudgeResult): string {
  if (!result.judge) return "";
  if (result.degraded) return `[judge degraded: synthesized by ${result.judge}]\n`;
  return result.reason ? `[judge: ${result.judge} — ${result.reason}]\n` : "";
}
