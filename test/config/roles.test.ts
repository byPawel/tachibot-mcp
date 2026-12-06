import fs from "node:fs";
import path from "node:path";
import { EMPTY_USER_CONFIG, type UserConfig } from "../../src/config/user-config.js";
import {
  ROLES,
  canRunPanel,
  detectKeys,
  resolveEffective,
  resolveRole,
  roleForPinnedModel,
  selectSearchProvider,
  validateRoleValue,
  type KeySet,
} from "../../src/config/roles.js";
import { PINS } from "../../src/config/model-pins.js";
import { GEMINI_PRO_DEFAULT, OPENAI_MODELS, GROK_MODELS, JEV_MODELS } from "../../src/config/model-constants.js";
import { OpenRouterModel } from "../../src/tools/openrouter-tools.js";
import { PROVIDER_GROUPS } from "../../src/tools/provider-catalog.js";

const cfg = (roles: Record<string, string>): UserConfig => ({ ...EMPTY_USER_CONFIG, roles });
const keys = (k: Partial<KeySet> = {}): KeySet => ({
  gemini: false, openai: false, grok: false, perplexity: false, openrouter: false, ...k,
});

describe("resolveRole", () => {
  test("default when nothing is set", () => {
    expect(resolveRole("judge", {}, cfg({}))).toMatchObject({ value: "gemini", source: "default" });
  });
  test("config beats default", () => {
    expect(resolveRole("judge", {}, cfg({ judge: "openai" }))).toMatchObject({ value: "openai", source: "config" });
  });
  test("env beats config", () => {
    expect(resolveRole("judge", { TACHI_JUDGE: "gemini" }, cfg({ judge: "openai" }))).toMatchObject({ value: "gemini", source: "env" });
  });
  test("legacy env name still works for search", () => {
    expect(resolveRole("search", { DEFAULT_SEARCH_PROVIDER: "grok" }, cfg({})).value).toBe("grok");
  });
  test("invalid env value falls through to config with a warning", () => {
    const r = resolveRole("judge", { TACHI_JUDGE: "claude" }, cfg({ judge: "openai" }));
    expect(r).toMatchObject({ value: "openai", source: "config" });
    expect(r.warnings[0]).toContain("TACHI_JUDGE");
  });
  test("list role drops duplicates and rejects unknown jurors", () => {
    expect(resolveRole("jury", {}, cfg({ jury: "grok, kimi,grok" })).value).toBe("grok,kimi");
    expect(validateRoleValue("jury", "grok,ernie")).toContain("ernie");
  });
  test("rolling alias is rejected as a model id", () => {
    expect(validateRoleValue("model.kimi", "~moonshotai/kimi-latest")).not.toBeNull();
    expect(validateRoleValue("model.kimi", "moonshotai/kimi-k3.1-pro")).toBeNull();
  });
  test("unknown role id resolves to an empty default instead of throwing", () => {
    expect(resolveRole("nope", {}, cfg({}))).toMatchObject({ value: "", source: "default" });
  });
  test("pinned strings match the OpenRouter enum", () => {
    expect(roleForPinnedModel(OpenRouterModel.KIMI_K3)?.id).toBe("model.kimi");
    expect(roleForPinnedModel(OpenRouterModel.GLM_5_3)?.id).toBe("model.glm");
    expect(roleForPinnedModel("qwen/qwen3-coder")).toBeUndefined();
  });
  test("a watch-only role cannot be set and ignores config", () => {
    expect(validateRoleValue("model.grok", "grok-5")).not.toBeNull();
    expect(resolveRole("model.grok", {}, cfg({ "model.grok": "grok-5" }))).toMatchObject({ source: "default" });
  });
  test("every usedBy entry is a registered tool name", () => {
    const known = new Set(PROVIDER_GROUPS.flatMap((g) => g.tools).concat(["tachi", "scout", "planner_maker"]));
    for (const r of ROLES) for (const t of r.usedBy) expect(known.has(t)).toBe(true);
  });
});

describe("pins", () => {
  test("model-pins equals the literals in model-constants and the OpenRouter enum", () => {
    expect(PINS.geminiPro).toBe(GEMINI_PRO_DEFAULT);
    expect(PINS.juryOpenai).toBe(OPENAI_MODELS.SOL);
    expect(PINS.openaiFlagship).toBe(OPENAI_MODELS.THINKING);
    expect(PINS.grok).toBe(GROK_MODELS._4_7);
    expect(PINS.jev).toBe(JEV_MODELS.JEV_1_13);
    expect(PINS.kimi).toBe(OpenRouterModel.KIMI_K3);
    expect(PINS.deepseek).toBe(OpenRouterModel.DEEPSEEK_V4_PRO);
    expect(PINS.glm).toBe(OpenRouterModel.GLM_5_3);
    expect(PINS.minimax).toBe(OpenRouterModel.MINIMAX_M3);
    expect(PINS.stepfun).toBe(OpenRouterModel.STEPFUN_5_PREVIEW);
    expect(PINS.qwenMax).toBe(OpenRouterModel.QWEN3_8_MAX);
    expect(PINS.qwenCoder).toBe(OpenRouterModel.QWEN3_CODER_NEXT);
  });
  test("roles.ts and model-pins.ts do not import model-constants or openrouter-tools", () => {
    const read = (f: string) =>
      fs.readFileSync(path.join(process.cwd(), "src/config", f), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
    const specifiers = (src: string) => [...src.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1]);
    const roles = specifiers(read("roles.ts"));
    expect(roles.length).toBeGreaterThan(0);
    for (const spec of roles) expect(spec).not.toMatch(/model-constants|openrouter-tools/);
    expect(specifiers(read("model-pins.ts"))).toEqual([]);
  });
  test("every model role carries discovery data", () => {
    for (const r of ROLES.filter((x) => x.kind === "model")) {
      expect(Boolean(r.alias || r.family)).toBe(true);
    }
  });
});

describe("resolveEffective", () => {
  test("judge gemini without a Gemini key falls to OpenAI", () => {
    expect(resolveEffective("judge", keys({ openai: true }), {}, cfg({}))).toEqual({
      preferred: "gemini", source: "default", effective: "openai", reason: "no Gemini key",
    });
  });
  test("judge openai without an OpenAI key falls to Gemini", () => {
    const r = resolveEffective("judge", keys({ gemini: true }), {}, cfg({ judge: "openai" }));
    expect(r).toMatchObject({ preferred: "openai", source: "config", effective: "gemini", reason: "no OpenAI key" });
  });
  test("judge with neither key is null", () => {
    expect(resolveEffective("judge", keys(), {}, cfg({})).effective).toBeNull();
  });
  test("judge with its key present has no reason", () => {
    const r = resolveEffective("judge", keys({ gemini: true, openai: true }), {}, cfg({}));
    expect(r.effective).toBe("gemini");
    expect(r.reason).toBeUndefined();
  });
  test("search falls back in order perplexity, grok, openai, gemini", () => {
    const c = cfg({ search: "gemini" });
    expect(resolveEffective("search", keys({ grok: true, openai: true }), {}, c).effective).toBe("grok");
    expect(resolveEffective("search", keys({ openai: true }), {}, c).effective).toBe("openai");
    expect(resolveEffective("search", keys({ perplexity: true, grok: true }), {}, c)).toMatchObject({ effective: "perplexity", reason: "no Gemini key" });
    expect(resolveEffective("search", keys(), {}, c).effective).toBeNull();
  });
  test("search uses the preferred provider when its key is present", () => {
    expect(resolveEffective("search", keys({ perplexity: true, grok: true }), {}, cfg({})).effective).toBe("perplexity");
  });
  test("jury drops jurors whose provider is unavailable", () => {
    const r = resolveEffective("jury", keys({ grok: true, openai: true }), {}, cfg({}));
    expect(r.preferred).toBe("grok,deepseek,kimi,openai");
    expect(r.effective).toBe("grok,openai");
    expect(r.reason).toContain("deepseek");
    expect(r.reason).toContain("kimi");
  });
  test("jury with nothing reachable is null", () => {
    expect(resolveEffective("jury", keys(), {}, cfg({})).effective).toBeNull();
  });
  test("model role is null without its provider", () => {
    expect(resolveEffective("model.kimi", keys(), {}, cfg({})).effective).toBeNull();
    expect(resolveEffective("model.kimi", keys({ openrouter: true }), {}, cfg({})).effective).toBe(PINS.kimi);
  });
  test("search under the lock: openai needs AZURE_ALLOW_WEB_SEARCH=1", () => {
    const k = keys({ openai: true, locked: true });
    const c = cfg({ search: "openai" });
    expect(resolveEffective("search", k, {}, c)).toMatchObject({ effective: null });
    expect(resolveEffective("search", k, {}, cfg({})).effective).toBeNull();
    const denied = resolveEffective("search", k, {}, c);
    expect(denied.reason).toBe("web search not allowed under lock");
    expect(resolveEffective("search", k, { AZURE_ALLOW_WEB_SEARCH: "1" }, c)).toMatchObject({ effective: "openai" });
    expect(resolveEffective("search", k, { AZURE_ALLOW_WEB_SEARCH: "1" }, cfg({})).effective).toBe("openai");
  });
  test("lock: only OpenAI and local are reachable", () => {
    const k = keys({ openai: true, gemini: true, locked: true });
    expect(resolveEffective("judge", k, {}, cfg({})).effective).toBe("openai");
    expect(resolveEffective("model.gemini_pro", k, {}, cfg({})).effective).toBeNull();
  });
});

describe("selectSearchProvider", () => {
  test("preferred keeps its source, fallback is labeled", () => {
    expect(selectSearchProvider({}, cfg({ search: "grok" }), keys({ grok: true }))).toEqual({ provider: "grok", source: "config" });
    expect(selectSearchProvider({}, cfg({}), keys({ openai: true }))).toEqual({ provider: "openai", source: "fallback" });
    expect(selectSearchProvider({}, cfg({}), keys())).toEqual({ provider: null, source: "fallback" });
  });
});

describe("canRunPanel", () => {
  test("jury with one participant is not ok", () => {
    const r = canRunPanel("jury", keys({ openai: true, gemini: true }), {}, cfg({}));
    expect(r).toMatchObject({ ok: false, reason: "needs 2 participants", participants: ["openai"] });
  });
  test("jury with two participants and a judge is ok", () => {
    const r = canRunPanel("jury", keys({ openai: true, grok: true, gemini: true }), {}, cfg({}));
    expect(r).toMatchObject({ ok: true, participants: ["grok", "openai"], judge: "gemini" });
  });
  test("no judge is not ok", () => {
    const r = canRunPanel("diff_review", keys({ openrouter: true }), {}, cfg({}));
    expect(r).toMatchObject({ ok: false, reason: "no judge available", judge: null });
  });
  test("review panels list their keyed panelists", () => {
    const k = keys({ openrouter: true, grok: true, openai: true, gemini: true });
    expect(canRunPanel("diff_review", k, {}, cfg({})).participants).toEqual(["kimi", "deepseek", "gpt"]);
    expect(canRunPanel("plan_critique", k, {}, cfg({})).participants).toEqual(["deepseek", "grok", "gpt"]);
  });
  test("lock with OpenAI and local: jury ok, judge openai", () => {
    const r = canRunPanel("jury", keys({ openai: true, local: true, locked: true, openrouter: true }), {}, cfg({ jury: "grok,openai,local" }));
    expect(r).toMatchObject({ ok: true, participants: ["openai", "local"], judge: "openai" });
  });
  test("lock with OpenAI only: jury not ok, diff_review ok", () => {
    const k = keys({ openai: true, locked: true });
    expect(canRunPanel("jury", k, {}, cfg({ jury: "openai,local" }))).toMatchObject({ ok: false, reason: "needs 2 participants" });
    expect(canRunPanel("diff_review", k, {}, cfg({}))).toMatchObject({ ok: true, participants: ["gpt"], judge: "openai" });
  });
});

describe("detectKeys", () => {
  test("matches the has*ApiKey helpers for the same env", async () => {
    const api = await import("../../src/utils/api-keys.js");
    const envs: NodeJS.ProcessEnv[] = [
      {},
      { GEMINI_API_KEY: "a", GROK_API_KEY: "b", PERPLEXITY_API_KEY: "c", OPENROUTER_API_KEY: "d", OPENAI_API_KEY: "e", LOCAL_LLM_MODEL: "m" },
      { TACHI_OPENAI_TRANSPORT: "azure", OPENAI_API_KEY: "e" },
      { TACHI_PROVIDER_LOCK: "azure", GOOGLE_API_KEY: "a", AZURE_OPENAI_ENDPOINT: "https://r.openai.azure.com", AZURE_OPENAI_API_KEY: "z" },
    ];
    for (const env of envs) {
      expect(detectKeys(env)).toEqual({
        gemini: api.hasGeminiApiKey(env), openai: api.hasOpenAIApiKey(env), grok: api.hasGrokApiKey(env),
        perplexity: api.hasPerplexityApiKey(env), openrouter: api.hasOpenRouterApiKey(env),
        local: api.hasLocalLLM(env), locked: api.isProviderLocked(env),
      });
    }
  });
  test("derives availability from an injected env", () => {
    expect(detectKeys({ GOOGLE_API_KEY: "x", XAI_API_KEY: "y" })).toMatchObject({ gemini: true, grok: true, openai: false, openrouter: false, locked: false });
  });
  test("lock hides non-Azure providers", () => {
    const k = detectKeys({
      TACHI_PROVIDER_LOCK: "azure", GOOGLE_API_KEY: "x", OPENROUTER_API_KEY: "y",
      AZURE_OPENAI_ENDPOINT: "https://r.openai.azure.com", AZURE_OPENAI_API_KEY: "z",
    });
    expect(k).toMatchObject({ gemini: false, openrouter: false, openai: true, locked: true });
  });
});

describe("list roles are case-folded", () => {
  test("TACHI_JURY_DEFAULT=Grok,Kimi works", () => {
    expect(resolveRole("jury", { TACHI_JURY_DEFAULT: "Grok,Kimi" }, cfg({}))).toMatchObject({ value: "grok,kimi", source: "env", warnings: [] });
    expect(resolveRole("jury", {}, cfg({ jury: "DeepSeek,HERMES" }))).toMatchObject({ value: "deepseek,local", source: "config" });
  });
});

describe("local juror under the lock (M4)", () => {
  const lock = { TACHI_PROVIDER_LOCK: "azure", AZURE_OPENAI_ENDPOINT: "https://r.openai.azure.com", AZURE_OPENAI_API_KEY: "z" };
  test("counts only when LOCAL_LLM_BASE_URL is loopback (or unset: the Ollama default)", () => {
    expect(detectKeys({ ...lock, LOCAL_LLM_BASE_URL: "http://127.0.0.1:1234/v1" }).local).toBe(true);
    expect(detectKeys({ ...lock, LOCAL_LLM_MODEL: "hermes3" }).local).toBe(true);
    expect(detectKeys({ ...lock, LOCAL_LLM_BASE_URL: "https://gpu.example.com/v1" }).local).toBe(false);
    expect(canRunPanel("jury", detectKeys({ ...lock, LOCAL_LLM_BASE_URL: "https://gpu.example.com/v1" }), lock).ok).toBe(false);
  });
  test("unlocked, a remote local server still counts", () => {
    expect(detectKeys({ LOCAL_LLM_BASE_URL: "https://gpu.example.com/v1" }).local).toBe(true);
  });
});
