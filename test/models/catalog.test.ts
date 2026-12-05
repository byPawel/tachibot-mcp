import { ROLES } from "../../src/config/roles.js";
import {
  CatalogError, findCandidates, findWarnings, normalizeListing, renderCatalogReport,
} from "../../src/models/catalog.js";

const row = (id: string, extra: Record<string, unknown> = {}) => ({ id, ...extra });

const listing = { data: [
  row("moonshotai/kimi-k3", { canonical_slug: "moonshotai/kimi-k3-20260715", created: 100 }),
  row("~moonshotai/kimi-latest", { alias_target: { slug: "moonshotai/kimi-k3" } }),
  row("deepseek/deepseek-v4-pro", { canonical_slug: "deepseek/deepseek-v4-pro-20260813", created: 90 }),
  row("deepseek/deepseek-v4-pro-0813", { canonical_slug: "deepseek/deepseek-v4-pro-20260813", created: 95 }),
  row("~deepseek/deepseek-pro-latest", { alias_target: { slug: "deepseek/deepseek-v4-pro-0813" } }),
  row("z-ai/glm-5.3", { canonical_slug: "z-ai/glm-5.3-20260818", created: 80, supported_parameters: ["reasoning", "tools"], pricing: { prompt: "0.0000014", completion: "0.0000044" } }),
  row("z-ai/glm-5.4", { canonical_slug: "z-ai/glm-5.4-20261202", created: 200, supported_parameters: ["tools"], pricing: { prompt: "0.0000014", completion: "0.0000044" } }),
  row("~z-ai/glm-latest", { alias_target: { slug: "z-ai/glm-5.4" } }),
  row("minimax/minimax-m3", { created: 50 }), row("minimax/minimax-m3:batch", { created: 300 }),
  row("minimax/minimax-m3.1-flash", { created: 250 }), row("minimax/minimax-m4", { created: 210 }),
  row("stepfun/step-5", { created: 220 }),
  row("qwen/qwen3.8-max-0902", { created: 60, expiration_date: "2027-01-15" }), row("qwen/qwen3.8-max-prime", { created: 70 }),
  row("qwen/qwen3-coder-next", { created: 10 }),
] };
const cands = () => findCandidates(ROLES, normalizeListing(listing));

test("alias pointing at the pinned model is not a candidate", () => {
  expect(cands().find((c) => c.roleId === "model.kimi")).toBeUndefined();
});
test("same canonical slug is not a candidate", () => {
  expect(cands().find((c) => c.roleId === "model.deepseek")).toBeUndefined();
});
test("alias target with a new canonical slug is a candidate, with prices and missing params", () => {
  expect(cands().find((c) => c.roleId === "model.glm")).toMatchObject({ candidate: "z-ai/glm-5.4", via: "alias", priceIn: 1.4, priceOut: 4.4, missingParams: ["reasoning"] });
});
test("family pick ignores :variants and other tiers", () => {
  expect(cands().find((c) => c.roleId === "model.minimax")).toMatchObject({ candidate: "minimax/minimax-m4", via: "family" });
  expect(cands().find((c) => c.roleId === "model.qwen_max")).toBeUndefined();
});
test("absent pin still gets a family candidate", () => {
  expect(cands().find((c) => c.roleId === "model.stepfun")).toMatchObject({ candidate: "stepfun/step-5", via: "family" });
});
test("a direct-provider role is matched through its listing prefix and reported without it", () => {
  const cat = normalizeListing({ data: [
    row("google/gemini-4-carbon", { canonical_slug: "google/gemini-4-carbon-20261110", created: 10 }),
    row("google/gemini-5-pro", { canonical_slug: "google/gemini-5-pro-20270101", created: 20 }),
    row("~google/gemini-pro-latest", { alias_target: { slug: "google/gemini-5-pro" } }),
  ] });
  expect(findCandidates(ROLES, cat).find((c) => c.roleId === "model.gemini_pro")).toMatchObject({ pinned: "gemini-4-carbon", candidate: "gemini-5-pro" });
});
test("pinned id missing from the listing and an expiring pin are warnings", () => {
  const w = findWarnings(ROLES, normalizeListing(listing));
  expect(w.find((x) => x.roleId === "model.stepfun")).toMatchObject({ kind: "not_listed", detail: expect.stringContaining("may still answer") });
  expect(w.find((x) => x.roleId === "model.qwen_max")).toMatchObject({ kind: "expiring", detail: expect.stringContaining("2027-01-15") });
});
test("a missing Jev pin is explained as expected, never as retired", () => {
  const w = findWarnings(ROLES, normalizeListing(listing)).find((x) => x.roleId === "model.jev");
  expect(w?.detail).toContain("expected");
  expect(w?.detail).not.toMatch(/retired/i);
});
test("normalizeListing rejects a wrong shape and skips rows without an id", () => {
  expect(() => normalizeListing({ nope: 1 })).toThrow(CatalogError);
  expect(normalizeListing({ data: [{ name: "x" }, row("a/b", {})] })).toHaveLength(1);
});
test("report is deterministic and names the probe command and the may-still-answer note", () => {
  const cat = normalizeListing(listing);
  const a = renderCatalogReport(findCandidates(ROLES, cat), findWarnings(ROLES, cat), "2026-12-05T10:00:00Z");
  const b = renderCatalogReport(findCandidates(ROLES, cat), findWarnings(ROLES, cat), "2026-12-05T10:00:00Z");
  expect(a).toBe(b);
  expect(a).toContain("tachibot models --probe z-ai/glm-5.4");
  expect(a).toContain("may still answer");
});
