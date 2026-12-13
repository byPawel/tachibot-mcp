/** Every tool result can name the models that really answered, with tracing off. */
import { answeringModelsLine, collectAnsweringModels, recordAnsweringModel, traceSpan } from "../../src/utils/trace-bus.js";

const saved = process.env.TACHIBOT_TRACE_UI;
beforeEach(() => { delete process.env.TACHIBOT_TRACE_UI; });
afterAll(() => { if (saved !== undefined) process.env.TACHIBOT_TRACE_UI = saved; });

const model = (name: string, answer: string) => traceSpan("model", name, "q", async () => answer);

test("a plain answer names the span's model; the line is stable", async () => {
  const { result, models } = await collectAnsweringModels(() => model("openai:gpt-6.3-astra", "391"));
  expect(result).toBe("391");
  expect(models).toEqual(["gpt-6.3-astra"]);
  expect(answeringModelsLine(models)).toBe("[models: gpt-6.3-astra]");
});

test("a degraded answer names the model that answered, not the one asked", async () => {
  const banner = "[degraded: z-ai/glm-5.4 unavailable — 503; answered by z-ai/glm-5.3]\n\nok";
  const { models } = await collectAnsweringModels(() => model("openrouter:z-ai/glm-5.4", banner));
  expect(models).toEqual(["z-ai/glm-5.3"]);
});

test("failures and blank answers name nothing; a panel lists every answering model once, in order", async () => {
  const { models } = await collectAnsweringModels(async () => {
    await model("grok:grok-4.7", "[Grok error: boom]");
    await model("gemini:gemini-4-carbon", "   ");
    await Promise.all([model("openrouter:moonshotai/kimi-k3", "a"), model("openai:gpt-6.3-astra", "b")]);
    await model("gemini:gemini-4-carbon", "verdict");
    await model("openai:gpt-6.3-astra", "again");
    recordAnsweringModel("typesafe/jev-1.14");
    recordAnsweringModel("not a model id!");
    return "x";
  });
  expect(models).toEqual(["moonshotai/kimi-k3", "gpt-6.3-astra", "gemini-4-carbon", "typesafe/jev-1.14"]);
});

test("two tool calls at once do not share models; no model call means no line", async () => {
  const [a, b] = await Promise.all([
    collectAnsweringModels(() => model("openai:gpt-6.3-astra", "a")),
    collectAnsweringModels(() => model("grok:grok-4.7", "b")),
  ]);
  expect(a.models).toEqual(["gpt-6.3-astra"]);
  expect(b.models).toEqual(["grok-4.7"]);
  expect(answeringModelsLine((await collectAnsweringModels(async () => "x")).models)).toBe("");
  recordAnsweringModel("gpt-6.3-astra"); // outside a tool call: ignored
});
