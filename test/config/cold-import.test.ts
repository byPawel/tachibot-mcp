/** Import-order safety: model-constants / openrouter-tools and roles import each other's neighbours. */
import { jest } from "@jest/globals";

process.env.OPENROUTER_API_KEY ||= "cold-import-key";

describe("cold import order", () => {
  test("model-constants then roles", async () => {
    jest.resetModules();
    await import("../../src/config/model-constants.js");
    await import("../../src/config/roles.js");
  });
  test("roles then model-constants", async () => {
    jest.resetModules();
    await import("../../src/config/roles.js");
    await import("../../src/config/model-constants.js");
  });
  test("openrouter-tools then roles", async () => {
    jest.resetModules();
    await import("../../src/tools/openrouter-tools.js");
    await import("../../src/config/roles.js");
  });
  test("roles then openrouter-tools", async () => {
    jest.resetModules();
    await import("../../src/config/roles.js");
    await import("../../src/tools/openrouter-tools.js");
  });
});
