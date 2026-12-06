/**
 * OpenRouter role override: the effective id (env/config role) is what reaches the wire,
 * the pinned id is a single-hop fallback, and one operation keeps one effective id.
 */
import { jest } from "@jest/globals";

if (!process.env.OPENROUTER_API_KEY) process.env.OPENROUTER_API_KEY = "override-fake-key";

const { callOpenRouter, OpenRouterModel, effectiveOpenRouterModel } = await import("../../src/tools/openrouter-tools.js");
const { EMPTY_USER_CONFIG } = await import("../../src/config/user-config.js");

type Step = { status: number; text?: string; content?: string; finish?: string; abort?: boolean };
let bodies: any[];
let fetchMock: jest.Mock;

function mockSteps(steps: Step[], onCall?: (i: number) => void) {
  bodies = [];
  let i = 0;
  fetchMock = jest.fn(async (_url: any, init?: any) => {
    bodies.push(JSON.parse(init?.body ?? "{}"));
    const idx = i++;
    onCall?.(idx);
    const s = steps[Math.min(idx, steps.length - 1)];
    if (s.abort) { const e = new Error("aborted"); e.name = "AbortError"; throw e; }
    const ok = s.status >= 200 && s.status < 300;
    return {
      ok, status: s.status, statusText: String(s.status),
      json: async () => ({ choices: [{ message: { content: s.content ?? "answer" }, finish_reason: s.finish ?? "stop" }] }),
      text: async () => s.text ?? "",
    };
  });
  global.fetch = fetchMock as any;
}

const msgs = [{ role: "user", content: "q" }];
const GLM_ENV = ["TACHI_MODEL_GLM", "TACHI_MODEL_FALLBACK", "TACHI_MODEL_KIMI"];
let saved: Record<string, string | undefined> = {};
beforeEach(() => { saved = {}; for (const k of GLM_ENV) { saved[k] = process.env[k]; delete process.env[k]; } });
afterEach(() => { for (const k of GLM_ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

describe("effectiveOpenRouterModel", () => {
  test("no override -> pinned id", () => {
    expect(effectiveOpenRouterModel("moonshotai/kimi-k3", {}, EMPTY_USER_CONFIG))
      .toEqual({ id: "moonshotai/kimi-k3", roleId: "model.kimi", source: "default" });
  });
  test("env override changes the id for the role", () => {
    expect(effectiveOpenRouterModel("moonshotai/kimi-k3", { TACHI_MODEL_KIMI: "moonshotai/kimi-k3.1-pro" }, EMPTY_USER_CONFIG).id)
      .toBe("moonshotai/kimi-k3.1-pro");
  });
  test("a model with no role is passed through", () => {
    expect(effectiveOpenRouterModel("qwen/qwen3-coder", { TACHI_MODEL_KIMI: "x/y" }, EMPTY_USER_CONFIG))
      .toEqual({ id: "qwen/qwen3-coder", source: "default" });
  });
});

describe("callOpenRouter with a role override", () => {
  test("override is what reaches the wire", async () => {
    process.env.TACHI_MODEL_GLM = "z-ai/glm-5.4";
    mockSteps([{ status: 200, content: "hi" }]);
    await callOpenRouter(msgs, OpenRouterModel.GLM_5_3);
    expect(bodies[0].model).toBe("z-ai/glm-5.4");
  });

  test("override failure hops to the pin with the degraded banner", async () => {
    process.env.TACHI_MODEL_GLM = "z-ai/glm-9";
    mockSteps([{ status: 404, text: "No endpoints found" }, { status: 200, content: "answer" }]);
    const out = await callOpenRouter(msgs, OpenRouterModel.GLM_5_3);
    expect(bodies[1].model).toBe("z-ai/glm-5.3");
    expect(out.startsWith("[degraded: z-ai/glm-9 unavailable")).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("after a pin hop the legacy MODEL_FALLBACKS chain is not entered", async () => {
    process.env.TACHI_MODEL_GLM = "z-ai/glm-9";
    mockSteps([{ status: 404 }, { status: 404 }, { status: 200 }]);
    await callOpenRouter(msgs, OpenRouterModel.GLM_5_3);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("TACHI_MODEL_FALLBACK=off -> no hop to the pin", async () => {
    process.env.TACHI_MODEL_GLM = "z-ai/glm-9"; process.env.TACHI_MODEL_FALLBACK = "off";
    mockSteps([{ status: 404, text: "No endpoints found" }]);
    await callOpenRouter(msgs, OpenRouterModel.GLM_5_3);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("fallback off: a 503 on the override is returned without a pin hop", async () => {
    process.env.TACHI_MODEL_GLM = "z-ai/glm-5.4"; process.env.TACHI_MODEL_FALLBACK = "off";
    mockSteps([{ status: 503 }]);
    await callOpenRouter(msgs, OpenRouterModel.GLM_5_3);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("billing failure on an override does not hop", async () => {
    process.env.TACHI_MODEL_GLM = "z-ai/glm-5.4";
    mockSteps([{ status: 402, text: "insufficient credits" }]);
    await callOpenRouter(msgs, OpenRouterModel.GLM_5_3);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("budget retry keeps the id chosen on the first attempt", async () => {
    process.env.TACHI_MODEL_GLM = "z-ai/glm-5.4";
    mockSteps([{ status: 200, content: "", finish: "length" }, { status: 200, content: "answer" }],
      (i) => { if (i === 0) process.env.TACHI_MODEL_GLM = "z-ai/glm-5.2"; });
    await callOpenRouter(msgs, OpenRouterModel.GLM_5_3);
    expect(bodies[1].model).toBe("z-ai/glm-5.4");
  });

  test("timeout on an override hops to the pin; the banner names the id that timed out", async () => {
    process.env.TACHI_MODEL_GLM = "z-ai/glm-5.4";
    mockSteps([{ status: 0, abort: true }, { status: 200, content: "answer" }]);
    const out = await callOpenRouter(msgs, OpenRouterModel.GLM_5_3);
    expect(out.startsWith("[degraded: z-ai/glm-5.4 unavailable")).toBe(true);
    expect(bodies[1].model).toBe("z-ai/glm-5.3");
  });

  test("timeout on the pin itself returns the timeout message naming the pin", async () => {
    mockSteps([{ status: 0, abort: true }]);
    const out = await callOpenRouter(msgs, OpenRouterModel.GLM_5_3);
    expect(out).toContain("[OpenRouter timeout:");
    expect(out).toContain("z-ai/glm-5.3");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("budget retry, timeout on the override, length answer from the pin: three requests, no fourth", async () => {
    process.env.TACHI_MODEL_GLM = "z-ai/glm-5.4";
    mockSteps([
      { status: 200, content: "", finish: "length" },
      { status: 0, abort: true },
      { status: 200, content: "", finish: "length" },
    ]);
    const out = await callOpenRouter(msgs, OpenRouterModel.GLM_5_3);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(bodies[2].model).toBe("z-ai/glm-5.3");
    expect(out).toContain("[OpenRouter incomplete: z-ai/glm-5.3");
  });

  test("an incomplete answer from an override names the override", async () => {
    process.env.TACHI_MODEL_GLM = "z-ai/glm-5.4";
    mockSteps([{ status: 200, content: "", finish: "length" }]);
    const out = await callOpenRouter(msgs, OpenRouterModel.GLM_5_3);
    expect(out).toContain("[OpenRouter incomplete: z-ai/glm-5.4");
  });
});
