/**
 * diff_review — multi-model, diff-AWARE code review.
 * Differs from openai_code_review (whole-file, single model) and jury (free-
 * text, no code structure): reviewers are scoped to the changed lines, then a
 * judge dedupes and severity-ranks into ONE actionable list (the `judge` role's provider
 * first, the other second, then raw unmerged findings — see utils/judge-runner.ts).
 * Registered by capability (canRunPanel, roles.ts), not by a Gemini key.
 */
import { z } from "zod";
import { defineModelTool } from "./factory/define-model-tool.js";
import { callOpenRouter, OpenRouterModel } from "./openrouter-tools.js";
import { callOpenAI } from "./openai-tools.js";
import { runJudge, judgeAttribution, type JudgeResult } from "../utils/judge-runner.js";
import { detectKeys, providerReachability, type KeySet } from "../config/roles.js";
import { effectiveOpenRouterModel } from "./openrouter-tools.js";
import { formatComposition, type CompositionDrop } from "./panel-composition.js";
import { OPENAI_MODELS } from "../config/model-constants.js";
import { readFilesIntoContext } from "../utils/file-reader.js";
import { FORMAT_INSTRUCTION } from "../utils/format-constants.js";
import { withHeartbeat } from "../utils/streaming-helper.js";
import { runPanel, type Panelist } from "./panel.js";

const PANELIST_MAX_TOKENS = 8000; // same rationale as JUROR_MAX_TOKENS (jury-tool.ts)

export function buildDiffReviewerPrompt(args: {
  diff: string;
  intent?: string;
  files?: string[];
  focus?: string;
}): string {
  const focus = args.focus || "all";
  const fileContext = args.files?.length
    ? `\n\nSURROUNDING CODE (context only — do NOT review unchanged code):\n${readFilesIntoContext(args.files)}`
    : "";
  return `Review this diff. Flag issues ONLY on changed lines and lines directly adjacent to/affected by the change — do not review the rest of the file.

${args.intent ? `STATED INTENT OF THE CHANGE: ${args.intent}\nAlso flag any way the diff does NOT accomplish this intent.\n` : ""}FOCUS: ${focus} (security | perf | correctness | style | all).

FOR EACH ISSUE: severity (blocker | major | minor | nit), file:line from the diff hunks, what breaks and the concrete input/state that triggers it, suggested fix (one line).
Look specifically for: regressions the change introduces, missed edge cases in the new logic, security implications of new data flows, and behavior the intent implies but the diff doesn't implement.
If you find nothing at a severity, say so explicitly.

DIFF:
${args.diff}${fileContext}`;
}

export function buildDiffJudgePrompt(
  perspectives: { label: string; text: string }[],
  args: { diff: string; severityFloor?: string },
): string {
  const floor = args.severityFloor || "nit";
  const body = perspectives
    .map((p, i) => `=== REVIEWER ${i + 1}: ${p.label} ===\n${p.text}`)
    .join("\n\n");
  return `You are the presiding reviewer. Below are independent reviews of the SAME diff.

MERGE THEM INTO ONE LIST:
1. Deduplicate findings that describe the same underlying issue (keep the clearest wording; note "flagged by N/${perspectives.length} reviewers").
2. Discard findings that misread the diff (verify each against the DIFF below).
3. Rank by severity: blocker > major > minor > nit. OMIT everything below severity floor: ${floor}.
4. Every finding keeps its file:line anchor and one-line fix.

END WITH: verdict line — "MERGEABLE", "MERGEABLE WITH FIXES", or "DO NOT MERGE", plus the single most important fix.

DIFF:
${args.diff}

${body}`;
}

function buildPanel(keys: KeySet): { panel: Panelist[]; notRun: CompositionDrop[] } {
  const panel: Panelist[] = [];
  const notRun: CompositionDrop[] = [];
  const router = providerReachability("openrouter", keys);
  if (!router.ok) {
    notRun.push({ name: "Kimi K3", reason: router.reason! }, { name: "DeepSeek V4 Pro", reason: router.reason! });
  } else {
    panel.push({
      key: "kimi",
      label: "Kimi K3 (SWE regressions)",
      model: effectiveOpenRouterModel(OpenRouterModel.KIMI_K3).id,
      call: (q) =>
        callOpenRouter(
          [
            { role: "system", content: `You are Kimi K3, an SWE-specialized reviewer. Hunt regressions and missed edge cases in diffs. ${FORMAT_INSTRUCTION}` },
            { role: "user", content: q },
          ],
          OpenRouterModel.KIMI_K3,
          0.3,
          PANELIST_MAX_TOKENS,
        ),
    });
    panel.push({
      key: "deepseek",
      label: "DeepSeek V4 Pro (correctness & security)",
      model: effectiveOpenRouterModel(OpenRouterModel.DEEPSEEK_V4_PRO).id,
      call: (q) =>
        callOpenRouter(
          [
            { role: "system", content: `You are DeepSeek V4 Pro reviewing a diff. Rigorously verify correctness of the new logic and security of new data flows. ${FORMAT_INSTRUCTION}` },
            { role: "user", content: q },
          ],
          OpenRouterModel.DEEPSEEK_V4_PRO,
          0.2,
          PANELIST_MAX_TOKENS,
        ),
    });
  }
  const gpt = providerReachability("openai", keys);
  if (!gpt.ok) {
    notRun.push({ name: "GPT-6 Astra", reason: gpt.reason! });
  } else {
    panel.push({
      key: "gpt",
      label: "GPT-6 Astra (intent & API-contract)",
      model: OPENAI_MODELS.DEFAULT,
      call: (q) =>
        callOpenAI(
          [
            { role: "system", content: `You review diffs for intent mismatches and API-contract breaks (types, error paths, backward compatibility). ${FORMAT_INSTRUCTION}` },
            { role: "user", content: q },
          ],
          OPENAI_MODELS.DEFAULT, // explicit: undefined falls back to INSTANT (cheapest tier), contradicting the flagship label
          0.3,
          PANELIST_MAX_TOKENS,
          "high",
        ),
    });
  }
  return { panel, notRun };
}

export const diffReviewTool = defineModelTool({
  name: "diff_review",
  description:
    "Multi-model diff-aware code review: 2-3 lab-diverse reviewers scoped to the changed lines, deduplicated and severity-ranked by a judge into a merge verdict. Provide the unified diff in 'diff'.",
  parameters: z.object({
    diff: z.string().describe("Unified diff to review (git diff output) — REQUIRED"),
    intent: z.string().optional().describe("What the change is SUPPOSED to do (enables intent-mismatch detection)"),
    files: z.array(z.string()).optional().describe("File paths for surrounding context. Supports line ranges: 'src/foo.ts:100-200'."),
    focus: z.enum(["security", "perf", "correctness", "style", "all"]).optional().default("all").describe("Review focus"),
    severityFloor: z.enum(["blocker", "major", "minor", "nit"]).optional().default("nit").describe("Omit findings below this severity"),
  }),
  execute: async (args, { reportProgress }: any) => {
    if (!args.diff?.trim()) {
      return "Error: 'diff' is required — paste the unified diff (e.g. `git diff` output).";
    }
    const { panel, notRun } = buildPanel(detectKeys());
    if (panel.length === 0) {
      return `Error: no reviewers available — diff_review needs OPENROUTER_API_KEY and/or OPENAI_API_KEY (and a judge: GOOGLE_API_KEY or OPENAI_API_KEY). Run \`doctor\` for setup status.\n${formatComposition({ participants: [], judge: null, dropped: notRun })}`;
    }
    const reviewerPrompt = buildDiffReviewerPrompt(args);
    const perspectives = await withHeartbeat(
      () => runPanel(panel, reviewerPrompt),
      reportProgress,
      10000,
    );
    if (perspectives.length === 0) {
      return "Error: all reviewers failed (provider outage or quota). Try again or run `doctor`.";
    }
    const judgePrompt = buildDiffJudgePrompt(perspectives, args);
    const judged = (await withHeartbeat(
      () =>
        runJudge(
          judgePrompt,
          `You are the presiding code reviewer synthesizing a panel review of one diff. Be decisive; keep only verified findings. ${FORMAT_INSTRUCTION}`,
          0.3,
        ),
      reportProgress,
      10000,
    )) as JudgeResult;
    const roster = perspectives.map((p) => p.label).join(", ");
    const composition = formatComposition({
      participants: perspectives,
      judge: judged.judge,
      dropped: [
        ...notRun,
        ...panel.filter((pn) => !perspectives.some((r) => r.label === pn.label))
          .map((pn) => ({ name: pn.label, reason: "provider error or quota" })),
      ],
    });
    // Reviewers already ran and billed; hand back their raw findings rather than losing
    // the panel because the synthesis step had no judge available.
    if (judged.text === null) {
      const raw = perspectives.map((p) => `=== ${p.label} ===\n${p.text}`).join("\n\n");
      return `DIFF REVIEW (${perspectives.length} reviewers: ${roster})\n${composition}\n\n⚠️ NO MERGE VERDICT — every judge was unavailable (usually quota). Findings below are UNMERGED and NOT deduplicated or severity-ranked; they may contradict each other or misread the diff.\n\n${raw}`;
    }
    return `DIFF REVIEW (${perspectives.length} reviewers: ${roster})\n${composition}\n\n${judgeAttribution(judged)}${judged.text}`;
  },
});

export function getAllDiffReviewTools() {
  return [diffReviewTool] as const;
}
