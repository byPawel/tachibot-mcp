/**
 * A runtime model/transport swap is an execution event { sentModel, reason, attempt } in the
 * trace: the OpenRouter pin hop, the judge's swap to the second judge, and the gateway falling
 * through to the direct API.
 */
import { jest } from "@jest/globals";

process.env.OPENROUTER_API_KEY ||= "swap-fake-key";
process.env.TACHIBOT_TRACE_UI = "1";

const GEMINI_MODULE = new URL("../../src/tools/gemini-tools.ts", import.meta.url).pathname;
const OPENAI_MODULE = new URL("../../src/tools/openai-tools.ts", import.meta.url).pathname;
const realGemini = await import("../../src/tools/gemini-tools.js");
const mockGemini = jest.fn<(...a: any[]) => Promise<string>>();
const mockOpenAI = jest.fn<(...a: any[]) => Promise<string>>();
jest.unstable_mockModule(GEMINI_MODULE, () => ({ ...realGemini, callGemini: mockGemini }));
jest.unstable_mockModule(OPENAI_MODULE, () => ({ callOpenAI: mockOpenAI }));

const { subscribeTrace, resetTrace, traceSpan, traceSwap } = await import("../../src/utils/trace-bus.js");
const { runJudge } = await import("../../src/utils/judge-runner.js");
const { callOpenRouter, OpenRouterModel } = await import("../../src/tools/openrouter-tools.js");
const { tryOpenRouterGateway } = await import("../../src/utils/openrouter-gateway.js");

let swaps: any[];
const ENV = ["TACHI_JUDGE", "TACHI_MODEL_GLM", "TACHI_MODEL_FALLBACK", "GOOGLE_API_KEY", "OPENAI_API_KEY", "TACHI_CONFIG_FILE",
  "USE_OPENROUTER_GATEWAY", "TACHI_PROVIDER_LOCK"];
let saved: Record<string, string | undefined> = {};
beforeEach(() => {
  saved = {};
  for (const k of ENV) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.TACHI_CONFIG_FILE = "/nonexistent/swap-events.json";
  process.env.GOOGLE_API_KEY = "g";
  process.env.OPENAI_API_KEY = "o";
  resetTrace();
  swaps = [];
  subscribeTrace((e) => { if (e.type === "swap") swaps.push(e); });
  mockGemini.mockReset();
  mockOpenAI.mockReset();
});
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

test("traceSwap records sentModel, reason and attempt on the current span", async () => {
  await traceSpan("tool", "t", "in", async () => { traceSwap("m-b", "m-a failed (503)", 2); return "ok"; });
  expect(swaps).toHaveLength(1);
  expect(swaps[0]).toMatchObject({ sentModel: "m-b", reason: "m-a failed (503)", attempt: 2 });
  expect(swaps[0].parentId).toBeDefined();
});

test("the judge's swap to the second judge is an event", async () => {
  mockGemini.mockResolvedValue("[Gemini error: 503]");
  mockOpenAI.mockResolvedValue("verdict");
  await runJudge("p", "s");
  expect(swaps).toHaveLength(1);
  expect(swaps[0]).toMatchObject({ attempt: 2 });
  expect(swaps[0].reason).toContain("gemini judge unavailable");
});

test("no event when the effective judge answers", async () => {
  mockGemini.mockResolvedValue("verdict");
  await runJudge("p", "s");
  expect(swaps).toHaveLength(0);
});

test("the OpenRouter pin hop is an event naming the id sent and why", async () => {
  process.env.TACHI_MODEL_GLM = "z-ai/glm-9";
  let i = 0;
  global.fetch = (async () => {
    const ok = i++ > 0;
    return {
      ok, status: ok ? 200 : 404, statusText: String(ok ? 200 : 404),
      json: async () => ({ choices: [{ message: { content: "answer" }, finish_reason: "stop" }] }),
      text: async () => "No endpoints found",
    };
  }) as any;
  await callOpenRouter([{ role: "user", content: "q" }], OpenRouterModel.GLM_5_3);
  expect(swaps.map((s) => s.sentModel)).toEqual(["z-ai/glm-5.3"]);
  expect(swaps[0].reason).toContain("z-ai/glm-9");
  expect(swaps[0].attempt).toBe(2);
});

test("the gateway falling through to the direct API is an event, and the return contract is unchanged", async () => {
  process.env.USE_OPENROUTER_GATEWAY = "true";
  global.fetch = (async () => ({ ok: false, status: 502, text: async () => "bad gateway" })) as any;
  const out = await traceSpan("model", "m", "in", () => tryOpenRouterGateway("moonshotai/kimi-k3", [{ role: "user", content: "q" }]));
  expect(out).toBeNull();
  expect(swaps).toHaveLength(1);
  expect(swaps[0].reason).toMatch(/gateway 502.*direct API/);
});
