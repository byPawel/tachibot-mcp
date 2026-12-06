/**
 * runJudge follows the `judge` role: the effective judge first, the other second.
 * callGemini / callOpenAI are mocked; keys and role come from env.
 */
import { jest } from "@jest/globals";

const GEMINI_MODULE = new URL("../../src/tools/gemini-tools.ts", import.meta.url).pathname;
const OPENAI_MODULE = new URL("../../src/tools/openai-tools.ts", import.meta.url).pathname;

const realGemini = await import("../../src/tools/gemini-tools.js");
const mockGemini = jest.fn<(...a: any[]) => Promise<string>>();
const mockOpenAI = jest.fn<(...a: any[]) => Promise<string>>();
jest.unstable_mockModule(GEMINI_MODULE, () => ({ ...realGemini, callGemini: mockGemini }));
jest.unstable_mockModule(OPENAI_MODULE, () => ({ callOpenAI: mockOpenAI }));

const { runJudge, judgeAttribution } = await import("../../src/utils/judge-runner.js");
const { OPENAI_MODELS } = await import("../../src/config/model-constants.js");

const ENV = ["TACHI_JUDGE", "TACHI_MODEL_FALLBACK", "TACHI_PROVIDER_LOCK", "TACHI_OPENAI_TRANSPORT",
  "AZURE_OPENAI_ENDPOINT", "AZURE_OPENAI_API_KEY", "GOOGLE_API_KEY", "GEMINI_API_KEY", "OPENAI_API_KEY", "TACHI_CONFIG_FILE"];
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = {};
  for (const k of ENV) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.TACHI_CONFIG_FILE = "/nonexistent/tachi-judge-role.json";
  process.env.GOOGLE_API_KEY = "g";
  process.env.OPENAI_API_KEY = "o";
  mockGemini.mockReset();
  mockOpenAI.mockReset();
});
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

describe("runJudge role order", () => {
  test("judge=openai asks OpenAI first and is not degraded", async () => {
    process.env.TACHI_JUDGE = "openai";
    mockOpenAI.mockResolvedValueOnce("verdict");
    const r = await runJudge("p", "s");
    expect(mockGemini).not.toHaveBeenCalled();
    expect(r).toMatchObject({ text: "verdict", judge: OPENAI_MODELS.SOL, degraded: false });
  });

  test("judge=openai falls back to Gemini and reports degraded", async () => {
    process.env.TACHI_JUDGE = "openai";
    mockOpenAI.mockResolvedValueOnce("[OpenAI error: 500]");
    mockGemini.mockResolvedValueOnce("verdict");
    expect(await runJudge("p", "s")).toMatchObject({ text: "verdict", degraded: true });
    expect(mockOpenAI).toHaveBeenCalledTimes(1);
  });

  test("default judge order is unchanged (Gemini only when it answers)", async () => {
    mockGemini.mockResolvedValueOnce("verdict");
    const r = await runJudge("p", "s");
    expect(mockOpenAI).not.toHaveBeenCalled();
    expect(r).toMatchObject({ text: "verdict", degraded: false });
  });

  test.each(["openai", "gemini"])("TACHI_MODEL_FALLBACK=off stops after the first judge (%s)", async (judge) => {
    process.env.TACHI_JUDGE = judge;
    process.env.TACHI_MODEL_FALLBACK = "off";
    mockGemini.mockResolvedValue("[Gemini error: 503]");
    mockOpenAI.mockResolvedValue("[OpenAI error: 503]");
    const r = await runJudge("p", "s");
    expect(r.text).toBeNull();
    expect(mockGemini.mock.calls.length + mockOpenAI.mock.calls.length).toBe(1);
  });

  test("judge=gemini without a Gemini key: OpenAI answers, not degraded, carries the reason", async () => {
    delete process.env.GOOGLE_API_KEY;
    mockOpenAI.mockResolvedValueOnce("verdict");
    const r = await runJudge("p", "s");
    expect(mockGemini).not.toHaveBeenCalled();
    expect(r).toMatchObject({ text: "verdict", degraded: false, reason: "no Gemini key" });
    expect(judgeAttribution(r)).toContain("no Gemini key");
  });

  test("a locked-out judge provider is never called", async () => {
    process.env.TACHI_PROVIDER_LOCK = "azure";
    process.env.AZURE_OPENAI_ENDPOINT = "https://res.openai.azure.com";
    process.env.AZURE_OPENAI_API_KEY = "az";
    mockOpenAI.mockResolvedValueOnce("verdict");
    const r = await runJudge("p", "s");
    expect(mockGemini).not.toHaveBeenCalled();
    expect(r).toMatchObject({ text: "verdict", degraded: false });
    expect(r.reason).toMatch(/lock/);
  });

  test("under the lock with the OpenAI judge failing, Gemini is not asked", async () => {
    process.env.TACHI_PROVIDER_LOCK = "azure";
    process.env.AZURE_OPENAI_ENDPOINT = "https://res.openai.azure.com";
    process.env.AZURE_OPENAI_API_KEY = "az";
    mockOpenAI.mockResolvedValue("[OpenAI error: 500]");
    const r = await runJudge("p", "s");
    expect(r.text).toBeNull();
    expect(mockGemini).not.toHaveBeenCalled();
  });
});

describe("unreachable second judge", () => {
  test("no key for the second judge: it is not called and no swap is emitted", async () => {
    delete process.env.OPENAI_API_KEY;
    mockGemini.mockResolvedValue("[Gemini error: 503]");
    const r = await runJudge("p", "s");
    expect(r.text).toBeNull();
    expect(mockOpenAI).not.toHaveBeenCalled();
  });
});
