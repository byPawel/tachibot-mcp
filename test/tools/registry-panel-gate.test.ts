/** Panel tools register by capability (canRunPanel), not by a Gemini key. */
import { jest } from "@jest/globals";

const KEY_ENV = ["PERPLEXITY_API_KEY", "XAI_API_KEY", "GROK_API_KEY", "OPENAI_API_KEY", "GOOGLE_API_KEY", "GEMINI_API_KEY",
  "OPENROUTER_API_KEY", "TACHI_PROVIDER_LOCK", "TACHI_OPENAI_TRANSPORT", "TACHI_JUDGE", "TACHI_JURY_DEFAULT", "TACHI_CONFIG_FILE",
  "LOCAL_LLM_BASE_URL", "LOCAL_LLM_MODEL", "TACHIBOT_PROFILE", "DISABLE_ALL_TOOLS"];
let saved: Record<string, string | undefined> = {};
beforeEach(() => {
  saved = {};
  for (const k of KEY_ENV) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.TACHI_CONFIG_FILE = "/nonexistent/registry-panel-gate.json";
  jest.resetModules();
});
afterEach(() => {
  for (const k of KEY_ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

const buildRegistry = async (): Promise<string[]> => {
  const { getAllTools } = await import("../../src/tools/registry.js");
  return (await getAllTools()).map((t) => t.name);
};
const GEMINI_ONLY = ["gemini_brainstorm", "gemini_analyze_code", "gemini_analyze_text", "gemini_judge", "gemini_search"];

describe("panel registration", () => {
  test("OpenAI key alone registers the panel tools but not the Gemini tools", async () => {
    process.env.OPENAI_API_KEY = "o";
    const names = await buildRegistry();
    // jury needs 2 participants: OpenAI alone is one juror
    expect(names).toEqual(expect.arrayContaining(["diff_review", "plan_critique"]));
    expect(names).not.toContain("jury");
    for (const g of GEMINI_ONLY) expect(names).not.toContain(g);
  });

  test("OpenAI plus a second juror provider registers the jury too", async () => {
    Object.assign(process.env, { OPENAI_API_KEY: "o", XAI_API_KEY: "x" });
    expect(await buildRegistry()).toEqual(expect.arrayContaining(["jury", "diff_review", "plan_critique"]));
  });

  test("a Gemini key with jurors registers panels and Gemini tools", async () => {
    Object.assign(process.env, { GOOGLE_API_KEY: "g", OPENROUTER_API_KEY: "r" });
    const names = await buildRegistry();
    expect(names).toEqual(expect.arrayContaining(["jury", "diff_review", "plan_critique", ...GEMINI_ONLY]));
  });

  test("no judge-capable key: no panel tools", async () => {
    Object.assign(process.env, { XAI_API_KEY: "x", OPENROUTER_API_KEY: "r" });
    const names = await buildRegistry();
    for (const p of ["jury", "diff_review", "plan_critique"]) expect(names).not.toContain(p);
  });

  test("a judge but no panelist: not registered, and doctor says why", async () => {
    process.env.GOOGLE_API_KEY = "g";
    const names = await buildRegistry();
    expect(names).not.toContain("jury");
    const { doctorTool } = await import("../../src/tools/doctor-tool.js");
    const out = String(await doctorTool.execute({} as any, { log: { info: () => {} } }));
    expect(out).toMatch(/jury not registered: needs 2 participants/);
    expect(out).toMatch(/diff_review not registered: needs 1 participant/);
  });

  test("registration does not depend on the judge role value", async () => {
    Object.assign(process.env, { OPENAI_API_KEY: "o", XAI_API_KEY: "x" });
    const a = (await buildRegistry()).filter((n) => ["jury", "diff_review", "plan_critique"].includes(n)).sort();
    process.env.TACHI_JUDGE = "openai";
    jest.resetModules();
    const b = (await buildRegistry()).filter((n) => ["jury", "diff_review", "plan_critique"].includes(n)).sort();
    expect(b).toEqual(a);
  });
});

describe("provider lock with a usable Azure config", () => {
  const azure = {
    TACHI_PROVIDER_LOCK: "azure", AZURE_OPENAI_ENDPOINT: "https://res.openai.azure.com", AZURE_OPENAI_API_KEY: "az",
  };

  test("registers the review panels (OpenAI panelist and judge run on Azure)", async () => {
    Object.assign(process.env, azure);
    expect(await buildRegistry()).toEqual(expect.arrayContaining(["diff_review", "plan_critique"]));
  });

  test("jury needs a second participant: absent with only the OpenAI juror, doctor says why", async () => {
    Object.assign(process.env, azure);
    expect(await buildRegistry()).not.toContain("jury");
    const { doctorTool } = await import("../../src/tools/doctor-tool.js");
    expect(String(await doctorTool.execute({} as any, { log: { info: () => {} } }))).toMatch(/jury not registered: needs 2 participants/);
  });

  test("a config deployment mapping does not change registration", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tachi-gate-"));
    const file = path.join(dir, "c.json");
    fs.writeFileSync(file, JSON.stringify({ version: 1, azure: { deployments: { "gpt-6.2-astra": "corp" } } }));
    Object.assign(process.env, azure, { TACHI_CONFIG_FILE: file });
    try {
      const names = await buildRegistry();
      expect(names).toEqual(expect.arrayContaining(["diff_review", "plan_critique"]));
      expect(names).not.toContain("jury");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("jury capability is decided over every reachable juror", () => {
  test("lock + Azure + a local model: canRunPanel(jury) is ok and the jury registers", async () => {
    Object.assign(process.env, {
      TACHI_PROVIDER_LOCK: "azure", AZURE_OPENAI_ENDPOINT: "https://res.openai.azure.com", AZURE_OPENAI_API_KEY: "az",
      LOCAL_LLM_BASE_URL: "http://localhost:11434/v1",
    });
    const { canRunPanel } = await import("../../src/config/roles.js");
    expect(canRunPanel("jury").ok).toBe(true);
    expect(await buildRegistry()).toContain("jury");
  });

  test("Gemini + OpenAI + Perplexity keys: ok and registers (default panel has only openai)", async () => {
    Object.assign(process.env, { GOOGLE_API_KEY: "g", OPENAI_API_KEY: "o", PERPLEXITY_API_KEY: "p" });
    const { canRunPanel } = await import("../../src/config/roles.js");
    expect(canRunPanel("jury").ok).toBe(true);
    expect(await buildRegistry()).toContain("jury");
  });

  test("the jury role value does not change registration", async () => {
    Object.assign(process.env, { OPENAI_API_KEY: "o", PERPLEXITY_API_KEY: "p", TACHI_JURY_DEFAULT: "grok,kimi" });
    expect(await buildRegistry()).toContain("jury");
  });

  test("doctor does not report registered panels as hidden", async () => {
    Object.assign(process.env, { OPENAI_API_KEY: "o", PERPLEXITY_API_KEY: "p" });
    const { doctorTool } = await import("../../src/tools/doctor-tool.js");
    const out = String(await doctorTool.execute({} as any, { log: { info: () => {} } }));
    expect(out).not.toMatch(/Panels: \d+ tool\(s\) hidden/);
  });
});
