import { OpenRouterModel } from "../openrouter-tools";

describe("roster: retired providers stay out", () => {
  it("has no ERNIE or StepFun slug", () => {
    // ERNIE left OpenRouter on 2026-10-08; StepFun was removed on 2026-12-13
    expect((OpenRouterModel as Record<string, string>).ERNIE_4_5_VL).toBeUndefined();
    expect(Object.values(OpenRouterModel).some((id) => id.startsWith("stepfun/"))).toBe(false);
  });
});

import { getOpenRouterModelTimeout } from "../../config/timeout-config";

describe("roster expansion: timeouts", () => {
  it("gives reasoning providers the extended 600s ceiling", () => {
    expect(getOpenRouterModelTimeout("z-ai/glm-5.3")).toBe(600000);
    expect(getOpenRouterModelTimeout("deepseek/deepseek-v4-pro")).toBe(600000);
  });
  it("leaves non-reasoning models at the 180s default", () => {
    expect(getOpenRouterModelTimeout("qwen/qwen3-coder-next")).toBe(180000);
  });
});

import * as openrouterTools from "../openrouter-tools";
describe("roster: removed tools", () => {
  it("ernie_reason and stepfun_reason are gone", () => {
    expect((openrouterTools as Record<string, unknown>).ernieReasonTool).toBeUndefined();
    expect((openrouterTools as Record<string, unknown>).stepfunReasonTool).toBeUndefined();
  });
});

import { JUROR_REGISTRY } from "../jury-tool";

describe("roster expansion: jurors", () => {
  it("adds deepseek + glm jurors with label/role/call", () => {
    expect(JUROR_REGISTRY["ernie"]).toBeUndefined();
    expect(JUROR_REGISTRY["stepfun"]).toBeUndefined();
    for (const k of ["deepseek", "glm"]) {
      expect(JUROR_REGISTRY[k]).toBeDefined();
      expect(typeof JUROR_REGISTRY[k].label).toBe("string");
      expect(JUROR_REGISTRY[k].label.length).toBeGreaterThan(0);
      expect(typeof JUROR_REGISTRY[k].role).toBe("string");
      expect(typeof JUROR_REGISTRY[k].call).toBe("function");
    }
  });
});

import { DEFAULT_JURORS } from "../jury-tool";

describe("roster expansion: default panel", () => {
  it("includes deepseek and stays 3-5 jurors", () => {
    expect(DEFAULT_JURORS).toContain("deepseek");
    expect(DEFAULT_JURORS.length).toBeGreaterThanOrEqual(3);
    expect(DEFAULT_JURORS.length).toBeLessThanOrEqual(5);
  });
});

describe("local juror honesty", () => {
  it("has exactly one local juror — no hermes persona variant", () => {
    expect(JUROR_REGISTRY["local"]).toBeDefined();
    expect(JUROR_REGISTRY["hermes"]).toBeUndefined();
  });
  it("local juror prompt anchors true identity (no false-role claim)", () => {
    // The system prompt must not claim to BE a specific model like Hermes;
    // it should describe the juror as a local open-weights model.
    expect(JUROR_REGISTRY["local"].role).toMatch(/local open-weights/i);
  });
});
