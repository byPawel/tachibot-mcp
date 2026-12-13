---
name: redteam
description: Use when the user shares or finishes a plan and wants it stress-tested before execution — adversarial multi-model pre-mortem with ranked risks, mitigations, and concrete plan edits
user-invocable: true
---

# /redteam — Adversarial Plan Critique

Red-team a plan with the `plan_critique` tool.

## Steps

1. Collect the plan. If the user pasted it, use it verbatim. If they pointed at a file (a plan doc, an issue, a PLAN.md), read it and use its contents. If neither, ask for the plan and stop.
2. Extract the goal and constraints from the user's message or the plan's own header; pass them as `goal` and `constraints` when present.
3. Call `plan_critique` with `plan`, plus `goal`/`constraints`/`files` when available (`files` = code the plan touches, for grounding).
4. Relay the verdict. Lead with SOUND / SOUND WITH EDITS / RETHINK, then the top risks with mitigations and the numbered plan edits. Note which concerns multiple critics converged on — convergence is signal.
5. Offer to apply the plan edits to the plan document.

## Requirements

Needs a judge key (Gemini or OpenAI; the `judge` role picks, the other is the fallback) plus an OPENROUTER, GROK, or OPENAI key for the critics (critics without a key are skipped and listed on a `NOT RUN` line). If the tool returns a "no critics available" error, show the user its message.
