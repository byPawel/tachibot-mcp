/**
 * doctor's ROLES and WARNINGS sections (D1, D3) and the search role shown truthfully (I6).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { doctorTool } = await import("../../src/tools/doctor-tool.js");
const { buildConfigView, renderConfigScreen } = await import("../../src/cli/config.js");
const { loadUserConfig } = await import("../../src/config/user-config.js");
const { toolRouter, ToolCategory } = await import("../../src/tools/tool-router.js");

const VARS = ["GOOGLE_API_KEY", "GEMINI_API_KEY", "OPENAI_API_KEY", "XAI_API_KEY", "GROK_API_KEY", "PERPLEXITY_API_KEY",
  "OPENROUTER_API_KEY", "TACHI_JUDGE", "TACHI_SEARCH", "DEFAULT_SEARCH_PROVIDER", "TACHI_PROVIDER_LOCK", "TACHI_OPENAI_TRANSPORT",
  "TACHI_CONFIG_FILE", "LOCAL_LLM_BASE_URL", "LOCAL_LLM_MODEL"];
let saved: Record<string, string | undefined>;
let dir: string, file: string;

beforeEach(() => {
  saved = {};
  for (const k of VARS) { saved[k] = process.env[k]; delete process.env[k]; }
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-roles-"));
  file = path.join(dir, "config.json");
  process.env.TACHI_CONFIG_FILE = file;
});
afterEach(() => {
  for (const k of VARS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  fs.rmSync(dir, { recursive: true, force: true });
});

const doctor = async () => String(await doctorTool.execute({} as any, { log: { info: () => {} } }));
const section = (out: string, name: string) => {
  const start = out.indexOf(`\n${name}\n`);
  const rest = out.slice(start + name.length + 2).replace(/^─+\n/, "");
  const end = rest.search(/\n\n[A-Z][A-Z ]+\n─/);
  return end < 0 ? rest : rest.slice(0, end);
};
const rowFor = (text: string, id: string) => text.split("\n").find((l) => l.trim().startsWith(`${id} `)) ?? "";

describe("doctor ROLES", () => {
  test("judge = gemini, no Gemini key, OpenAI key: same preferred, effective and reason as the config screen", async () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, roles: { judge: "gemini" } }));
    process.env.OPENAI_API_KEY = "k";
    const view = buildConfigView({ out: () => {}, file, env: process.env });
    const judge = view.roles.find((r) => r.id === "judge")!;
    expect(judge).toMatchObject({ value: "gemini", source: "config", effective: "openai", reason: "no Gemini key" });

    const line = rowFor(section(await doctor(), "ROLES"), "judge");
    expect(line).toMatch(/judge\s+gemini\s+config\s+openai — no Gemini key/);
  });

  test("doctor does not import the config CLI", () => {
    const src = fs.readFileSync(new URL("../../src/tools/doctor-tool.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/cli\/config/);
  });
});

describe("doctor WARNINGS", () => {
  test("a file corrupted after a good load: last valid config kept, warning shown", async () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, roles: { judge: "openai" } }));
    expect(loadUserConfig(file).config.roles.judge).toBe("openai");
    fs.writeFileSync(file, "{ not json, and longer than before so the cache key changes");
    const out = await doctor();
    expect(rowFor(section(out, "ROLES"), "judge")).toMatch(/judge\s+openai\s+config/);
    expect(section(out, "WARNINGS")).toMatch(/invalid JSON.*keeping the last valid config/);
  });

  test("role and prompt warnings are listed; none prints None.", async () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, roles: { judge: "opanai" }, prompts: { search: "loud" } }));
    const w = section(await doctor(), "WARNINGS");
    expect(w).toContain('config roles.judge: judge must be one of');
    expect(w).toContain('unknown search prompt "loud"');
    fs.writeFileSync(file, JSON.stringify({ version: 1 }));
    expect(section(await doctor(), "WARNINGS").trim()).toBe("None.");
  });
});

describe("search role shown truthfully", () => {
  test("unset: per-tool default with what tachi and scout do, in both views", async () => {
    process.env.XAI_API_KEY = "k";
    process.env.PERPLEXITY_API_KEY = "k";
    const screen = renderConfigScreen(buildConfigView({ out: () => {}, file, env: process.env }));
    expect(screen).toMatch(/search\s+per-tool default\s+default/);
    expect(screen).toContain("tachi: grok → perplexity → gemini; scout: variant default");
    expect(screen).not.toMatch(/search\s+perplexity\s+default/);
    const roles = section(await doctor(), "ROLES");
    expect(rowFor(roles, "search")).toMatch(/search\s+per-tool default\s+default\s+same/);
    expect(roles).toContain("tachi: grok → perplexity → gemini");
  });

  test("set: the value and source are shown as before", () => {
    process.env.XAI_API_KEY = "k";
    const screen = renderConfigScreen(buildConfigView({ out: () => {}, file, env: { ...process.env, TACHI_SEARCH: "grok" } }));
    expect(screen).toMatch(/search\s+grok\s+env/);
    expect(screen).not.toContain("per-tool default");
  });

  test("DEFAULT_SEARCH_PROVIDER=both is skipped by the role without a warning", () => {
    const view = buildConfigView({ out: () => {}, file, env: { PERPLEXITY_API_KEY: "k", DEFAULT_SEARCH_PROVIDER: "both" } });
    expect(view.roles.find((r) => r.id === "search")!.source).toBe("default");
    expect(view.warnings.join("\n")).not.toContain("DEFAULT_SEARCH_PROVIDER");
  });

  test("tool router: role unset keeps the router's priority order (perplexity_ask first)", () => {
    process.env.XAI_API_KEY = "k";
    process.env.PERPLEXITY_API_KEY = "k";
    expect(toolRouter.getBestTool(ToolCategory.SEARCH)?.name).toBe("perplexity_ask");
    process.env.TACHI_SEARCH = "grok";
    expect(toolRouter.getBestTool(ToolCategory.SEARCH)?.name).toBe("grok_search");
  });

  test("the legend says the pin fallback exists for OpenRouter model roles only", () => {
    const screen = renderConfigScreen(buildConfigView({ out: () => {}, file, env: {} }));
    expect(screen).toMatch(/falls back once to the pinned model only for the OpenRouter chat model roles/);
  });
});
