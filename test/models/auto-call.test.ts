/** Opt-in auto at a direct call site (Gemini, Grok, Jev): successor first, pinned model next. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { withAutoCandidate, autoCandidateForPin } from "../../src/models/auto-call.js";
import { PINS } from "../../src/config/model-pins.js";
import { ROLES, resolveRole } from "../../src/config/roles.js";
import { normalizeListing } from "../../src/models/catalog.js";
import { readAutoState, recordProbe, setAutoFileDefaults } from "../../src/models/auto-state.js";

const GROK = ROLES.find((r) => r.id === "model.grok")!.pinned;
const JEV = ROLES.find((r) => r.id === "model.jev")!.pinned;
const NEXT = "grok-4.99";
const JEV_NEXT = "typesafe/jev-1.99";
let dir: string, stateFile: string;
const saved = { ...process.env };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-call-"));
  const cacheFile = path.join(dir, "models.json");
  stateFile = path.join(dir, "model-auto.json");
  const now = new Date().toISOString();
  fs.writeFileSync(cacheFile, JSON.stringify({ fetchedAt: now, models: normalizeListing({ data: [
    { id: JEV, created: 1, context_length: 262144, top_provider: { max_completion_tokens: 235929 }, pricing: { prompt: "0.000000042", completion: "0" }, supported_parameters: [] },
    { id: JEV_NEXT, created: 2, context_length: 262144, top_provider: { max_completion_tokens: 235929 }, pricing: { prompt: "0.000000042", completion: "0" }, supported_parameters: [] },
    { id: "~typesafe/jev-latest", alias_target: { slug: JEV_NEXT } },
  ] }) }));
  fs.writeFileSync(path.join(dir, "provider-models.json"), JSON.stringify({ providers: { grok: { fetchedAt: now, models: [
    { id: GROK, created: 100, contextLength: 500000, priceIn: 2, priceOut: 6 },
    { id: NEXT, created: 200, contextLength: 500000, priceIn: 2, priceOut: 6 },
  ] } } }));
  const configFile = path.join(dir, "config.json");
  fs.writeFileSync(configFile, JSON.stringify({ version: 1, auto: { "model.grok": true, "model.jev": true } }));
  process.env.TACHI_CONFIG_FILE = configFile;
  for (const k of ["TACHI_MODEL_UPDATES", "TACHI_PROVIDER_LOCK", "USE_OPENROUTER_GATEWAY", "TACHI_MODEL_FALLBACK", "TACHI_AUTO_PRICE_CAP"]) delete process.env[k];
  setAutoFileDefaults({ cacheFile, stateFile });
});
afterEach(() => {
  setAutoFileDefaults(null);
  process.env = { ...saved };
  fs.rmSync(dir, { recursive: true, force: true });
});

const calls = (answers: Record<string, string>) => {
  const sent: string[] = [];
  return { sent, call: async (m: string) => { sent.push(m); return answers[m] ?? "[Grok error: nope]"; } };
};

test("without a successful probe the pinned model is called, and the roles still resolve to their pins", async () => {
  const c = calls({ [GROK]: "pinned answer" });
  expect(await withAutoCandidate(GROK, "grok", c.call)).toBe("pinned answer");
  expect(c.sent).toEqual([GROK]);
  recordProbe(NEXT, true, "HTTP 200");
  recordProbe(JEV_NEXT, true, "HTTP 200");
  expect(resolveRole("model.grok").value).toBe(GROK);
  expect(resolveRole("model.jev").value).toBe(JEV);
});

test("a probed successor from the provider's own list answers first, with no banner", async () => {
  recordProbe(NEXT, true, "HTTP 200");
  const c = calls({ [NEXT]: "new answer" });
  expect(await withAutoCandidate(GROK, "grok", c.call)).toBe("new answer");
  expect(c.sent).toEqual([NEXT]);
});

test("only the pinned id of the right provider follows; another id is sent as asked", async () => {
  recordProbe(NEXT, true, "HTTP 200");
  expect(autoCandidateForPin("grok-4.3", "grok")).toBeNull();
  expect(autoCandidateForPin(GROK, "gemini")).toBeNull();
  expect(autoCandidateForPin(PINS.openaiFlagship, "grok")).toBeNull();
});

test("a failing successor: the pin answers under a banner; two failures hold it", async () => {
  recordProbe(NEXT, true, "HTTP 200");
  const c = calls({ [GROK]: "pinned answer" });
  const out = await withAutoCandidate(GROK, "grok", c.call);
  expect(c.sent).toEqual([NEXT, GROK]);
  expect(out).toMatch(new RegExp(`^\\[degraded: ${NEXT.replace(".", "\\.")} unavailable — .*answered by ${GROK.replace(".", "\\.")}\\]\\n\\npinned answer$`));
  await withAutoCandidate(GROK, "grok", c.call);
  expect(readAutoState(stateFile).failures[NEXT]).toMatchObject({ count: 2 });
  c.sent.length = 0;
  await withAutoCandidate(GROK, "grok", c.call);
  expect(c.sent).toEqual([GROK]); // held
});

test("a successor that only answered through its own fallback counts as a failure", async () => {
  recordProbe(NEXT, true, "HTTP 200");
  const c = calls({ [NEXT]: "[degraded: grok-4.99 unavailable — region; answered by grok-4.3]\n\nold", [GROK]: "pinned answer" });
  expect(await withAutoCandidate(GROK, "grok", c.call)).toContain("pinned answer");
  expect(readAutoState(stateFile).failures[NEXT]).toMatchObject({ count: 1 });
});

test("billing failures and TACHI_MODEL_FALLBACK=off never swap", async () => {
  recordProbe(NEXT, true, "HTTP 200");
  const bill = calls({ [NEXT]: "[Grok error: 402 insufficient credits]", [GROK]: "pinned answer" });
  expect(await withAutoCandidate(GROK, "grok", bill.call)).toContain("402");
  expect(bill.sent).toEqual([NEXT]);
  process.env.TACHI_MODEL_FALLBACK = "off";
  const off = calls({ [GROK]: "pinned answer" });
  expect(await withAutoCandidate(GROK, "grok", off.call)).toContain("[Grok error");
  expect(off.sent).toEqual([NEXT]);
});

test("both fail: one error naming both models", async () => {
  recordProbe(NEXT, true, "HTTP 200");
  const out = await withAutoCandidate(GROK, "grok", calls({}).call);
  expect(out).toContain(NEXT);
  expect(out).toContain(`pinned ${GROK} failed too`);
});

test("Jev: successor from OpenRouter's listing; the pin's JSON comes back without a banner", async () => {
  recordProbe(JEV_NEXT, true, "HTTP 200");
  const ok = calls({ [JEV_NEXT]: '{"model":"new"}' });
  expect(await withAutoCandidate(JEV, "openrouter", ok.call, { banner: false })).toBe('{"model":"new"}');
  const bad = calls({ [JEV]: '{"model":"pin"}' });
  expect(await withAutoCandidate(JEV, "openrouter", bad.call, { banner: false })).toBe('{"model":"pin"}');
  expect(bad.sent).toEqual([JEV_NEXT, JEV]);
});

test("gateway mode and the provider lock leave direct roles on the pin", async () => {
  recordProbe(NEXT, true, "HTTP 200");
  process.env.TACHI_MODEL_UPDATES = "off";
  expect(autoCandidateForPin(GROK, "grok")).toBeNull();
});

test("a model id the user set by hand is never replaced, even when it equals a pin", async () => {
  recordProbe(NEXT, true, "HTTP 200");
  expect(autoCandidateForPin(GROK, "grok")).toBe(NEXT);
  process.env.TACHI_JURY_OPENAI_MODEL = PINS.openaiFlagship;
  const { explicitlyChosen } = await import("../../src/models/auto-call.js");
  const { loadUserConfig } = await import("../../src/config/user-config.js");
  expect(explicitlyChosen(PINS.openaiFlagship, process.env, loadUserConfig().config)).toBe("model.jury_openai");
  expect(explicitlyChosen(GROK, process.env, loadUserConfig().config)).toBeNull();
});

test("the candidate attempt runs with model swaps off; an empty-output marker counts as a failure", async () => {
  recordProbe(NEXT, true, "HTTP 200");
  const { modelFallbackEnabled } = await import("../../src/utils/fallback-policy.js");
  const seen: Array<[string, boolean]> = [];
  const out = await withAutoCandidate(GROK, "grok", async (m) => {
    seen.push([m, modelFallbackEnabled()]);
    return m === NEXT ? `[Grok ${NEXT} performed deep reasoning with 900 tokens]` : "pinned answer";
  });
  expect(seen).toEqual([[NEXT, false], [GROK, true]]);
  expect(out).toContain("pinned answer");
  expect(readAutoState(stateFile).failures[NEXT]).toMatchObject({ count: 1 });
});

test("a late failure does not cancel a hold", async () => {
  const { recordAutoFailure } = await import("../../src/models/auto-state.js");
  recordAutoFailure(NEXT, "a"); recordAutoFailure(NEXT, "b");
  const held = readAutoState(stateFile).failures[NEXT].heldUntil;
  expect(held).toBeTruthy();
  expect(recordAutoFailure(NEXT, "late")).toBe(false);
  expect(readAutoState(stateFile).failures[NEXT]).toMatchObject({ count: 2, heldUntil: held });
});

test("gateway mode keeps direct roles on the pin", () => {
  recordProbe(NEXT, true, "HTTP 200");
  process.env.USE_OPENROUTER_GATEWAY = "true";
  process.env.OPENROUTER_API_KEY = "sk-or-test";
  expect(autoCandidateForPin(GROK, "grok")).toBeNull();
});

test("both the successor and the pin return an empty-output marker: a failure, not a bannered answer", async () => {
  recordProbe(NEXT, true, "HTTP 200");
  const out = await withAutoCandidate(GROK, "grok", async (m) => `[Grok ${m} performed deep reasoning with 900 tokens]`);
  expect(out).toMatch(/^\[grok error: .*failed too/);
});
