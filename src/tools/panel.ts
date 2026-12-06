/**
 * Tiny fan-out helper for multi-model panel tools (diff_review, plan_critique).
 * Same resilience contract as the jury: a panelist whose call throws (missing
 * key, provider outage) is DROPPED — its error text must never leak into
 * synthesis. Output is stripped so the judge sees plain prose.
 */
import { stripFormatting } from "../utils/format-stripper.js";
import { answeredModel } from "./panel-composition.js";

export interface Panelist {
  key: string;
  label: string;
  /** Model id this panelist sends; shown in the composition line. */
  model?: string;
  call: (q: string) => Promise<string>;
}

export async function runPanel(
  panelists: Panelist[],
  prompt: string,
): Promise<{ label: string; text: string; model: string }[]> {
  const settled = await Promise.all(
    panelists.map(async (p) => {
      try {
        const raw = await p.call(prompt);
        const text = stripFormatting(raw);
        if (text.length === 0) {
          console.error(`[panel] Dropping panelist ${p.label}: empty output`);
          return null;
        }
        return { label: p.label, text, model: answeredModel(raw, p.model ?? p.key) };
      } catch (e) {
        console.error(`[panel] Dropping panelist ${p.label}: ${e instanceof Error ? e.message : String(e)}`);
        return null;
      }
    }),
  );
  return settled.filter((r): r is { label: string; text: string; model: string } => r !== null);
}
