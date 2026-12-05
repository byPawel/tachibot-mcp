/** diff_review and plan_critique print the composition that ran and never call a locked-out provider. */
import { jest } from "@jest/globals";

const GEMINI_MODULE = new URL("../../src/tools/gemini-tools.ts", import.meta.url).pathname;
const OPENAI_MODULE = new URL("../../src/tools/openai-tools.ts", import.meta.url).pathname;
const GROK_MODULE = new URL("../../src/tools/grok-tools.ts", import.meta.url).pathname;
const OPENROUTER_MODULE = new URL("../../src/tools/openrouter-tools.ts", import.meta.url).pathname;
const realGemini = await import("../../src/tools/gemini-tools.js");
const realGrok = await import("../../src/tools/grok-tools.js");
const realOpenRouter = await import("../../src/tools/openrouter-tools.js");
const mockGemini = jest.fn<(...a: any[]) => Promise<string>>();
const mockOpenAI = jest.fn<(...a: any[]) => Promise<string>>();
const mockGrok = jest.fn<(...a: any[]) => Promise<string>>();
const mockOpenRouter = jest.fn<(...a: any[]) => Promise<string>>();
jest.unstable_mockModule(GEMINI_MODULE, () => ({ ...realGemini, callGemini: mockGemini }));
jest.unstable_mockModule(OPENAI_MODULE, () => ({ callOpenAI: mockOpenAI }));
jest.unstable_mockModule(GROK_MODULE, () => ({ ...realGrok, callGrok: mockGrok }));
jest.unstable_mockModule(OPENROUTER_MODULE, () => ({ ...realOpenRouter, callOpenRouter: mockOpenRouter }));

const { diffReviewTool } = await import("../../src/tools/diff-review-tool.js");
const { planCritiqueTool } = await import("../../src/tools/plan-critique-tool.js");

const ENV = ["TACHI_JUDGE", "TACHI_PROVIDER_LOCK", "TACHI_OPENAI_TRANSPORT", "AZURE_OPENAI_ENDPOINT", "AZURE_OPENAI_API_KEY",
  "GOOGLE_API_KEY", "GEMINI_API_KEY", "OPENAI_API_KEY", "XAI_API_KEY", "GROK_API_KEY", "OPENROUTER_API_KEY", "TACHI_CONFIG_FILE"];
let saved: Record<string, string | undefined> = {};
const ctx = { log: () => {}, reportProgress: async () => {} } as any;
beforeEach(() => {
  saved = {};
  for (const k of ENV) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.TACHI_CONFIG_FILE = "/nonexistent/panel-composition.json";
  Object.assign(process.env, { GOOGLE_API_KEY: "g", OPENAI_API_KEY: "o", XAI_API_KEY: "x", OPENROUTER_API_KEY: "r" });
  for (const m of [mockGemini, mockOpenAI, mockGrok, mockOpenRouter]) m.mockReset().mockResolvedValue("a finding");
  mockGemini.mockResolvedValue("merged verdict");
});
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

const diffArgs = { diff: "--- a\n+++ b\n+x", focus: "all", severityFloor: "nit" } as any;
const planArgs = { plan: "1. do it" } as any;

test("diff_review prints participants by model id and the judge", async () => {
  const out = String(await diffReviewTool.execute(diffArgs, ctx));
  expect(out).toContain("PANEL COMPOSITION");
  expect(out).toContain("[moonshotai/kimi-k3]");
  expect(out).toContain("[deepseek/deepseek-v4-pro]");
  expect(out).toMatch(/JUDGE: .*gemini/i);
  expect(out).not.toContain("NOT RUN");
});

test("plan_critique with no Grok key names Grok as not run and never calls it", async () => {
  delete process.env.XAI_API_KEY;
  const out = String(await planCritiqueTool.execute(planArgs, ctx));
  expect(mockGrok).not.toHaveBeenCalled();
  expect(out).toMatch(/NOT RUN: Grok - no Grok key/);
});

test("a panelist that fails at run time is named as dropped", async () => {
  mockOpenRouter.mockRejectedValue(new Error("down"));
  const out = String(await diffReviewTool.execute(diffArgs, ctx));
  expect(out).toMatch(/NOT RUN: Kimi K3 \(SWE regressions\) - provider error or quota/);
});

test.each([
  ["diff_review", () => diffReviewTool.execute(diffArgs, ctx)],
  ["plan_critique", () => planCritiqueTool.execute(planArgs, ctx)],
])("%s under the lock: only the Azure-backed panelist and judge run, the rest are named", async (_name, run) => {
  Object.assign(process.env, { TACHI_PROVIDER_LOCK: "azure", AZURE_OPENAI_ENDPOINT: "https://res.openai.azure.com", AZURE_OPENAI_API_KEY: "az" });
  mockOpenAI.mockResolvedValue("a finding");
  const out = String(await run());
  expect(mockOpenRouter).not.toHaveBeenCalled();
  expect(mockGrok).not.toHaveBeenCalled();
  expect(mockGemini).not.toHaveBeenCalled();
  expect(out).toMatch(/NOT RUN: .* - OpenRouter blocked by provider lock/);
  expect(out).toContain("PANEL COMPOSITION: GPT-6 Astra");
});
