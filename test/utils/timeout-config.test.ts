import { reasoningTimeoutMs } from "../../src/config/timeout-config";

describe("reasoningTimeoutMs override", () => {
  const orig = process.env.TACHI_REASONING_TIMEOUT_MS;
  afterEach(() => {
    if (orig === undefined) delete process.env.TACHI_REASONING_TIMEOUT_MS;
    else process.env.TACHI_REASONING_TIMEOUT_MS = orig;
  });

  it("applies a sane override", () => {
    process.env.TACHI_REASONING_TIMEOUT_MS = "45000";
    expect(reasoningTimeoutMs("openai", "xhigh")).toBe(45000);
  });

  // setTimeout treats a delay above 2^31-1 as 1 ms — "effectively no timeout" would abort every call
  it("clamps a huge override to the largest delay setTimeout honours", () => {
    process.env.TACHI_REASONING_TIMEOUT_MS = "9999999999";
    expect(reasoningTimeoutMs("openai", "max")).toBe(2147483647);
    expect(reasoningTimeoutMs("grok")).toBe(2147483647);
  });
});
