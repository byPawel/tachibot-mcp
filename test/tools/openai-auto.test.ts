/** Opt-in auto for the OpenAI flagship: candidate first, pinned model as its fallback. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { jest } from "@jest/globals";

process.env.OPENAI_API_KEY ||= "openai-auto-fake-key";

const { callOpenAI } = await import("../../src/tools/openai-tools.js");
const { resolveRole } = await import("../../src/config/roles.js");
const { PINS } = await import("../../src/config/model-pins.js");
const { normalizeListing } = await import("../../src/models/catalog.js");
const { readAutoState, recordProbe, setAutoFileDefaults } = await import("../../src/models/auto-state.js");

const PIN = PINS.openaiFlagship;
// Same generation prefix as the pin: callOpenAI keys its API shape on it.
const NEXT = `${/^gpt-\d+/.exec(PIN)![0]}.99-astra`;
const row = (id: string, extra: Record<string, unknown> = {}) => ({
  id, context_length: 1_050_000, top_provider: { max_completion_tokens: 128_000 },
  pricing: { prompt: "0.000008", completion: "0.00004" }, supported_parameters: ["reasoning", "max_tokens"], ...extra,
});
const listing = { data: [
  row(`openai/${PIN}`, { canonical_slug: "pin", created: 100 }),
  row(`openai/${NEXT}`, { canonical_slug: "next", created: 200 }),
  row("~openai/gpt-astra-latest", { alias_target: { slug: `openai/${NEXT}` } }),
] };

let dir: string, stateFile: string, sent: string[];
const saved = { ...process.env };
const msgs = [{ role: "user", content: "q" }];

function mockStatuses(...statuses: number[]) {
  sent = [];
  let i = 0;
  global.fetch = jest.fn(async (_url: any, init?: any) => {
    sent.push(JSON.parse(init?.body ?? "{}").model);
    const status = statuses[Math.min(i++, statuses.length - 1)];
    const body = { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "the answer" }] }] };
    return {
      ok: status === 200, status, statusText: String(status),
      json: async () => body,
      text: async () => (status === 200 ? JSON.stringify(body) : '{"error":{"message":"The model does not exist"}}'),
    };
  }) as any;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "openai-auto-"));
  const cacheFile = path.join(dir, "models.json");
  stateFile = path.join(dir, "model-auto.json");
  fs.writeFileSync(cacheFile, JSON.stringify({ fetchedAt: new Date().toISOString(), models: normalizeListing(listing) }));
  // An OpenAI role's successor is discovered in OpenAI's own model list.
  fs.writeFileSync(path.join(dir, "provider-models.json"), JSON.stringify({ providers: { openai: { fetchedAt: new Date().toISOString(), models: [
    { id: PIN, created: 100 }, { id: NEXT, created: 200 }, { id: `${NEXT}-healthcare`, created: 300 },
  ] } } }));
  const configFile = path.join(dir, "config.json");
  fs.writeFileSync(configFile, JSON.stringify({ version: 1, auto: { "model.openai_flagship": true } }));
  process.env.TACHI_CONFIG_FILE = configFile;
  delete process.env.TACHI_MODEL_UPDATES;
  for (const k of ["TACHI_OPENAI_TRANSPORT", "TACHI_PROVIDER_LOCK", "USE_OPENROUTER_GATEWAY", "TACHI_MODEL_FALLBACK"]) delete process.env[k];
  setAutoFileDefaults({ cacheFile, stateFile });
  recordProbe(NEXT, true, "HTTP 200");
});
afterEach(() => {
  setAutoFileDefaults(null);
  process.env = { ...saved };
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the probed successor is sent first and answers without a banner", async () => {
  mockStatuses(200);
  const out = await callOpenAI(msgs, PIN as any, 0.7, 1000, "low", false, true);
  expect(sent).toEqual([NEXT]);
  expect(out).toBe("the answer");
});

test("the role itself still resolves to its pin (the candidate lives in the call loop)", () => {
  expect(resolveRole("model.openai_flagship")).toMatchObject({ value: PIN, source: "default" });
});

test("without a probe, or with auto off, only the pinned model is sent", async () => {
  fs.rmSync(stateFile);
  mockStatuses(200);
  await callOpenAI(msgs, PIN as any, 0.7, 1000, "low", false, true);
  expect(sent).toEqual([PIN]);
});

test("another model id is left alone", async () => {
  mockStatuses(200);
  await callOpenAI(msgs, "gpt-6-luna" as any, 0.7, 1000, "low", false, true);
  expect(sent).toEqual(["gpt-6-luna"]);
});

test("a failing successor falls back to the pin with a banner; two in a row hold it", async () => {
  mockStatuses(404, 200);
  const first = await callOpenAI(msgs, PIN as any, 0.7, 1000, "low", false, true);
  expect(sent).toEqual([NEXT, PIN]);
  expect(first.startsWith(`[degraded: ${NEXT} unavailable`)).toBe(true);
  expect(first).toContain(`answered by ${PIN}]`);
  expect(readAutoState(stateFile).failures[NEXT]).toMatchObject({ count: 1 });

  mockStatuses(404, 200);
  await callOpenAI(msgs, PIN as any, 0.7, 1000, "low", false, true);
  expect(readAutoState(stateFile).failures[NEXT].heldUntil).toBeDefined();

  mockStatuses(200);
  const third = await callOpenAI(msgs, PIN as any, 0.7, 1000, "low", false, true);
  expect(sent).toEqual([PIN]);
  expect(third).toBe("the answer");
});

test("TACHI_MODEL_FALLBACK=off: the successor is asked alone, with no swap to the pin", async () => {
  process.env.TACHI_MODEL_FALLBACK = "off";
  mockStatuses(404, 200);
  const out = await callOpenAI(msgs, PIN as any, 0.7, 1000, "low", false, true);
  expect(sent).toEqual([NEXT]);
  expect(out).toContain("request failed");
});

test("on the Azure transport the pinned model is sent (deployments are addressed by name)", async () => {
  process.env.TACHI_OPENAI_TRANSPORT = "azure";
  process.env.AZURE_OPENAI_ENDPOINT = "https://example.openai.azure.com";
  process.env.AZURE_OPENAI_API_KEY = "azure-fake";
  mockStatuses(200);
  await callOpenAI(msgs, PIN as any, 0.7, 1000, "low", false, true);
  expect(sent).toEqual([PIN]);
});

test("a successor from another GPT generation is not followed", async () => {
  const other = "gpt-99-astra";
  fs.writeFileSync(path.join(dir, "models.json"), JSON.stringify({ fetchedAt: new Date().toISOString(), models: normalizeListing({ data: [
    row(`openai/${PIN}`, { canonical_slug: "pin", created: 100 }),
    row(`openai/${other}`, { canonical_slug: "other", created: 300 }),
    row("~openai/gpt-astra-latest", { alias_target: { slug: `openai/${other}` } }),
  ] }) }));
  fs.writeFileSync(path.join(dir, "provider-models.json"), JSON.stringify({ providers: { openai: { fetchedAt: new Date().toISOString(), models: [
    { id: PIN, created: 100 }, { id: other, created: 300 },
  ] } } }));
  recordProbe(other, true, "HTTP 200");
  mockStatuses(200);
  await callOpenAI(msgs, PIN as any, 0.7, 1000, "low", false, true);
  expect(sent).toEqual([PIN]);
});

test("a multipart answer whose first part is only a newline is still the successor's answer", async () => {
  sent = [];
  global.fetch = jest.fn(async (_url: any, init?: any) => {
    sent.push(JSON.parse(init?.body ?? "{}").model);
    const body = { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "\n" }, { type: "output_text", text: "391" }] }] };
    return { ok: true, status: 200, statusText: "200", json: async () => body, text: async () => JSON.stringify(body) };
  }) as any;
  const out = await callOpenAI(msgs, PIN as any, 0.7, 1000, "low", false, true);
  expect(sent).toEqual([NEXT]);
  expect(out).toBe("391");
  expect(readAutoState(stateFile).failures[NEXT]).toBeUndefined();
});
