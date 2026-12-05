/** The pins leaf and the literals in model-constants.ts / OpenRouterModel must never drift. */
const { PINS } = await import("../../src/config/model-pins.js");
const { GEMINI_PRO_DEFAULT, OPENAI_MODELS, GROK_MODELS, JEV_MODELS } = await import("../../src/config/model-constants.js");
process.env.OPENROUTER_API_KEY ||= "literal-test-key";
const { OpenRouterModel } = await import("../../src/tools/openrouter-tools.js");

test("pins equal the literals they mirror", () => {
  expect(GEMINI_PRO_DEFAULT).toBe(PINS.geminiPro);
  expect(OPENAI_MODELS.SOL).toBe(PINS.juryOpenai);
  expect(OPENAI_MODELS.ASTRA).toBe(PINS.openaiFlagship);
  expect(JEV_MODELS.JEV_1_13).toBe(PINS.jev);
  expect(OpenRouterModel.KIMI_K3).toBe(PINS.kimi);
  expect(OpenRouterModel.DEEPSEEK_V4_PRO).toBe(PINS.deepseek);
  expect(OpenRouterModel.GLM_5_3).toBe(PINS.glm);
  expect(OpenRouterModel.MINIMAX_M3).toBe(PINS.minimax);
  expect(OpenRouterModel.STEPFUN_5_PREVIEW).toBe(PINS.stepfun);
  expect(OpenRouterModel.QWEN3_8_MAX).toBe(PINS.qwenMax);
  expect(OpenRouterModel.QWEN3_CODER_NEXT).toBe(PINS.qwenCoder);
  expect(Object.values(GROK_MODELS)).toContain(PINS.grok);
});
