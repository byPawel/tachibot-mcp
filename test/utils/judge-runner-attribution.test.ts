/**
 * Judge attribution when the OpenAI escalation itself degrades.
 *
 * BUG (Codex review, Dec 4 2026): with Gemini down and gpt-6.2-sol unavailable, callOpenAI
 * answered from gpt-6.1-sol (banner says so) but runJudge still credited gpt-6.2-sol.
 */

import { jest } from "@jest/globals";

const GEMINI_MODULE = new URL("../../src/tools/gemini-tools.ts", import.meta.url).pathname;
const OPENAI_MODULE = new URL("../../src/tools/openai-tools.ts", import.meta.url).pathname;

const realGemini = await import("../../src/tools/gemini-tools.js");
const { degradedBanner } = await import("../../src/utils/fallback-policy.js");
const { OPENAI_MODELS } = await import("../../src/config/model-constants.js");

let openaiAnswer = "";

jest.unstable_mockModule(GEMINI_MODULE, () => ({
  ...realGemini,
  callGemini: async () => "[Gemini error: 503 unavailable]",
}));
jest.unstable_mockModule(OPENAI_MODULE, () => ({
  callOpenAI: async () => openaiAnswer,
}));

const { runJudge } = await import("../../src/utils/judge-runner.js");

describe("runJudge attribution", () => {
  // Both providers reachable: Gemini is the effective judge and fails, OpenAI is the escalation.
  const prev = { o: process.env.OPENAI_API_KEY, g: process.env.GOOGLE_API_KEY };
  beforeAll(() => { process.env.OPENAI_API_KEY = "k"; process.env.GOOGLE_API_KEY = "k"; });
  afterAll(() => {
    if (prev.o === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = prev.o;
    if (prev.g === undefined) delete process.env.GOOGLE_API_KEY; else process.env.GOOGLE_API_KEY = prev.g;
  });

  test("credits the sol tier when it answers directly", async () => {
    openaiAnswer = "the verdict";
    const result = await runJudge("p", "s");
    expect(result).toEqual({ text: "the verdict", judge: OPENAI_MODELS.SOL, degraded: true });
  });

  test("credits the fallback model named in callOpenAI's banner", async () => {
    openaiAnswer = degradedBanner(OPENAI_MODELS.SOL, OPENAI_MODELS.SOL_6_1, "model not available") + "the verdict";
    const result = await runJudge("p", "s");
    expect(result.judge).toBe(OPENAI_MODELS.SOL_6_1);
    expect(result.degraded).toBe(true);
  });
});
