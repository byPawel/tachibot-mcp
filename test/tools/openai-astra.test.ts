/**
 * GPT-6 Astra routing tests.
 *
 * BUG (verified live Sep 14, 2026): callOpenAI chose the endpoint with
 * startsWith('gpt-5.'), so gpt-6-astra fell through to Chat Completions with
 * temperature:0.7 and no reasoning effort. OpenAI rejects that with 400
 * "'temperature' does not support 0.7 with this model". Astra also rejects
 * reasoning.effort "none"/"minimal" — it accepts only low|medium|high|xhigh|max.
 *
 * MECHANISM assertions on the captured request (URL + body), never on model
 * output. Same seam as test/tools/openai-empty-response.test.ts.
 */

import { jest } from "@jest/globals";

// Key is captured into a module-level const at import time — set BEFORE import.
if (!process.env.OPENAI_API_KEY) {
  process.env.OPENAI_API_KEY = "astra-fake-key";
}

const GATEWAY_MODULE = new URL(
  "../../src/utils/openrouter-gateway.ts",
  import.meta.url,
).pathname;

jest.unstable_mockModule(GATEWAY_MODULE, () => ({
  isGatewayEnabled: () => false,
  tryOpenRouterGateway: async () => null,
}));

const { callOpenAI } = await import("../../src/tools/openai-tools.js");
const { OPENAI_MODELS } = await import("../../src/config/model-constants.js");

const messages = [{ role: "user", content: "test question" }];

const completedBody = (model: string) => ({
  id: "resp_ok",
  object: "response",
  created_at: 1757800000,
  status: "completed",
  model,
  output: [
    {
      id: "msg_1",
      type: "message",
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text: "a real answer", annotations: [] }],
    },
  ],
  usage: { input_tokens: 12, output_tokens: 40, total_tokens: 52 },
});

let calls: Array<{ url: string; body: any }>;

function mockFetch(respond: (body: any) => { status: number; json: unknown }) {
  calls = [];
  global.fetch = jest.fn(async (url: string | URL | Request, init?: any) => {
    const body = JSON.parse(init?.body ?? "{}");
    calls.push({ url: url.toString(), body });
    const { status, json } = respond(body);
    return {
      ok: status < 400,
      status,
      statusText: status < 400 ? "OK" : "Forbidden",
      json: async () => json,
      text: async () => JSON.stringify(json),
    };
  }) as unknown as typeof fetch;
}

const succeed = (body: any) => ({ status: 200, json: completedBody(body.model) });

describe("GPT-6 Astra", () => {
  test("GPT-6.3 Astra is the default, with the previous ids kept as explicit tiers", () => {
    expect(OPENAI_MODELS.ASTRA).toBe("gpt-6.3-astra");
    expect(OPENAI_MODELS.ASTRA_6_2).toBe("gpt-6.2-astra");
    expect(OPENAI_MODELS.DEFAULT).toBe("gpt-6.3-astra");
    expect(OPENAI_MODELS.ASTRA_6_0).toBe("gpt-6-astra");
    expect(OPENAI_MODELS.SOL).toBe("gpt-6.2-sol");
    expect(OPENAI_MODELS.SOL_6_1).toBe("gpt-6.1-sol");
    expect(OPENAI_MODELS.SOL_6_0).toBe("gpt-6-sol");
    expect(OPENAI_MODELS.TERRA).toBe("gpt-6.1-terra");
    expect(OPENAI_MODELS.TERRA_5_6).toBe("gpt-5.6-terra");
  });

  test.each(["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra"])(
    "%s uses the Responses API with GPT-6 rules (no temperature, 'none' runs as 'low')",
    async (model) => {
      mockFetch(succeed);

      await callOpenAI(messages, model, 0.7, 8000, "none", false, true);

      expect(calls[0].url).toBe("https://api.openai.com/v1/responses");
      expect(calls[0].body.model).toBe(model);
      expect(calls[0].body.reasoning).toEqual({ effort: "low" });
      expect(calls[0].body).not.toHaveProperty("temperature");
    },
  );

  test.each([
    ["gpt-6.3-astra", "gpt-6.2-astra"],
    ["gpt-6.2-astra", "gpt-6-astra"],
    ["gpt-6.2-sol", "gpt-6.1-sol"],
    ["gpt-6.1-terra", "gpt-5.6-terra"],
  ])("%s falls back to its predecessor %s, with a degraded banner", async (model, predecessor) => {
    mockFetch((body) =>
      body.model === model
        ? { status: 404, json: { error: { message: `The model ${model} does not exist` } } }
        : succeed(body),
    );

    const result = await callOpenAI(messages, model, 0.7, 8000, "high", false, true);

    expect(calls.map((c) => c.body.model)).toEqual([model, predecessor]);
    expect(result.startsWith(`[degraded: ${model} unavailable`)).toBe(true);
    expect(result).toContain(`answered by ${predecessor}]`);
    expect(result).toContain("a real answer");
  });

  test("uses the Responses API with reasoning effort and no temperature", async () => {
    mockFetch(succeed);

    const result = await callOpenAI(messages, "gpt-6-astra", 0.7, 8000, "high", false, true);

    expect(result).toBe("a real answer");
    expect(calls[0].url).toBe("https://api.openai.com/v1/responses");
    expect(calls[0].body.model).toBe("gpt-6-astra");
    expect(calls[0].body.reasoning).toEqual({ effort: "high" });
    expect(calls[0].body).not.toHaveProperty("temperature");
    expect(calls[0].body.max_output_tokens).toBe(25000);
  });

  test.each(["none", "minimal"])("maps unsupported effort '%s' to 'low'", async (effort) => {
    mockFetch(succeed);

    await callOpenAI(messages, "gpt-6-astra", 0.7, 8000, effort, false, true);

    expect(calls[0].body.reasoning).toEqual({ effort: "low" });
    // Still a reasoning call, so the 25k output floor applies
    expect(calls[0].body.max_output_tokens).toBe(25000);
  });

  test("keeps 'none' for GPT-5.6 tiers that accept it", async () => {
    mockFetch(succeed);

    await callOpenAI(messages, "gpt-5.6-sol", 0.7, 8000, "none", false, true);

    expect(calls[0].body.reasoning).toEqual({ effort: "none" });
  });

  test("falls back to gpt-6.1-sol when Astra is unavailable to the org", async () => {
    mockFetch((body) =>
      body.model === "gpt-6-astra"
        ? { status: 403, json: { error: { message: "insufficient permissions for this model" } } }
        : succeed(body),
    );

    const result = await callOpenAI(messages, "gpt-6-astra", 0.7, 8000, "none", false, true);

    // Never silent: the fallback answer names the model that answered and why
    expect(result).toBe(
      "[degraded: gpt-6-astra unavailable — no access to this model for this key/region; answered by gpt-6.1-sol]\n\na real answer",
    );
    expect(calls.map((c) => c.body.model)).toEqual(["gpt-6-astra", "gpt-6.1-sol"]);
    // Effort is normalised per attempt: gpt-6.1-sol shares Astra's effort floor, so "none" runs as "low"
    expect(calls[1].body.reasoning).toEqual({ effort: "low" });
  });

  test("TACHI_MODEL_FALLBACK=off: no fallback chain, Astra's own error", async () => {
    process.env.TACHI_MODEL_FALLBACK = "off";
    try {
      mockFetch(() => ({ status: 403, json: { error: { message: "insufficient permissions for this model" } } }));

      const result = await callOpenAI(messages, "gpt-6-astra", 0.7, 8000, "high", false, true);

      expect(calls.map((c) => c.body.model)).toEqual(["gpt-6-astra"]);
      expect(result).toMatch(/^\[OpenAI request failed/);
    } finally {
      delete process.env.TACHI_MODEL_FALLBACK;
    }
  });

  test("insufficient_quota (out of credits) stops instead of trying other tiers", async () => {
    mockFetch(() => ({ status: 429, json: { error: { message: "You exceeded your current quota", code: "insufficient_quota" } } }));

    const result = await callOpenAI(messages, "gpt-6-astra", 0.7, 8000, "high", false, true);

    expect(calls).toHaveLength(1);
    expect(result).toContain("out of credits");
  });
});
