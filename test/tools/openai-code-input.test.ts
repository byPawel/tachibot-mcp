/**
 * Code sent to an OpenAI tool must reach the model. callOpenAI used the strict
 * user-input rules, so a file with `regex.exec(` or a <script> tag was refused
 * as "potentially malicious content" while Grok and Gemini accepted it.
 */
import { jest } from "@jest/globals";

// Captured at import time: set before the import.
if (!process.env.OPENAI_API_KEY) process.env.OPENAI_API_KEY = "code-input-fake-key";

jest.unstable_mockModule(new URL("../../src/utils/openrouter-gateway.ts", import.meta.url).pathname, () => ({
  isGatewayEnabled: () => false,
  tryOpenRouterGateway: async () => null,
}));

const { callOpenAI } = await import("../../src/tools/openai-tools.js");
const { validateToolInput } = await import("../../src/utils/input-validator.js");

const body = {
  id: "r", object: "response", created_at: 1, status: "completed", model: "gpt-6.3-astra",
  output: [{ id: "m", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "reviewed", annotations: [] }] }],
  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
};
const realFetch = global.fetch;
afterEach(() => { global.fetch = realFetch; });

describe("code in an OpenAI prompt", () => {
  it.each([
    "const tool = /^mcp__(.+)$/.exec(name)?.[1];",
    '<script src="app.js"></script>',
    "cd build; rm -r tmp",
  ])("reaches the model unchanged: %s", async (code) => {
    const sent: string[] = [];
    global.fetch = (async (_url: unknown, init: { body: string }) => {
      sent.push(init.body);
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    expect(await callOpenAI([{ role: "user", content: code }], "gpt-6.3-astra")).toContain("reviewed");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(JSON.stringify(code).slice(1, -1));
  });

  it("still refuses a null byte", async () => {
    await expect(callOpenAI([{ role: "user", content: "a\x00b" }], "gpt-6.3-astra")).rejects.toThrow(/malicious/);
  });
});

it("gives the same verdict every time for the same input", () => {
  const verdicts = [1, 2, 3].map(() => validateToolInput("x = eval(y)").valid);
  expect(verdicts).toEqual([false, false, false]);
});
