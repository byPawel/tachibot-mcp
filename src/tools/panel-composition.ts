/**
 * Composition line shared by the panel tools (jury, diff_review, plan_critique): which
 * participants and which judge actually ran, by the model id that answered, plus one visible
 * line for every configured participant that was dropped because its provider is unavailable
 * or locked out (such a participant is never called).
 */
import { parseDegradedTo } from "../utils/trace-bus.js";

export interface CompositionParticipant {
  label: string;
  /** Model id that answered (sent id, or the id named in a degraded banner). */
  model: string;
}

export interface CompositionDrop {
  name: string;
  reason: string;
}

/** The model that answered: the banner's "answered by" when a fallback fired, else the sent id. */
export function answeredModel(text: unknown, sent: string): string {
  return parseDegradedTo(text) ?? sent;
}

export function formatComposition(args: {
  participants: CompositionParticipant[];
  judge: string | null;
  dropped: CompositionDrop[];
  notes?: string[];
}): string {
  const lines = [
    `PANEL COMPOSITION: ${args.participants.length > 0 ? args.participants.map((p) => `${p.label} [${p.model}]`).join(", ") : "none"}`,
    `JUDGE: ${args.judge ?? "none (no verdict)"}`,
    ...args.dropped.map((d) => `NOT RUN: ${d.name} - ${d.reason}`),
    ...(args.notes ?? []),
  ];
  return lines.join("\n");
}
