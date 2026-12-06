/**
 * D2: under TACHI_PROVIDER_LOCK=azure a full panel run (participants + judge) only ever
 * fetches the Azure resource or loopback. The providers are filtered BEFORE any call, so the
 * fetch guard must never be what stopped something (no ProviderLockError).
 */
import { jest } from "@jest/globals";

const AZURE_ORIGIN = "https://res.openai.azure.com";
const BASE_ENV: Record<string, string> = {
  TACHI_PROVIDER_LOCK: "azure",
  AZURE_OPENAI_ENDPOINT: AZURE_ORIGIN,
  AZURE_OPENAI_API_KEY: "az-key",
  // every other provider is "configured" so only the lock can keep them out
  OPENAI_API_KEY: "sk-leftover",
  XAI_API_KEY: "xai-x",
  PERPLEXITY_API_KEY: "pplx-x",
  GOOGLE_API_KEY: "g-x",
  OPENROUTER_API_KEY: "or-x",
  USE_OPENROUTER_GATEWAY: "true",
};
const CLEAR = /^(AZURE_|TACHI_|LOCAL_LLM_|TACHIBOT_PROFILE|DISABLE_ALL_TOOLS|OPENAI_API_KEY|XAI_API_KEY|GROK_API_KEY|PERPLEXITY_API_KEY|GOOGLE_API_KEY|GEMINI_API_KEY|OPENROUTER_API_KEY|USE_OPENROUTER_GATEWAY)/;

const realFetch = global.fetch;
const savedEnv = { ...process.env };
let attempted: string[] = [];
let reached: string[] = [];
let lockErrors = 0;
let sentModels: string[] = [];

beforeEach(() => {
  for (const k of Object.keys(process.env)) if (CLEAR.test(k)) delete process.env[k];
  process.env.TACHI_CONFIG_FILE = "/nonexistent/panel-lock-origins.json";
  attempted = []; reached = []; lockErrors = 0; sentModels = [];
  jest.resetModules();
});
afterEach(() => {
  global.fetch = realFetch;
  process.env = { ...savedEnv };
});

/** A response body every provider shape accepts (Responses API, chat completions, Ollama native). */
const body = (text: string) => ({
  id: "r1", object: "response", created_at: 1, status: "completed", model: "m",
  output: [{ id: "m1", type: "message", content: [{ type: "output_text", text }] }],
  choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: text } }],
  message: { role: "assistant", content: text },
});

async function setup(extra: Record<string, string> = {}) {
  Object.assign(process.env, BASE_ENV, extra);
  // underlying fetch: records what actually left the process
  global.fetch = (async (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    reached.push(url);
    try {
      const sent = JSON.parse(String(init?.body ?? "{}")).model;
      if (typeof sent === "string") sentModels.push(sent);
    } catch { /* not JSON */ }
    return { ok: true, status: 200, statusText: "OK", json: async () => body("panel answer"), text: async () => JSON.stringify(body("panel answer")) };
  }) as any;
  const { installEgressGuard } = await import("../../src/utils/provider-lock.js");
  installEgressGuard();
  // outermost recorder: sees every attempt and whether the guard refused it
  const guarded = global.fetch;
  global.fetch = (async (input: any, init?: any) => {
    attempted.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    try {
      return await guarded(input, init);
    } catch (e) {
      if ((e as Error).name === "ProviderLockError") lockErrors++;
      throw e;
    }
  }) as any;
}

const ctx = { log: { info: () => {}, warn: () => {}, error: () => {} }, reportProgress: async () => {} } as any;
const origins = (urls: string[]) => [...new Set(urls.map((u) => new URL(u).origin))];
const allowed = (o: string) => o === AZURE_ORIGIN || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o);

function expectConfined() {
  expect(attempted.length).toBeGreaterThan(0);
  expect(origins(attempted).filter((o) => !allowed(o))).toEqual([]);
  expect(origins(reached).filter((o) => !allowed(o))).toEqual([]);
  expect(attempted.some((u) => /openrouter\.ai/.test(u))).toBe(false);
  expect(lockErrors).toBe(0); // filtered before any call, not stopped by the guard
}

describe("a panel run under the provider lock", () => {
  test("jury, default panel (OpenAI + topped-up local): Azure and loopback only", async () => {
    await setup({ LOCAL_LLM_BASE_URL: "http://localhost:1234/v1", LOCAL_LLM_MODEL: "m" });
    const { juryTool } = await import("../../src/tools/jury-tool.js");
    const out = String(await (juryTool as any).execute({ question: "tabs or spaces?", mode: "synthesize" }, ctx));
    expectConfined();
    expect(origins(attempted)).toEqual(expect.arrayContaining([AZURE_ORIGIN, "http://localhost:1234"]));
    expect(out).not.toMatch(/Jury failed/);
  });

  test("jury with an explicit local juror next to openai and locked-out jurors", async () => {
    await setup({ LOCAL_LLM_BASE_URL: "http://localhost:1234/v1", LOCAL_LLM_MODEL: "m" });
    const { juryTool } = await import("../../src/tools/jury-tool.js");
    const out = String(await (juryTool as any).execute({ question: "q", jurors: "grok,kimi,openai,local" }, ctx));
    expectConfined();
    expect(out).not.toMatch(/Jury failed/);
  });

  test("jury under the lock with an Ollama local juror (native /api/chat on loopback)", async () => {
    await setup({ LOCAL_LLM_BASE_URL: "http://localhost:11434/v1", LOCAL_LLM_MODEL: "m" });
    const { juryTool } = await import("../../src/tools/jury-tool.js");
    await (juryTool as any).execute({ question: "q" }, ctx);
    expectConfined();
    expect(attempted.some((u) => u.startsWith("http://localhost:11434/api/chat"))).toBe(true);
  });

  test("diff_review: Azure only, judge included", async () => {
    await setup();
    const { diffReviewTool } = await import("../../src/tools/diff-review-tool.js");
    const out = String(await (diffReviewTool as any).execute(
      { diff: "--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b", focus: "all", severityFloor: "nit" }, ctx));
    expectConfined();
    expect(out).toMatch(/^DIFF REVIEW/);
    expect(out).not.toMatch(/NO MERGE VERDICT/);
  });

  test("plan_critique: Azure only, judge included", async () => {
    await setup();
    const { planCritiqueTool } = await import("../../src/tools/plan-critique-tool.js");
    const out = String(await (planCritiqueTool as any).execute({ plan: "1. ship it\n2. hope" }, ctx));
    expectConfined();
    expect(out).toMatch(/^PLAN CRITIQUE/);
    expect(out).not.toMatch(/NO SYNTHESIS/);
  });

  test("a mapped deployment replaces the id on the Azure wire only; unmapped ids go out as-is", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tachi-lock-map-"));
    const file = path.join(dir, "c.json");
    try {
      fs.writeFileSync(file, JSON.stringify({ version: 1, azure: { deployments: { "gpt-6.2-sol": "corp-sol" } } }));
      await setup({ TACHI_CONFIG_FILE: file, LOCAL_LLM_BASE_URL: "http://localhost:1234/v1", LOCAL_LLM_MODEL: "m" });
      const { diffReviewTool } = await import("../../src/tools/diff-review-tool.js");
      await (diffReviewTool as any).execute({ diff: "-a\n+b", focus: "all", severityFloor: "nit" }, ctx);
      expectConfined();
      expect(sentModels).toContain("corp-sol");
      expect(sentModels).not.toContain("gpt-6.2-sol");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
