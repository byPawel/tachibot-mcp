import { describe, test, expect } from "@jest/globals";

const { PROMPT_BUILDERS } = await import("../../src/prompts/builders.js");

describe("rendered system prompts", () => {
  test("rendered prompts match the committed snapshot", () => {
    expect(
      Object.fromEntries(Object.entries(PROMPT_BUILDERS).map(([k, f]) => [k, f()]))
    ).toMatchSnapshot();
  });
});
