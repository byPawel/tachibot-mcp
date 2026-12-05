/** Import-order safety: model-constants / openrouter-tools and roles import each other's neighbours. */
import { jest } from "@jest/globals";

process.env.OPENROUTER_API_KEY ||= "cold-import-key";
for (const k of ["TACHI_GEMINI_PRO_MODEL", "TACHI_MODEL_GLM"]) delete process.env[k];
const { PINS } = await import("../../src/config/model-pins.js");

describe("cold import order", () => {
  test("model-constants then roles", async () => {
    jest.resetModules();
    const mc = await import("../../src/config/model-constants.js");
    await import("../../src/config/roles.js");
    expect(mc.getGeminiProModel()).toBe(PINS.geminiPro);
  });
  test("roles then model-constants", async () => {
    jest.resetModules();
    await import("../../src/config/roles.js");
    const mc = await import("../../src/config/model-constants.js");
    expect(mc.getGeminiProModel()).toBe(PINS.geminiPro);
  });
  test("openrouter-tools then roles", async () => {
    jest.resetModules();
    const or = await import("../../src/tools/openrouter-tools.js");
    await import("../../src/config/roles.js");
    expect(or.effectiveOpenRouterModel(PINS.glm).id).toBe(PINS.glm);
  });
  test("roles then openrouter-tools", async () => {
    jest.resetModules();
    await import("../../src/config/roles.js");
    const or = await import("../../src/tools/openrouter-tools.js");
    expect(or.effectiveOpenRouterModel(PINS.glm).id).toBe(PINS.glm);
  });
});
