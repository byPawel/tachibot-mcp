/** Grok's own model swaps are disclosed whatever the answer text looks like. */
import { jest } from "@jest/globals";

process.env.XAI_API_KEY ||= "xai-fake-key-for-tests";
process.env.GROK_API_KEY ||= process.env.XAI_API_KEY;
process.env.TACHI_CONFIG_FILE = "/nonexistent/tachibot-config.json";
const saved = { ...process.env };
const { callGrok, GrokModel } = await import("../../src/tools/grok-tools.js");

afterEach(() => { process.env = { ...saved }; });

function mock(answers: Record<string, () => any>) {
  const sent: string[] = [];
  global.fetch = jest.fn(async (_url: any, init?: any) => {
    const model = JSON.parse(init?.body ?? "{}").model;
    sent.push(model);
    return answers[model]();
  }) as any;
  return sent;
}
const ok = (content: string, usage: any = {}) => ({ ok: true, status: 200, statusText: "OK", json: async () => ({ choices: [{ message: { content } }], usage }), text: async () => "" });
const regionBlocked = () => ({ ok: false, status: 403, statusText: "Forbidden", json: async () => ({}), text: async () => "model is not available in your region" });
const msgs = [{ role: "user", content: "q" }];

test("region fallback: an answer that merely looks like a failure marker still gets the banner", async () => {
  const tricky = "[Grok error: rate limit exceeded](https://docs.x.ai/) explains the limits.";
  const sent = mock({ [GrokModel.GROK_4_7]: regionBlocked, [GrokModel.GROK_4_3]: () => ok(tricky) });
  const out = await callGrok(msgs, GrokModel.GROK_4_7);
  expect(sent).toEqual([GrokModel.GROK_4_7, GrokModel.GROK_4_3]);
  expect(out.startsWith(`[degraded: ${GrokModel.GROK_4_7} unavailable`)).toBe(true);
  expect(out).toContain(tricky);
});

test("empty-output retry on another model is bannered; with fallback off there is no swap", async () => {
  const empty = () => ok("", { completion_tokens_details: { reasoning_tokens: 900 } });
  let sent = mock({ [GrokModel.GROK_4_7]: empty, [GrokModel.GROK_4_3]: () => ok("[1,2,3]") });
  const out = await callGrok(msgs, GrokModel.GROK_4_7);
  expect(out).toMatch(/^\[degraded: grok-4\.7 unavailable — no visible output; answered by grok-4\.3\]\n\n\[1,2,3\]/);
  process.env.TACHI_MODEL_FALLBACK = "off";
  sent = mock({ [GrokModel.GROK_4_7]: empty, [GrokModel.GROK_4_3]: () => ok("x") });
  expect(await callGrok(msgs, GrokModel.GROK_4_7)).toContain("performed deep reasoning");
  expect(sent).toEqual([GrokModel.GROK_4_7]);
});

test("a real failure of the fallback is returned as a failure, without a banner", async () => {
  mock({ [GrokModel.GROK_4_7]: regionBlocked, [GrokModel.GROK_4_3]: () => ({ ok: false, status: 500, statusText: "Server Error", json: async () => ({}), text: async () => "boom" }) });
  const out = await callGrok(msgs, GrokModel.GROK_4_7);
  expect(out.startsWith("[Grok error:")).toBe(true);
});
