/**
 * Which tool is the maintainer's strongest pick for which job. DATA ONLY: import-light (no tool
 * modules, no network). Model ids never appear here; `tachibot info` resolves them from the role
 * pins at render time, so a re-pin changes the screen without touching this file.
 *
 * Every entry cites the CLAUDE.md statement (or code comment) it rests on. A job with no sourced
 * claim is left out. `basis: "measured"` only where the source says measured / verified live.
 * Entries whose source carries no date use the base release date (2.37.0, 2026-12-04).
 */

export interface Pick {
  tool: string;
  /** The role that governs this tool's model, when there is one. */
  roleId?: string;
  /** Key owner when no role governs the tool. */
  provider?: "openrouter" | "local";
  why: string;
}

export interface Strength {
  task: string;
  title: string;
  best: Pick;
  alternatives: Pick[];
  basis: "measured" | "maintainer";
  asOf: string;
  note?: string;
}

const BASE_RELEASE = "2026-12-04";
const UNDATED = "No date in the source; dated to the base release.";

export const STRENGTHS: readonly Strength[] = [
  // CLAUDE.md: "Algorithmic code review: `deepseek_algo` (DeepSeek V4 Pro) is the strongest pick for
  // correctness/Big-O/edge-case/CP-style review; `qwen_algo` (Qwen3.8 Max) and `qwq_reason` are the runners-up."
  // CLAUDE.md (Qwen row): "`qwen_algo`/`qwen_reason`/the `qwen_reason` juror all pin `medium` (18–48s, $0.006–0.018 ...)"
  // vs "the default behaves like `high` (measured 302s/$0.09 for one `qwen_algo` call)".
  {
    task: "algorithms",
    title: "Algorithm and correctness review",
    best: { tool: "deepseek_algo", roleId: "model.deepseek", why: "Strongest pick for correctness, Big-O, edge cases and competitive-programming style review." },
    alternatives: [
      { tool: "qwen_algo", roleId: "model.qwen_max", why: "Runner-up. Reasoning effort is pinned to medium: measured 18-48s per call, against 302s at the provider default." },
      { tool: "qwq_reason", provider: "openrouter", why: "Runner-up; a smaller dense reasoning model." },
    ],
    basis: "maintainer",
    asOf: BASE_RELEASE,
    note: UNDATED,
  },
  // CLAUDE.md (DeepSeek row): "open-weight frontier reasoning/math/CP (top AIME/CodeElo) ... Powers `deepseek_reason` + `deepseek_algo`"
  {
    task: "math-reasoning",
    title: "Math and hard reasoning",
    best: { tool: "deepseek_reason", roleId: "model.deepseek", why: "Open-weight frontier reasoning model, noted for math and competitive-programming results." },
    alternatives: [],
    basis: "maintainer",
    asOf: BASE_RELEASE,
    note: UNDATED,
  },
  // CLAUDE.md (Grok row): "`grok_search` runs `grok-4.7` since 2026-10-14 (3/3 queries: 19/79/2 unique citations vs
  // 4.6's 2/4/2 ...)"; "`grok_search_lite` runs `grok-4.3` ($1.25/$2.50, 1M ctx)".
  {
    task: "cited-search",
    title: "Web search with many citations",
    best: { tool: "grok_search", roleId: "model.grok", why: "Measured on 3 queries: 19, 79 and 2 unique citations, against 2, 4 and 2 for the previous Grok model." },
    alternatives: [
      { tool: "grok_search_lite", roleId: "model.grok", why: "Cheaper tier of the same search; runs the older, cheaper Grok model with a 1M context." },
    ],
    basis: "measured",
    asOf: "2026-10-14",
    note: "Comparison covers two Grok models only, not other providers' search tools.",
  },
  // CLAUDE.md (OpenAI row): "`openai_search` moved terra -> 6.1-sol on 2026-10-14 (terra missed a fresh-news query 6.1-sol answered)."
  {
    task: "fresh-search",
    title: "Fresh-news search",
    best: { tool: "openai_search", roleId: "model.jury_openai", why: "Moved to the Sol tier after the previous tier missed a fresh-news query that Sol answered." },
    alternatives: [],
    basis: "measured",
    asOf: "2026-10-14",
    note: "One query; no cross-provider comparison.",
  },
  // CLAUDE.md (Skills table): "/lens | Long-context analysis via active retrieval (1M) | kimi_long_context, gemini_analyze_text, nextThought"
  {
    task: "long-context",
    title: "Long documents and codebases",
    best: { tool: "kimi_long_context", roleId: "model.kimi", why: "The /lens skill's lead tool for analysis over a 1M-token window via active retrieval." },
    alternatives: [
      { tool: "gemini_analyze_text", roleId: "model.gemini_pro", why: "Second long-context tool the /lens skill uses (1M window)." },
    ],
    basis: "maintainer",
    asOf: BASE_RELEASE,
    note: UNDATED,
  },
  // CLAUDE.md (Kimi row): "2.8T open-weight MoE (largest open model shipped), 1M ctx, native multimodal, long-horizon
  // agentic coding — beats Opus 4.8/GPT-5.5 on coding+agent benchmarks." Date: "Jul 16 2026".
  {
    task: "agentic-coding",
    title: "Long-horizon agentic coding",
    best: { tool: "kimi_code", roleId: "model.kimi", why: "Built for long-horizon agentic coding; the maintainer notes it beats the previous frontier models on coding and agent benchmarks." },
    alternatives: [],
    basis: "maintainer",
    asOf: "2026-07-16",
  },
  // CLAUDE.md (Model Configuration, Qwen row): "Coding tools (`qwen_coder`, `qwen_competitive`, `testgen`) stay on
  // `qwen3-coder-next` — specialized and ~16x cheaper."
  {
    task: "cheap-coding",
    title: "Inexpensive coding",
    best: { tool: "qwen_coder", roleId: "model.qwen_coder", why: "Specialised coding model, about 16x cheaper than the Qwen flagship." },
    alternatives: [
      { tool: "qwen_competitive", roleId: "model.qwen_coder", why: "Same coding model, aimed at competitive-programming problems." },
    ],
    basis: "maintainer",
    asOf: BASE_RELEASE,
    note: UNDATED,
  },
  // CLAUDE.md ("Typed decisions"): "`jev_decide` calls TypeSafe Jev ... on OpenRouter's System One endpoint ...
  // Question schema (verified live Sep 25 2026)"; skills: "/council (evidence gate + calibrated pick), /write (per-claim entailment)".
  {
    task: "typed-decisions",
    title: "Typed, scored decisions and entailment checks",
    best: { tool: "jev_decide", roleId: "model.jev", why: "Returns typed answers (noul / choice / score) that a workflow can branch on; used for evidence gates and per-claim entailment." },
    alternatives: [],
    basis: "maintainer",
    asOf: "2026-09-25",
    note: "The date is when the question schema was verified live, not a quality comparison.",
  },
  // CLAUDE.md (Gemini row): "Gemini 4 Carbon ... is the reasoning/judge default since Dec 4 2026 (verified live)".
  {
    task: "judging",
    title: "Judging and synthesis",
    best: { tool: "gemini_judge", roleId: "model.gemini_pro", why: "The reasoning and judge default; verified live on the current Gemini Pro pin." },
    alternatives: [],
    basis: "measured",
    asOf: "2026-12-04",
  },
  // CLAUDE.md: "Default jury panel: `grok,deepseek,kimi,openai` (lab-diverse ...)"; skills: "/jury Quick multi-model verdict in one call";
  // "/review ... diff_review (... panel + Gemini judge)"; "/redteam ... plan_critique (multi-model pre-mortem + Gemini judge)".
  {
    task: "multi-model-verdict",
    title: "Quick multi-model verdict",
    best: { tool: "jury", roleId: "jury", why: "Parallel jurors from different labs plus a judge, in one call." },
    alternatives: [
      { tool: "diff_review", roleId: "judge", why: "The same panel pattern applied to a code diff." },
      { tool: "plan_critique", roleId: "judge", why: "The same panel pattern applied to a plan (pre-mortem)." },
    ],
    basis: "maintainer",
    asOf: BASE_RELEASE,
    note: UNDATED,
  },
  // CLAUDE.md ("Connecting Local Models (zero-cost, offline)"): "The `local_query` tool ... call any OpenAI-compatible local server".
  {
    task: "local-offline",
    title: "Free, offline queries",
    best: { tool: "local_query", provider: "local", why: "Calls a model on your own machine (Ollama, LM Studio, llama.cpp, vLLM): zero cost, works offline." },
    alternatives: [],
    basis: "maintainer",
    asOf: BASE_RELEASE,
    note: UNDATED,
  },
];

export const STRENGTHS_AS_OF: string = STRENGTHS.map((s) => s.asOf).sort().pop() as string;
