/**
 * Which tool is the maintainer's strongest pick for which job. DATA ONLY: import-light (no tool
 * modules, no network). Model ids never appear here; `tachibot info` resolves them from the role
 * pins at render time, so a re-pin changes the screen without touching this file.
 *
 * Every entry cites the CLAUDE.md statement (or code comment) it rests on. A job with no sourced
 * claim is left out. `basis: "measured"` only where the source says measured / verified live.
 * Say what the source says and nothing more: `kind: "ranked"` only where the source ranks tools itself.
 * An entry whose source carries no date has no `asOf` (shown as "undated").
 */

export interface Pick {
  tool: string;
  /** The role that governs this tool's model. Set only when ROLES[...].usedBy lists the tool. */
  roleId?: string;
  /** Key owner when no role governs the tool (so no model is shown for it). */
  provider?: "openrouter" | "local" | "grok";
  /** Panel tools: availability comes from canRunPanel, not from one key. */
  panel?: "jury" | "diff_review" | "plan_critique";
  why: string;
}

export interface Strength {
  task: string;
  title: string;
  best: Pick;
  alternatives: Pick[];
  /** "ranked": the source itself ranks the pick. "designed-for": the source only says what the tool is for. */
  kind: "ranked" | "designed-for";
  basis: "measured" | "maintainer";
  /** Date the source gives; absent when the source is undated. */
  asOf?: string;
  note?: string;
  /** Role whose live resolution is shown under the entry (e.g. the app's default search provider). */
  contextRole?: string;
}

export const STRENGTHS: readonly Strength[] = [
  // CLAUDE.md: "Algorithmic code review: `deepseek_algo` (DeepSeek V4 Pro) is the strongest pick for
  // correctness/Big-O/edge-case/CP-style review; `qwen_algo` (Qwen3.8 Max) and `qwq_reason` are the runners-up."
  // CLAUDE.md (Qwen row): "the default behaves like `high` (measured 302s/$0.09 for one `qwen_algo` call);
  // `qwen_algo`/`qwen_reason`/the `qwen_reason` juror all pin `medium` (18-48s, $0.006-0.018 ...)"; `qwq_reason` is the dense 27B model there.
  {
    task: "algorithms",
    title: "Algorithm and correctness review",
    kind: "ranked",
    best: { tool: "deepseek_algo", roleId: "model.deepseek", why: "The notes call it the strongest pick for correctness, Big-O, edge-case and competitive-programming style review." },
    alternatives: [
      { tool: "qwen_algo", roleId: "model.qwen_max", why: "Named runner-up. Effort is pinned to medium (the notes give 18-48s per call); at the provider default, one call was measured at 302s." },
      { tool: "qwq_reason", provider: "openrouter", why: "Named runner-up; a smaller dense reasoning model." },
    ],
    basis: "maintainer",
  },
  // CLAUDE.md (DeepSeek row): "open-weight frontier reasoning/math/CP (top AIME/CodeElo) ... Powers `deepseek_reason` + `deepseek_algo`"
  {
    task: "math-reasoning",
    title: "Math and hard reasoning",
    kind: "designed-for",
    best: { tool: "deepseek_reason", roleId: "model.deepseek", why: "Runs the DeepSeek reasoning model, which the notes describe as open-weight frontier reasoning for math and competitive programming." },
    alternatives: [],
    basis: "maintainer",
    note: "The notes do not compare it with other reasoning tools.",
  },
  // CLAUDE.md (Grok row): "`grok_search` runs `grok-4.7` since 2026-10-14 (3/3 queries: 19/79/2 unique citations vs
  // 4.6's 2/4/2 - reversing Sep 29's 1-vs-18, xAI fixed 4.7's search). `grok_search_lite` runs `grok-4.3` ($1.25/$2.50, 1M ctx)".
  {
    task: "cited-search",
    title: "Web search with many citations",
    kind: "ranked",
    best: { tool: "grok_search", roleId: "model.grok", why: "On 3 queries it returned 19, 79 and 2 unique citations, against 2, 4 and 2 for the previous Grok model." },
    alternatives: [
      { tool: "grok_search_lite", provider: "grok", why: "Cheaper variant that runs an older Grok model pinned separately; no role governs it, so no model is shown." },
    ],
    basis: "measured",
    asOf: "2026-10-14",
    note: "3 queries; counts unique citations, not answer quality; compares two Grok models only, not other providers; it reversed the earlier Sep 29 result.",
  },
  // CLAUDE.md (OpenAI row): "`openai_search` moved terra -> 6.1-sol on 2026-10-14 (terra missed a fresh-news query 6.1-sol answered)."
  // Roles: the app's default `search` role is a different provider; shown live below the entry.
  {
    task: "fresh-search",
    title: "Fresh-news search",
    kind: "designed-for",
    best: { tool: "openai_search", roleId: "model.jury_openai", why: "Moved to the newer OpenAI tier after the previous tier missed one fresh-news query that the newer tier answered." },
    alternatives: [],
    basis: "measured",
    asOf: "2026-10-14",
    note: "One query, no comparison with other providers' search tools.",
    contextRole: "search",
  },
  // CLAUDE.md (Skills table): "/lens | Long-context analysis via active retrieval (1M) | kimi_long_context, gemini_analyze_text, nextThought"
  {
    task: "long-context",
    title: "Long documents and codebases",
    kind: "designed-for",
    best: { tool: "kimi_long_context", roleId: "model.kimi", why: "Used by the long-context skill (/lens) for analysis over a 1M window with active retrieval." },
    alternatives: [
      { tool: "gemini_analyze_text", roleId: "model.gemini_pro", why: "Also used by the long-context skill." },
    ],
    basis: "maintainer",
    note: "The skill lists both tools; the source does not rank them.",
  },
  // CLAUDE.md (Kimi row): "Jul 16 2026, 2.8T open-weight MoE ..., 1M ctx, native multimodal, long-horizon
  // agentic coding - beats Opus 4.8/GPT-5.5 on coding+agent benchmarks."
  {
    task: "agentic-coding",
    title: "Long-horizon agentic coding",
    kind: "designed-for",
    best: { tool: "kimi_code", roleId: "model.kimi", why: "Runs the provider's long-horizon agentic coding model." },
    alternatives: [],
    basis: "maintainer",
    asOf: "2026-07-16",
    note: "The date is the model's release. The notes compare it with older frontier models on coding and agent benchmarks; no numbers are in the repo, nothing is reproduced here, and those models are older than today's defaults.",
  },
  // CLAUDE.md (Qwen row): "Coding tools (`qwen_coder`, `qwen_competitive`, `testgen`) stay on `qwen3-coder-next` - specialized and ~16x cheaper."
  {
    task: "cheap-coding",
    title: "Inexpensive coding",
    kind: "designed-for",
    best: { tool: "qwen_coder", roleId: "model.qwen_coder", why: "Stays on the specialised coder model, which the notes call about 16x cheaper." },
    alternatives: [
      { tool: "qwen_competitive", roleId: "model.qwen_coder", why: "Also stays on the same coder model, per the notes." },
    ],
    basis: "maintainer",
    note: "The notes do not name what the 16x is measured against (the row is about the Qwen flagship) and do not compare other cheap options.",
  },
  // CLAUDE.md ("Typed decisions"): "`jev_decide` calls TypeSafe Jev ... on OpenRouter's System One endpoint ...
  // Question schema (verified live Sep 25 2026)"; skills: "/council (evidence gate + calibrated pick), /write (per-claim entailment)".
  {
    task: "typed-decisions",
    title: "Typed, scored decisions and entailment checks",
    kind: "designed-for",
    best: { tool: "jev_decide", roleId: "model.jev", why: "Returns typed answers (noul / choice / score) that a workflow can branch on; used for evidence gates and per-claim entailment." },
    alternatives: [],
    basis: "maintainer",
    asOf: "2026-09-25",
    note: "The date is when the question schema was verified live, not a quality comparison.",
  },
  // CLAUDE.md (Gemini row): "Gemini 4 Carbon (GA Nov 10 2026) is the reasoning/judge default since Dec 4 2026 (verified live)".
  {
    task: "judging",
    title: "Judging and synthesis",
    kind: "designed-for",
    best: { tool: "gemini_judge", roleId: "model.gemini_pro", why: "Runs the Gemini Pro model, which is the reasoning and judge default." },
    alternatives: [],
    basis: "maintainer",
    asOf: "2026-12-04",
    note: "The date is when the default was switched and checked live; there is no judge-quality comparison.",
  },
  // CLAUDE.md: "Default jury panel: `grok,deepseek,kimi,openai` (lab-diverse ...)"; skills: "/jury Quick multi-model verdict in one call";
  // "/review ... diff_review (... panel + Gemini judge)"; "/redteam ... plan_critique (multi-model pre-mortem + Gemini judge)".
  {
    task: "multi-model-verdict",
    title: "Quick multi-model verdict",
    kind: "designed-for",
    best: { tool: "jury", panel: "jury", why: "Parallel jurors from different labs plus a judge, in one call." },
    alternatives: [
      { tool: "diff_review", panel: "diff_review", why: "A model panel plus a judge, for a code diff." },
      { tool: "plan_critique", panel: "plan_critique", why: "A model panel plus a judge, for a plan (pre-mortem)." },
    ],
    basis: "maintainer",
  },
  // CLAUDE.md ("Connecting Local Models (zero-cost, offline)"): "The `local_query` tool ... call any OpenAI-compatible local server".
  {
    task: "local-offline",
    title: "Free, offline queries",
    kind: "designed-for",
    best: { tool: "local_query", provider: "local", why: "Calls a model on your own machine (Ollama, LM Studio, llama.cpp, vLLM): zero cost, works offline." },
    alternatives: [],
    basis: "maintainer",
  },
];

/** Newest date any entry's source gives (undated entries do not count). */
export const STRENGTHS_AS_OF: string = STRENGTHS.map((s) => s.asOf).filter((d): d is string => !!d).sort().pop() as string;
