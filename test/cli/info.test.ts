import { describe, test, expect, jest } from "@jest/globals";
import { STRENGTHS } from "../../src/config/strengths.js";

const { buildInfoView, renderInfoScreen, runInfoCli } = await import("../../src/cli/info.js");

const ALL_KEYS = {
  GEMINI_API_KEY: "k", OPENAI_API_KEY: "k", GROK_API_KEY: "k", PERPLEXITY_API_KEY: "k", OPENROUTER_API_KEY: "k",
  LOCAL_LLM_BASE_URL: "http://localhost:11434/v1",
};

function capture<T>(fn: () => Promise<T>): Promise<{ result: T; out: string }> {
  const lines: string[] = [];
  const spy = jest.spyOn(console, "log").mockImplementation((...a: unknown[]) => { lines.push(a.join(" ")); });
  return fn().then((result) => ({ result, out: lines.join("\n") })).finally(() => spy.mockRestore());
}

describe("tachibot info", () => {
  test("header states what the screen is and points to models and config", () => {
    const text = renderInfoScreen(buildInfoView({}));
    expect(text).toContain("not a live benchmark".replace("not", "Not"));
    expect(text).toContain("undated");
    expect(text).toContain("tachibot models");
    expect(text).toContain("tachibot config");
  });
  test("a repointed role is flagged and the sentence names both models", () => {
    const base = buildInfoView(ALL_KEYS);
    const pinned = base.entries.flatMap((e) => [e.best, ...e.alternatives]).find((p) => p.tool === "deepseek_algo")!.pinnedModel!;
    expect(base.entries.flatMap((e) => [e.best, ...e.alternatives]).every((p) => !p.repointed)).toBe(true);
    const view = buildInfoView({ ...ALL_KEYS, TACHI_MODEL_DEEPSEEK: "deepseek/custom-x" });
    const p = view.entries.flatMap((e) => [e.best, ...e.alternatives]).find((x) => x.tool === "deepseek_algo")!;
    expect(p.repointed).toBe(true);
    expect(renderInfoScreen(view)).toContain(`written for ${pinned} and the role now runs deepseek/custom-x`);
  });
  test("no keys: caveat and ! marks; with keys: no ! marks", () => {
    const none = renderInfoScreen(buildInfoView({}));
    expect(none).toContain("MCP client's env block are not visible here");
    expect(none).toMatch(/^! (best|also):/m);
    expect(renderInfoScreen(buildInfoView(ALL_KEYS))).not.toMatch(/^! (best|also):/m);
  });
  test("a pick's model is shown only when a role governs that tool", () => {
    const view = buildInfoView(ALL_KEYS);
    const all = view.entries.flatMap((e) => [e.best, ...e.alternatives]);
    expect(all.find((p) => p.tool === "grok_search_lite")!.effectiveModel).toBeUndefined();
    expect(all.find((p) => p.tool === "grok_search")!.effectiveModel).toBeTruthy();
  });
  test("ranked entries say best:, designed-for entries say use:", () => {
    const text = renderInfoScreen(buildInfoView(ALL_KEYS));
    expect(text).toMatch(/best: deepseek_algo/);
    expect(text).toMatch(/use:  deepseek_reason/);
    expect(text).not.toMatch(/best: deepseek_reason/);
  });
  test("panel picks follow canRunPanel and show the reason", () => {
    const text = renderInfoScreen(buildInfoView({ GEMINI_API_KEY: "k" }));
    expect(text).toMatch(/^! use:  jury .*cannot run here: needs 2 participants/m);
    const ok = buildInfoView(ALL_KEYS).entries.find((e) => e.task === "multi-model-verdict")!;
    expect([ok.best, ...ok.alternatives].every((p) => p.keyPresent)).toBe(true);
  });
  test("fresh-search shows the live default search provider", () => {
    expect(renderInfoScreen(buildInfoView({ ...ALL_KEYS, TACHI_SEARCH: "grok" }))).toContain("default search provider is grok");
  });
  test("fresh-search with the role unset says per-tool default, not perplexity", () => {
    const text = renderInfoScreen(buildInfoView(ALL_KEYS, { version: 1, roles: {}, prompts: {}, auto: {} }));
    expect(text).toContain("default search provider is per-tool default");
    expect(text).toContain("tachi: grok → perplexity → gemini");
    expect(text).not.toContain("default search provider is perplexity");
  });
  test("unknown task exits 1 and lists task ids", async () => {
    const err: string[] = [];
    const spy = jest.spyOn(console, "error").mockImplementation((...a: unknown[]) => { err.push(a.join(" ")); });
    const { result, out } = await capture(() => runInfoCli(["nonexistent"], { noEnvLoad: true }));
    spy.mockRestore();
    expect(result).toBe(1);
    for (const s of STRENGTHS) expect(out + err.join("\n")).toContain(s.task);
  });
  test("single task and --json", async () => {
    const one = await capture(() => runInfoCli([STRENGTHS[0].task], { noEnvLoad: true }));
    expect(one.result).toBe(0);
    expect(one.out).toContain(STRENGTHS[0].title);
    expect(one.out).not.toContain(STRENGTHS[1].title);
    const j = await capture(() => runInfoCli(["--json"], { noEnvLoad: true }));
    const parsed = JSON.parse(j.out);
    expect(parsed.entries.length).toBe(STRENGTHS.length);
  });
});
