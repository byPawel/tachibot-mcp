import { describe, test, expect } from "@jest/globals";

const { isGatewayEnabled } = await import("../../src/utils/openrouter-gateway.js");

describe("isGatewayEnabled(env)", () => {
  test("reads the env it is given, not process.env", () => {
    expect(isGatewayEnabled({ USE_OPENROUTER_GATEWAY: "true", OPENROUTER_API_KEY: "k" })).toBe(true);
    expect(isGatewayEnabled({ USE_OPENROUTER_GATEWAY: "true" })).toBe(false);
    expect(isGatewayEnabled({ OPENROUTER_API_KEY: "k" })).toBe(false);
    expect(isGatewayEnabled({})).toBe(false);
  });
});
