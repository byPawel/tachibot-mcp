import { ROLES } from "../../src/config/roles.js";
import type { RoleCandidate } from "../../src/models/catalog.js";
import { AUTO_LIMITS, autoCapableError, autoPriceCap, checkEligible } from "../../src/models/auto-eligibility.js";

const base: RoleCandidate = {
  roleId: "model.glm", pinned: "z-ai/glm-5.3", candidate: "z-ai/glm-5.4", via: "alias", newer: true, pinnedListed: true,
  priceIn: 1.4, priceOut: 4.4, pinnedPriceIn: 1.4, pinnedPriceOut: 4.4, missingParams: [],
  contextLength: 1_000_000, maxOutput: 100_000, pinnedContextLength: 1_000_000, pinnedMaxOutput: 100_000,
};
const reason = (c: Partial<RoleCandidate>, age = 1, cap?: number) => {
  const r = checkEligible({ ...base, ...c }, age, cap);
  return r.ok ? null : r.reason;
};

describe("checkEligible", () => {
  test("a like-for-like successor on a fresh listing is eligible", () => {
    expect(checkEligible(base, 1)).toEqual({ ok: true });
  });
  test("a stale listing decides nothing", () => {
    expect(reason({}, AUTO_LIMITS.maxCacheAgeHours + 1)).toContain("tachibot models --refresh");
  });
  test("an unlisted pin cannot be compared", () => {
    expect(reason({ pinnedListed: false })).toContain("not in the listing");
  });
  test("missing parameters, smaller context and smaller output each block", () => {
    expect(reason({ missingParams: ["reasoning"] })).toContain("reasoning");
    // parameters TachiBot never sends, or optional sampling knobs, do not block
    expect(reason({ missingParams: ["seed", "logit_bias", "top_k", "parallel_tool_calls", "max_completion_tokens"] })).toBeNull();
    expect(reason({ contextLength: 500_000 })).toContain("smaller context");
    expect(reason({ contextLength: 1_000_000, pinnedContextLength: 1_048_576 })).toBeNull(); // the same 1M, listed two ways
    expect(reason({ maxOutput: 50_000 })).toContain("smaller maximum output");
  });
  test("unknown context, output or price blocks (never assumed)", () => {
    expect(reason({ contextLength: undefined })).toContain("context length is not known");
    expect(reason({ pinnedMaxOutput: undefined })).toContain("maximum output is not known");
    expect(reason({ priceOut: undefined })).toBeNull(); // no limit chosen: price is not a gate
    expect(reason({ priceOut: undefined }, 1, 1.5)).toContain("prices are not known");
  });
  test("a direct provider's list may publish no limits: unknown passes there, a known smaller one still blocks", () => {
    expect(reason({ limitsOptional: true, contextLength: undefined, maxOutput: undefined })).toBeNull();
    expect(reason({ limitsOptional: true, maxOutput: 50_000 })).toContain("smaller maximum output");
  });
  test("there is no built-in price limit", () => {
    expect(reason({ priceIn: 140, priceOut: 440 })).toBeNull();
  });
  test("a limit the user set applies to input and output separately", () => {
    expect(reason({ priceIn: 2.1 }, 1, 1.5)).toBeNull(); // exactly 1.5x
    expect(reason({ priceIn: 2.2 }, 1, 1.5)).toContain("price limit");
    expect(reason({ priceOut: 7 }, 1, 1.5)).toContain("price limit");
    expect(reason({ priceIn: 0.1, priceOut: 0.1 }, 1, 1.5)).toBeNull(); // cheaper is fine
  });
  test("a raised or removed cap lets a dearer successor through", () => {
    expect(reason({ priceIn: 14, priceOut: 44 }, 1, 10)).toBeNull();
    expect(reason({ priceIn: 140, priceOut: 440 }, 1, Infinity)).toBeNull();
  });
  test("an expiring candidate is not followed", () => {
    expect(reason({ expiresAt: "2027-01-15" })).toContain("expires");
  });
});

describe("autoPriceCap", () => {
  test("default, a number, off, and garbage", () => {
    expect(autoPriceCap({})).toBe(Infinity);
    expect(autoPriceCap({}, 2)).toBe(2);
    expect(autoPriceCap({ TACHI_AUTO_PRICE_CAP: "3" }, 2)).toBe(3);
    expect(autoPriceCap({ TACHI_AUTO_PRICE_CAP: "off" }, 2)).toBe(Infinity);
    expect(autoPriceCap({ TACHI_AUTO_PRICE_CAP: "3" })).toBe(3);
    expect(autoPriceCap({ TACHI_AUTO_PRICE_CAP: "off" })).toBe(Infinity);
    expect(autoPriceCap({ TACHI_AUTO_PRICE_CAP: "0.2" })).toBe(Infinity);
    expect(autoPriceCap({ TACHI_AUTO_PRICE_CAP: "cheap" }, 2)).toBe(2);
  });
});

describe("autoCapableError", () => {
  const cap = (id: string) => autoCapableError(ROLES.find((r) => r.id === id), id);
  test("the OpenRouter chat model roles and the two OpenAI roles qualify", () => {
    for (const id of ["model.kimi", "model.deepseek", "model.glm", "model.minimax", "model.qwen_max", "model.qwen_coder", "model.openai_flagship", "model.jury_openai"]) {
      expect(cap(id)).toBeNull();
    }
  });
  test("Gemini, Grok and Jev can follow; non-model and unknown roles cannot", () => {
    for (const id of ["model.gemini_pro", "model.grok", "model.jev"]) expect(cap(id)).toBeNull();
    expect(cap("judge")).toContain("not a model role");
    expect(cap("model.nope")).toContain("unknown role");
  });
});

test("an alias that points at a model no newer than the pin is not a successor", () => {
  const r = checkEligible({ ...base, newer: false }, 1);
  expect(r.ok ? "" : r.reason).toContain("not newer");
});
