/**
 * The `search` role reaches every call site through one selector: the tool router, Scout
 * and tachi's research mode.
 */
import { jest } from "@jest/globals";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PERPLEXITY_MODULE = new URL("../../src/tools/perplexity-tools.ts", import.meta.url).pathname;
const GROK_ENHANCED_MODULE = new URL("../../src/tools/grok-enhanced.ts", import.meta.url).pathname;
const GEMINI_MODULE = new URL("../../src/tools/gemini-tools.ts", import.meta.url).pathname;
const realPerplexity = await import("../../src/tools/perplexity-tools.js");
const realGrokEnhanced = await import("../../src/tools/grok-enhanced.js");
const realGemini = await import("../../src/tools/gemini-tools.js");
const mockPerplexity = jest.fn<(...a: any[]) => Promise<string>>();
const mockGrok = jest.fn<(...a: any[]) => Promise<{ content: string }>>();
const mockGemini = jest.fn<(...a: any[]) => Promise<string>>();
jest.unstable_mockModule(PERPLEXITY_MODULE, () => ({ ...realPerplexity, callPerplexity: mockPerplexity }));
jest.unstable_mockModule(GROK_ENHANCED_MODULE, () => ({ ...realGrokEnhanced, callGrokEnhanced: mockGrok }));
jest.unstable_mockModule(GEMINI_MODULE, () => ({ ...realGemini, callGemini: mockGemini }));

const { toolRouter, ToolCategory } = await import("../../src/tools/tool-router.js");
const searchToolNames = () => toolRouter.getToolNames(ToolCategory.SEARCH);
const { selectSearchProvider, searchProviderChain } = await import("../../src/config/roles.js");
const { EMPTY_USER_CONFIG } = await import("../../src/config/user-config.js");
const { saveUserConfig } = await import("../helpers/write-config.js");
const { resolveScoutProvider, scoutProviderWithKeys } = await import("../../src/modes/scout.js");
const { openaiSearchTool } = await import("../../src/tools/openai-tools.js");
const { getTachiTools } = await import("../../src/tools/tachi-tool.js");

const KEY_ENV = ["PERPLEXITY_API_KEY", "XAI_API_KEY", "GROK_API_KEY", "OPENAI_API_KEY", "GOOGLE_API_KEY", "GEMINI_API_KEY",
  "OPENROUTER_API_KEY", "TACHI_SEARCH", "DEFAULT_SEARCH_PROVIDER", "TACHI_PROVIDER_LOCK", "TACHI_OPENAI_TRANSPORT", "TACHI_CONFIG_FILE", "AZURE_OPENAI_ENDPOINT", "AZURE_OPENAI_API_KEY", "AZURE_ALLOW_WEB_SEARCH"];
const KEYMAP = { perplexity: "PERPLEXITY_API_KEY", grok: "XAI_API_KEY", openai: "OPENAI_API_KEY", gemini: "GOOGLE_API_KEY" } as const;
let saved: Record<string, string | undefined> = {};
let dir: string;
let file: string;
const setKeys = (k: Partial<Record<keyof typeof KEYMAP, boolean>>) => {
  for (const [name, on] of Object.entries(k)) if (on) process.env[KEYMAP[name as keyof typeof KEYMAP]] = "k";
};
beforeEach(() => {
  saved = {};
  for (const k of KEY_ENV) { saved[k] = process.env[k]; delete process.env[k]; }
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "search-role-"));
  file = path.join(dir, "config.json");
  process.env.TACHI_CONFIG_FILE = file;
});
afterEach(() => {
  for (const k of KEY_ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("tool router SEARCH", () => {
  test("dispatches to the preferred provider", () => {
    setKeys({ grok: true, perplexity: true });
    process.env.TACHI_SEARCH = "grok";
    expect(toolRouter.getBestTool(ToolCategory.SEARCH)?.name).toBe("grok_search");
  });
  test("a preferred provider without a key falls to the next available one", () => {
    setKeys({ perplexity: true });
    process.env.TACHI_SEARCH = "grok";
    expect(selectSearchProvider().provider).toBe("perplexity");
    expect(toolRouter.getBestTool(ToolCategory.SEARCH)?.name).toBe("perplexity_ask");
  });
  test("openai and gemini are selectable search providers", () => {
    setKeys({ openai: true });
    process.env.TACHI_SEARCH = "openai";
    expect(toolRouter.getBestTool(ToolCategory.SEARCH)?.name).toBe("openai_search");
    delete process.env.OPENAI_API_KEY;
    setKeys({ gemini: true });
    process.env.TACHI_SEARCH = "gemini";
    expect(toolRouter.getBestTool(ToolCategory.SEARCH)?.name).toBe("gemini_search");
  });
  test("a caller's own preference still wins", () => {
    setKeys({ grok: true, perplexity: true });
    process.env.TACHI_SEARCH = "grok";
    expect(toolRouter.getBestTool(ToolCategory.SEARCH, "perplexity")?.name).toBe("perplexity_ask");
  });
  test("openai_search is not offered under the lock without web search opt-in", () => {
    Object.assign(process.env, { TACHI_PROVIDER_LOCK: "azure", AZURE_OPENAI_ENDPOINT: "https://r.openai.azure.com", AZURE_OPENAI_API_KEY: "az" });
    expect(toolRouter.getBestTool(ToolCategory.SEARCH)).toBeNull();
    process.env.AZURE_ALLOW_WEB_SEARCH = "1";
    expect(toolRouter.getBestTool(ToolCategory.SEARCH)?.name).toBe("openai_search");
    delete process.env.AZURE_ALLOW_WEB_SEARCH;
  });
  test("router no longer offers the unregistered perplexity_research", () => {
    expect(searchToolNames()).not.toContain("perplexity_research");
    expect(searchToolNames()).toEqual(expect.arrayContaining(["perplexity_ask", "grok_search", "openai_search", "gemini_search"]));
  });
  test("a config edit changes dispatch without a restart", () => {
    setKeys({ grok: true, perplexity: true });
    saveUserConfig({ ...EMPTY_USER_CONFIG, roles: { search: "grok" } }, file);
    expect(toolRouter.getBestTool(ToolCategory.SEARCH)?.name).toBe("grok_search");
    saveUserConfig({ ...EMPTY_USER_CONFIG, roles: { search: "perplexity" } }, file);
    expect(toolRouter.getBestTool(ToolCategory.SEARCH)?.name).toBe("perplexity_ask");
  });
  test("chain: selected first, then the rest in fallback order", () => {
    setKeys({ grok: true, perplexity: true, gemini: true });
    process.env.TACHI_SEARCH = "gemini";
    expect(searchProviderChain()).toEqual(["gemini", "perplexity", "grok"]);
  });
});

describe("scout provider", () => {
  test("an explicit option beats the role, the role beats the variant default", () => {
    process.env.TACHI_SEARCH = "grok";
    expect(resolveScoutProvider({ searchProvider: "perplexity" }, "perplexity")).toBe("perplexity");
    expect(resolveScoutProvider({}, "perplexity")).toBe("grok");
    delete process.env.TACHI_SEARCH;
    expect(resolveScoutProvider({}, "perplexity")).toBe("perplexity");
    expect(resolveScoutProvider({}, "grok")).toBe("grok");
  });
  test("legacy DEFAULT_SEARCH_PROVIDER=both beats the role", () => {
    process.env.DEFAULT_SEARCH_PROVIDER = "both";
    process.env.TACHI_SEARCH = "grok";
    expect(resolveScoutProvider({}, "perplexity")).toBe("both");
  });
  test("a config-set role applies and is read per call", () => {
    saveUserConfig({ ...EMPTY_USER_CONFIG, roles: { search: "grok" } }, file);
    expect(resolveScoutProvider({}, "perplexity")).toBe("grok");
    saveUserConfig({ ...EMPTY_USER_CONFIG, roles: { search: "perplexity" } }, file);
    expect(resolveScoutProvider({}, "grok")).toBe("perplexity");
  });
  test("openai/gemini role values are skipped for Scout", () => {
    process.env.TACHI_SEARCH = "openai";
    expect(resolveScoutProvider({}, "grok")).toBe("grok");
    process.env.TACHI_SEARCH = "gemini";
    expect(resolveScoutProvider({}, undefined)).toBe("perplexity");
  });
  test("a missing key switches to the other provider when its key is present", () => {
    expect(scoutProviderWithKeys("grok", { perplexity: true, grok: false })).toBe("perplexity");
    expect(scoutProviderWithKeys("perplexity", { perplexity: false, grok: true })).toBe("grok");
    expect(scoutProviderWithKeys("perplexity", { perplexity: false, grok: false })).toBe("perplexity");
    expect(scoutProviderWithKeys("both", { perplexity: false, grok: true })).toBe("both");
  });
});

describe("tachi research mode", () => {
  const ctx = { log: { info: () => {}, error: () => {} }, reportProgress: async () => {} } as any;
  const research = async () => String(await getTachiTools()[0].execute({ query: "what is x", mode: "research" }, ctx));
  let openaiExec: any;
  beforeEach(() => {
    mockPerplexity.mockReset();
    mockGrok.mockReset();
    mockGemini.mockReset();
    openaiExec = (openaiSearchTool as any).execute;
    (openaiSearchTool as any).execute = jest.fn(async () => "openai answer");
  });
  afterEach(() => { (openaiSearchTool as any).execute = openaiExec; });

  test("tries the role's provider first", async () => {
    setKeys({ grok: true, perplexity: true });
    process.env.TACHI_SEARCH = "perplexity";
    mockPerplexity.mockResolvedValue("perplexity answer");
    expect(await research()).toContain("perplexity answer");
    expect(mockGrok).not.toHaveBeenCalled();
  });
  test("advances on a thrown error", async () => {
    setKeys({ grok: true, perplexity: true });
    process.env.TACHI_SEARCH = "grok";
    mockGrok.mockRejectedValue(new Error("boom"));
    mockPerplexity.mockResolvedValue("perplexity answer");
    expect(await research()).toContain("perplexity answer");
  });
  test("advances on a returned provider-failure string", async () => {
    setKeys({ grok: true, perplexity: true, openai: true });
    process.env.TACHI_SEARCH = "perplexity";
    mockPerplexity.mockResolvedValue("[Perplexity error: 503]");
    mockGrok.mockResolvedValue({ content: "grok answer" });
    const out = await research();
    expect(out).toContain("grok answer");
    expect(out).not.toContain("Perplexity error");
  });
  test("openai and gemini are reachable through the chain", async () => {
    setKeys({ openai: true });
    process.env.TACHI_SEARCH = "openai";
    expect(await research()).toContain("openai answer");
    delete process.env.OPENAI_API_KEY;
    setKeys({ gemini: true });
    process.env.TACHI_SEARCH = "gemini";
    mockGemini.mockResolvedValue("gemini answer");
    expect(await research()).toContain("gemini answer");
  });
  test("role unset: the base order, Grok first, then Perplexity, then Gemini", async () => {
    setKeys({ grok: true, perplexity: true, gemini: true });
    mockGrok.mockResolvedValue({ content: "grok answer" });
    expect(await research()).toContain("grok answer");
    expect(mockPerplexity).not.toHaveBeenCalled();
    mockGrok.mockRejectedValue(new Error("x"));
    mockPerplexity.mockRejectedValue(new Error("y"));
    mockGemini.mockResolvedValue("gemini answer");
    expect(await research()).toContain("gemini answer");
  });
  test("role unset: openai is never in the default chain", async () => {
    setKeys({ openai: true });
    expect(await research()).toMatch(/No search provider configured/);
  });
  test("TACHI_SEARCH=perplexity puts Perplexity first even with Grok present", async () => {
    setKeys({ grok: true, perplexity: true });
    process.env.TACHI_SEARCH = "perplexity";
    mockPerplexity.mockResolvedValue("perplexity answer");
    expect(await research()).toContain("perplexity answer");
    expect(mockGrok).not.toHaveBeenCalled();
  });
  describe("a set search role that swaps provider", () => {
    const savedFallback = process.env.TACHI_MODEL_FALLBACK;
    afterEach(() => { if (savedFallback === undefined) delete process.env.TACHI_MODEL_FALLBACK; else process.env.TACHI_MODEL_FALLBACK = savedFallback; });

    test("an answer from a later provider starts with the degraded banner", async () => {
      setKeys({ grok: true, perplexity: true });
      process.env.TACHI_SEARCH = "perplexity";
      mockPerplexity.mockResolvedValue("[Perplexity error: 503 overloaded]");
      mockGrok.mockResolvedValue({ content: "grok answer" });
      const out = await research();
      expect(out).toMatch(/\[degraded: perplexity unavailable — [^\]]+; answered by grok\]/);
      expect(out).toContain("grok answer");
    });
    test("TACHI_MODEL_FALLBACK=off stops after the first provider", async () => {
      setKeys({ grok: true, perplexity: true });
      process.env.TACHI_SEARCH = "perplexity";
      process.env.TACHI_MODEL_FALLBACK = "off";
      mockPerplexity.mockRejectedValue(new Error("boom"));
      mockGrok.mockResolvedValue({ content: "grok answer" });
      const out = await research();
      expect(mockGrok).not.toHaveBeenCalled();
      expect(out).toContain("perplexity search failed: boom");
    });
    test("a billing failure never advances", async () => {
      setKeys({ grok: true, perplexity: true });
      process.env.TACHI_SEARCH = "perplexity";
      mockPerplexity.mockResolvedValue("[Perplexity error: insufficient_quota]");
      mockGrok.mockResolvedValue({ content: "grok answer" });
      const out = await research();
      expect(mockGrok).not.toHaveBeenCalled();
      expect(out).toContain("insufficient_quota");
    });
    test("role unset: the default chain advances without a banner (unchanged)", async () => {
      setKeys({ grok: true, perplexity: true });
      process.env.TACHI_MODEL_FALLBACK = "off";
      mockGrok.mockRejectedValue(new Error("x"));
      mockPerplexity.mockResolvedValue("perplexity answer");
      const out = await research();
      expect(out).toContain("perplexity answer");
      expect(out).not.toContain("[degraded:");
    });
  });
  test("lock on, role unset: the message says what helps under the lock", async () => {
    Object.assign(process.env, { TACHI_PROVIDER_LOCK: "azure", AZURE_OPENAI_ENDPOINT: "https://r.openai.azure.com", AZURE_OPENAI_API_KEY: "az" });
    const out = await research();
    expect(out).toContain("roles.search=openai");
    expect(out).toContain("AZURE_ALLOW_WEB_SEARCH=1");
    expect(out).not.toContain("PERPLEXITY_API_KEY");
  });
  test("no search provider configured returns the message without a call", async () => {
    expect(await research()).toMatch(/No search provider configured/);
    expect(mockGrok).not.toHaveBeenCalled();
    expect(mockPerplexity).not.toHaveBeenCalled();
  });
});
