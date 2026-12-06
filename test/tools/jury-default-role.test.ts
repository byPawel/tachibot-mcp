/**
 * Jury reads its roles: default panel from the `jury` role, judge from the `judge` role,
 * one config snapshot per call, composition printed, unreachable jurors never called.
 */
import { jest } from "@jest/globals";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const GEMINI_MODULE = new URL("../../src/tools/gemini-tools.ts", import.meta.url).pathname;
const OPENAI_MODULE = new URL("../../src/tools/openai-tools.ts", import.meta.url).pathname;
const realGemini = await import("../../src/tools/gemini-tools.js");
const mockGemini = jest.fn<(...a: any[]) => Promise<string>>();
const mockOpenAI = jest.fn<(...a: any[]) => Promise<string>>();
jest.unstable_mockModule(GEMINI_MODULE, () => ({ ...realGemini, callGemini: mockGemini }));
jest.unstable_mockModule(OPENAI_MODULE, () => ({ callOpenAI: mockOpenAI }));

const { getDefaultJurors, DEFAULT_JURORS, JUROR_REGISTRY, juryTool } = await import("../../src/tools/jury-tool.js");
const { EMPTY_USER_CONFIG, wrapToolExecute } = await import("../../src/config/user-config.js");
const { saveUserConfig } = await import("../helpers/write-config.js");

describe("getDefaultJurors", () => {
  test("default panel comes from the role", () => {
    expect(getDefaultJurors({}, EMPTY_USER_CONFIG)).toEqual(["grok", "deepseek", "kimi", "openai"]);
    expect(getDefaultJurors({ TACHI_JURY_DEFAULT: "glm,local" }, EMPTY_USER_CONFIG)).toEqual(["glm", "local"]);
    expect(DEFAULT_JURORS).toEqual(["grok", "deepseek", "kimi", "openai"]);
  });
  test("config sets the panel, hermes stays a legacy alias of local and is deduped", () => {
    expect(getDefaultJurors({}, { ...EMPTY_USER_CONFIG, roles: { jury: "kimi,hermes,local" } })).toEqual(["kimi", "local"]);
  });
});

const ENV = ["TACHI_JUDGE", "TACHI_JURY_DEFAULT", "TACHI_MODEL_FALLBACK", "TACHI_PROVIDER_LOCK", "TACHI_OPENAI_TRANSPORT",
  "AZURE_OPENAI_ENDPOINT", "AZURE_OPENAI_API_KEY", "GOOGLE_API_KEY", "GEMINI_API_KEY", "OPENAI_API_KEY",
  "XAI_API_KEY", "GROK_API_KEY", "OPENROUTER_API_KEY", "PERPLEXITY_API_KEY", "TACHI_CONFIG_FILE"];
let saved: Record<string, string | undefined> = {};
let dir: string;
let file: string;
const realCalls: Record<string, any> = {};
const ctx = { log: () => {}, reportProgress: async () => {} } as any;
const run = (args: any = {}) => juryTool.execute({ question: "q?", mode: "synthesize", ...args }, ctx) as Promise<string>;

beforeEach(() => {
  saved = {};
  for (const k of ENV) { saved[k] = process.env[k]; delete process.env[k]; }
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "jury-role-"));
  file = path.join(dir, "config.json");
  process.env.TACHI_CONFIG_FILE = file;
  Object.assign(process.env, { GOOGLE_API_KEY: "g", OPENAI_API_KEY: "o", XAI_API_KEY: "x", OPENROUTER_API_KEY: "r" });
  mockGemini.mockReset().mockResolvedValue("gemini verdict");
  mockOpenAI.mockReset().mockResolvedValue("openai verdict");
  for (const name of Object.keys(JUROR_REGISTRY)) {
    realCalls[name] ??= JUROR_REGISTRY[name].call;
    JUROR_REGISTRY[name].call = jest.fn(async () => `${name} take`) as any;
  }
});
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  for (const name of Object.keys(realCalls)) JUROR_REGISTRY[name].call = realCalls[name];
  fs.rmSync(dir, { recursive: true, force: true });
});
const snapshotRun = () => wrapToolExecute(run)();
const called = (name: string) => (JUROR_REGISTRY[name].call as jest.Mock).mock.calls.length;

describe("jury run", () => {
  test("uses the role's default panel and prints the composition by model id", async () => {
    process.env.TACHI_JURY_DEFAULT = "grok,kimi";
    const out = await run();
    expect(called("grok")).toBe(1);
    expect(called("kimi")).toBe(1);
    expect(called("deepseek")).toBe(0);
    expect(out).toContain("PANEL COMPOSITION");
    expect(out).toContain("[grok-4.7]");
    expect(out).toContain("[moonshotai/kimi-k3]");
    expect(out).toMatch(/JUDGE: .*gemini/i);
  });

  test("explicit jurors win over the role", async () => {
    process.env.TACHI_JURY_DEFAULT = "grok,kimi";
    await run({ jurors: "glm,deepseek" });
    expect(called("glm")).toBe(1);
    expect(called("grok")).toBe(0);
  });

  test("a juror whose provider has no key is not called and is named in the result", async () => {
    delete process.env.XAI_API_KEY;
    const out = await run({ jurors: "grok,kimi,deepseek" });
    expect(called("grok")).toBe(0);
    expect(out).toMatch(/NOT RUN: grok - no Grok key/);
  });

  test("under the lock only the OpenAI and local jurors are callable; the rest are dropped visibly", async () => {
    Object.assign(process.env, { TACHI_PROVIDER_LOCK: "azure", AZURE_OPENAI_ENDPOINT: "https://res.openai.azure.com", AZURE_OPENAI_API_KEY: "az" });
    const out = await run({ jurors: "openai,grok,kimi" });
    expect(called("openai")).toBe(1);
    expect(called("grok")).toBe(0);
    expect(called("kimi")).toBe(0);
    expect(out).toMatch(/NOT RUN: grok - Grok blocked by provider lock/);
    expect(out).toMatch(/NOT RUN: kimi - OpenRouter blocked by provider lock/);
    expect(mockGemini).not.toHaveBeenCalled();
  });

  test("a juror answered by a fallback model is listed by that model id", async () => {
    (JUROR_REGISTRY.kimi.call as jest.Mock).mockImplementation(async () =>
      "[degraded: moonshotai/kimi-k3 unavailable — 503; answered by moonshotai/kimi-k2.7-code]\nkimi take");
    const out = await run({ jurors: "kimi,grok" });
    expect(out).toContain("[moonshotai/kimi-k2.7-code]");
  });

  test("judge role openai: the verdict names the OpenAI judge", async () => {
    process.env.TACHI_JUDGE = "openai";
    const out = await run({ jurors: "grok,kimi" });
    expect(mockOpenAI).toHaveBeenCalledTimes(1);
    expect(mockGemini).not.toHaveBeenCalled();
    expect(out).toContain("openai verdict");
  });

  test("one config snapshot per call: a file edit mid-run is not seen, the next call sees it", async () => {
    saveUserConfig({ ...EMPTY_USER_CONFIG, roles: { jury: "grok,kimi" } }, file);
    // after the first juror call, the file flips the panel and the judge
    (JUROR_REGISTRY.grok.call as jest.Mock).mockImplementation(async () => {
      saveUserConfig({ ...EMPTY_USER_CONFIG, roles: { jury: "glm,deepseek", judge: "openai" } }, file);
      return "grok take";
    });
    await snapshotRun();
    expect(called("grok")).toBe(1);
    expect(called("kimi")).toBe(1);
    expect(called("glm")).toBe(0);
    expect(mockGemini).toHaveBeenCalledTimes(1); // first config's judge (gemini)
    expect(mockOpenAI).not.toHaveBeenCalled();

    mockGemini.mockClear();
    await snapshotRun();
    expect(called("glm")).toBe(1);
    expect(called("deepseek")).toBe(1);
    expect(mockOpenAI).toHaveBeenCalledTimes(1); // the new config's judge
    expect(mockGemini).not.toHaveBeenCalled();
  });

  test("a default panel left with fewer than 2 reachable jurors is topped up and says so", async () => {
    // only openai and perplexity are reachable; the default panel is grok,deepseek,kimi,openai
    for (const k of ["XAI_API_KEY", "OPENROUTER_API_KEY"]) delete process.env[k];
    process.env.PERPLEXITY_API_KEY = "p";
    const out = await run();
    expect(called("openai")).toBe(1);
    expect(called("perplexity")).toBe(1);
    expect(called("grok")).toBe(0);
    expect(out).toContain("default panel topped up with: perplexity");
  });

  test("an explicit juror list is never topped up", async () => {
    for (const k of ["XAI_API_KEY", "OPENROUTER_API_KEY"]) delete process.env[k];
    process.env.PERPLEXITY_API_KEY = "p";
    const out = await run({ jurors: "openai" });
    expect(called("perplexity")).toBe(0);
    expect(out).not.toContain("topped up");
  });
});
