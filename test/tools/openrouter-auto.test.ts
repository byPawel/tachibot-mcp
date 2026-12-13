/** Opt-in auto on the call path: what is sent, the hold after repeated failures, no silent swap. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { jest } from "@jest/globals";

process.env.OPENROUTER_API_KEY ||= "auto-fake-key";

const { callOpenRouter, OpenRouterModel } = await import("../../src/tools/openrouter-tools.js");
const { normalizeListing } = await import("../../src/models/catalog.js");
const { readAutoState, recordProbe, setAutoFileDefaults } = await import("../../src/models/auto-state.js");

const row = (id: string, extra: Record<string, unknown> = {}) => ({
  id, context_length: 1_000_000, top_provider: { max_completion_tokens: 100_000 },
  pricing: { prompt: "0.0000014", completion: "0.0000044" }, supported_parameters: ["reasoning"], ...extra,
});
const listing = { data: [
  row("z-ai/glm-5.3", { canonical_slug: "glm-5.3", created: 80 }),
  row("z-ai/glm-5.4", { canonical_slug: "glm-5.4", created: 200 }),
  row("~z-ai/glm-latest", { alias_target: { slug: "z-ai/glm-5.4" } }),
] };

let dir: string, stateFile: string, bodies: any[];
const saved = { ...process.env };
const msgs = [{ role: "user", content: "q" }];

function mockStatuses(...statuses: number[]) {
  bodies = [];
  let i = 0;
  global.fetch = jest.fn(async (_url: any, init?: any) => {
    bodies.push(JSON.parse(init?.body ?? "{}"));
    const status = statuses[Math.min(i++, statuses.length - 1)];
    return {
      ok: status === 200, status, statusText: String(status),
      json: async () => ({ choices: [{ message: { content: "the answer" }, finish_reason: "stop" }] }),
      text: async () => "",
    };
  }) as any;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "or-auto-"));
  const cacheFile = path.join(dir, "models.json");
  stateFile = path.join(dir, "model-auto.json");
  fs.writeFileSync(cacheFile, JSON.stringify({ fetchedAt: new Date().toISOString(), models: normalizeListing(listing) }));
  const configFile = path.join(dir, "config.json");
  fs.writeFileSync(configFile, JSON.stringify({ version: 1, auto: { "model.glm": true } }));
  process.env.TACHI_CONFIG_FILE = configFile;
  delete process.env.TACHI_MODEL_UPDATES; // jest.setup turns updates (and with them auto) off
  delete process.env.TACHI_MODEL_GLM;
  setAutoFileDefaults({ cacheFile, stateFile });
  recordProbe("z-ai/glm-5.4", true, "HTTP 200");
});
afterEach(() => {
  setAutoFileDefaults(null);
  process.env = { ...saved };
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the probed candidate is sent, with effort pinned to medium when the caller set none", async () => {
  mockStatuses(200);
  const out = await callOpenRouter(msgs, OpenRouterModel.GLM_5_3, 0.3, 8000);
  expect(out).toContain("the answer");
  expect(bodies.map((b) => b.model)).toEqual(["z-ai/glm-5.4"]);
  expect(bodies[0].reasoning_effort).toBe("medium");
  expect(bodies[0]).not.toHaveProperty("__auto");
});

test("the caller's own effort is kept", async () => {
  mockStatuses(200);
  await callOpenRouter(msgs, OpenRouterModel.GLM_5_3, 0.3, 8000, { reasoning_effort: "high" });
  expect(bodies[0].reasoning_effort).toBe("high");
});

test("without a probe the pin is sent and no effort is added", async () => {
  fs.rmSync(stateFile);
  mockStatuses(200);
  await callOpenRouter(msgs, OpenRouterModel.GLM_5_3, 0.3, 8000);
  expect(bodies.map((b) => b.model)).toEqual(["z-ai/glm-5.3"]);
  expect(bodies[0]).not.toHaveProperty("reasoning_effort");
});

test("a failing candidate hops to the pin with a banner; two in a row hold it and it is not asked again", async () => {
  mockStatuses(404, 200);
  const first = await callOpenRouter(msgs, OpenRouterModel.GLM_5_3, 0.3, 8000);
  expect(bodies.map((b) => b.model)).toEqual(["z-ai/glm-5.4", "z-ai/glm-5.3"]);
  expect(first.startsWith("[degraded: z-ai/glm-5.4 unavailable")).toBe(true);
  expect(readAutoState(stateFile).failures["z-ai/glm-5.4"]).toMatchObject({ count: 1 });

  mockStatuses(503, 200);
  await callOpenRouter(msgs, OpenRouterModel.GLM_5_3, 0.3, 8000);
  expect(readAutoState(stateFile).failures["z-ai/glm-5.4"].heldUntil).toBeDefined();

  mockStatuses(200);
  const third = await callOpenRouter(msgs, OpenRouterModel.GLM_5_3, 0.3, 8000);
  expect(bodies.map((b) => b.model)).toEqual(["z-ai/glm-5.3"]);
  expect(third.startsWith("[degraded")).toBe(false);
});

test("a success between two failures starts the count over", async () => {
  mockStatuses(404, 200);
  await callOpenRouter(msgs, OpenRouterModel.GLM_5_3, 0.3, 8000);
  mockStatuses(200);
  await callOpenRouter(msgs, OpenRouterModel.GLM_5_3, 0.3, 8000);
  expect(readAutoState(stateFile).failures["z-ai/glm-5.4"]).toBeUndefined();
  mockStatuses(404, 200);
  await callOpenRouter(msgs, OpenRouterModel.GLM_5_3, 0.3, 8000);
  expect(readAutoState(stateFile).failures["z-ai/glm-5.4"]).toMatchObject({ count: 1 });
  expect(readAutoState(stateFile).failures["z-ai/glm-5.4"].heldUntil).toBeUndefined();
});

test("a billing failure does not hop and does not count against the candidate", async () => {
  mockStatuses(402);
  await callOpenRouter(msgs, OpenRouterModel.GLM_5_3, 0.3, 8000);
  expect(bodies).toHaveLength(1);
  expect(readAutoState(stateFile).failures["z-ai/glm-5.4"]).toBeUndefined();
});

test("probes need a real answer: an empty completion, a wrong suffix or an echoed key never qualifies", async () => {
  const { probeOpenRouterModel, probeJevModel, probeGrokModel } = await import("../../src/models/auto-probe.js");
  const reply = (body: unknown, status = 200) => (jest.fn(async () => ({ ok: status === 200, status, json: async () => body })) as any);
  const key = "sk-or-probe-secret-123456";
  expect((await probeOpenRouterModel("a/b", { key, fetchImpl: reply({ model: "a/b", choices: [{}] }) })).ok).toBe(false);
  expect((await probeOpenRouterModel("a/b", { key, fetchImpl: reply({ model: "a/b", choices: [{ message: { content: "OK" } }] }) })).ok).toBe(true);
  expect((await probeOpenRouterModel("a/b", { key, fetchImpl: reply({ model: "a/b-pro", choices: [{ message: { content: "OK" } }] }) })).ok).toBe(false);
  const leak = await probeOpenRouterModel("a/b", { key, fetchImpl: reply({ error: { message: `bad key ${key}` } }, 401) });
  expect(JSON.stringify(leak)).not.toContain("probe-secret");
  const echoed = await probeGrokModel("grok-9", { key: "xai-probe-secret-123456", fetchImpl: reply({ model: "xai-probe-secret-123456", choices: [{ message: { content: "OK" } }] }) });
  expect(echoed.ok).toBe(false);
  expect(JSON.stringify(echoed)).not.toContain("probe-secret");
  expect((await probeJevModel("typesafe/jev-9", { key, fetchImpl: reply({ model: "typesafe/jev-9", answers: {} }) })).ok).toBe(false);
  expect((await probeJevModel("typesafe/jev-9", { key, fetchImpl: reply({ model: "typesafe/jev-9", answers: { ok: { noul: 0.9 } } }) })).ok).toBe(true);
});

test("a 400 or 401 from the candidate is the request's or the key's fault: no pin retry, no failure counted", async () => {
  for (const status of [400, 401]) {
    mockStatuses(status);
    const out = await callOpenRouter(msgs, OpenRouterModel.GLM_5_3, 0.3, 8000);
    expect(bodies.map((b) => b.model)).toEqual(["z-ai/glm-5.4"]);
    expect(out).toContain("[OpenRouter error");
  }
  expect(readAutoState(stateFile).failures["z-ai/glm-5.4"]).toBeUndefined();
});

test("a blank or missing completion, or a network error, from the candidate: counted, the pin answers under a banner", async () => {
  const replies: Array<() => any> = [
    () => ({ ok: true, status: 200, statusText: "OK", json: async () => ({ choices: [{ message: { content: "   " }, finish_reason: "stop" }] }), text: async () => "" }),
    () => ({ ok: true, status: 200, statusText: "OK", json: async () => ({ choices: [] }), text: async () => "" }),
    () => { throw new TypeError("fetch failed"); },
  ];
  let n = 0;
  for (const first of replies) {
    bodies = [];
    let i = 0;
    global.fetch = jest.fn(async (_u: any, init?: any) => {
      bodies.push(JSON.parse(init?.body ?? "{}"));
      if (i++ === 0) return first();
      return { ok: true, status: 200, statusText: "OK", json: async () => ({ choices: [{ message: { content: "pinned answer" }, finish_reason: "stop" }] }), text: async () => "" };
    }) as any;
    const out = await callOpenRouter(msgs, OpenRouterModel.GLM_5_3, 0.3, 8000);
    n++;
    if (n <= 2) {
      expect(bodies.map((b) => b.model)).toEqual(["z-ai/glm-5.4", "z-ai/glm-5.3"]);
      expect(out).toMatch(/^\[degraded: z-ai\/glm-5\.4 unavailable — .*answered by z-ai\/glm-5\.3\]\n\npinned answer$/);
    } else {
      expect(bodies.map((b) => b.model)).toEqual(["z-ai/glm-5.3"]); // held after two failures
    }
  }
  expect(readAutoState(stateFile).failures["z-ai/glm-5.4"]).toMatchObject({ count: 2 });
});

test("a key echoed inside the model field, even glued to other text, is not printed or stored", async () => {
  const { probeOpenRouterModel } = await import("../../src/models/auto-probe.js");
  const key = "sk-or-v1-0123456789abcdef";
  const r = await probeOpenRouterModel("a/b", { key, fetchImpl: (jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ model: `echo_${key}`, choices: [{ message: { content: "OK" } }] }) })) as any) });
  expect(r.ok).toBe(false);
  expect(JSON.stringify(r)).not.toContain("0123456789abcdef");
});

test("a whitespace-only truncated completion is not an answer: no success recorded, the pin answers", async () => {
  bodies = [];
  global.fetch = jest.fn(async (_u: any, init?: any) => {
    const body = JSON.parse(init?.body ?? "{}");
    bodies.push(body);
    const content = body.model === "z-ai/glm-5.4" ? "   " : "pinned answer";
    const finish = body.model === "z-ai/glm-5.4" ? "length" : "stop";
    return { ok: true, status: 200, statusText: "OK", json: async () => ({ choices: [{ message: { content }, finish_reason: finish }] }), text: async () => "" };
  }) as any;
  const out = await callOpenRouter(msgs, OpenRouterModel.GLM_5_3, 0.3, 8000);
  expect(out).toContain("pinned answer");
  expect(out).toMatch(/^\[degraded: z-ai\/glm-5\.4/);
  expect(readAutoState(stateFile).failures["z-ai/glm-5.4"]).toMatchObject({ count: 1 });
});
