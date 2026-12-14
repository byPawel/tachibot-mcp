/** The direct providers' own model lists: normalisation, refresh, and successor discovery. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { jest } from "@jest/globals";
import {
  nativeCandidateForRole, normalizeGeminiModels, normalizeOpenAIModels, normalizeXaiModels,
  readNativeCatalog, refreshNativeCatalog, type NativeCatalog,
} from "../../src/models/native-catalog.js";
import { ROLES } from "../../src/config/roles.js";
import { normalizeListing, findCandidates } from "../../src/models/catalog.js";

const role = (id: string) => ROLES.find((r) => r.id === id)!;
const now = new Date("2026-12-13T00:00:00Z");
const at = now.toISOString();
const saved = { ...process.env };
afterEach(() => { process.env = { ...saved }; });

describe("normalising each provider's list", () => {
  test("OpenAI: id, created, shutdown date", () => {
    expect(normalizeOpenAIModels({ data: [{ id: "gpt-6.3-astra", created: 5, shutdown_date: null }, { id: "old", created: 1, shutdown_date: 1767225600 }, { nope: 1 }] }))
      .toEqual([{ id: "gpt-6.3-astra", created: 5 }, { id: "old", created: 1, shutdownAt: "2026-01-01T00:00:00.000Z" }]);
  });
  test("Google: strips models/, reads the token limits", () => {
    expect(normalizeGeminiModels({ models: [{ name: "models/gemini-4-carbon", inputTokenLimit: 1048576, outputTokenLimit: 65536 }] }))
      .toEqual([{ id: "gemini-4-carbon", contextLength: 1048576, maxOutput: 65536 }]);
  });
  test("xAI: prices are 1/10000 USD per million tokens", () => {
    expect(normalizeXaiModels({ data: [{ id: "grok-4.3", created: 9, context_length: 1000000, prompt_text_token_price: 12500, completion_text_token_price: 25000 }] }))
      .toEqual([{ id: "grok-4.3", created: 9, contextLength: 1000000, priceIn: 1.25, priceOut: 2.5 }]);
  });
  test("garbage is an empty list", () => {
    for (const f of [normalizeOpenAIModels, normalizeGeminiModels, normalizeXaiModels]) expect(f(null)).toEqual([]);
  });
});

describe("refreshNativeCatalog", () => {
  let dir: string, file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "native-"));
    file = path.join(dir, "provider-models.json");
    for (const k of ["TACHI_PROVIDER_LOCK", "TACHI_OPENAI_TRANSPORT", "GEMINI_API_KEY", "GOOGLE_API_KEY", "XAI_API_KEY", "GROK_API_KEY"]) delete process.env[k];
    process.env.OPENAI_API_KEY = "sk-native-test";
    process.env.XAI_API_KEY = "xai-native-test";
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test("each key goes only to its own provider; a failed provider keeps its cached list", async () => {
    fs.writeFileSync(file, JSON.stringify({ providers: { grok: { fetchedAt: "2026-12-01T00:00:00.000Z", models: [{ id: "grok-4.7" }] } } }));
    const seen: Array<[string, string]> = [];
    const fetchImpl = jest.fn(async (url: any, init?: any) => {
      seen.push([String(url), JSON.stringify(init?.headers)]);
      if (String(url).includes("x.ai")) return { ok: false, status: 503, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ data: [{ id: "gpt-6.3-astra", created: 5 }] }) };
    }) as any;
    const r = await refreshNativeCatalog({ file, fetchImpl, now });
    expect(r.openai).toEqual({ ok: true, count: 1 });
    expect(r.grok).toMatchObject({ ok: false });
    expect(r.gemini).toBeUndefined();
    for (const [url, headers] of seen) {
      expect(headers.includes("sk-native-test")).toBe(url.includes("api.openai.com"));
      expect(headers.includes("xai-native-test")).toBe(url.includes("api.x.ai"));
    }
    const c = readNativeCatalog(file);
    expect(c.providers.openai).toEqual({ fetchedAt: at, models: [{ id: "gpt-6.3-astra", created: 5 }] });
    expect(c.providers.grok?.fetchedAt).toBe("2026-12-01T00:00:00.000Z");
    expect(fs.readFileSync(file, "utf8")).not.toMatch(/native-test/);
  });

  test("nothing is requested under the provider lock, and OpenAI is skipped on Azure", async () => {
    const fetchImpl = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [{ id: "x" }] }) })) as any;
    expect(await refreshNativeCatalog({ file, fetchImpl, env: { ...process.env, TACHI_PROVIDER_LOCK: "azure" } })).toEqual({});
    expect(fetchImpl).not.toHaveBeenCalled();
    const r = await refreshNativeCatalog({ file, fetchImpl, env: { ...process.env, TACHI_OPENAI_TRANSPORT: "azure" } });
    expect(r.openai).toBeUndefined();
  });
});

describe("nativeCandidateForRole", () => {
  const listing = normalizeListing({ data: [
    { id: "openai/gpt-6.3-astra", pricing: { prompt: "0.000008", completion: "0.00004" }, supported_parameters: ["reasoning", "max_tokens"], context_length: 1050000 },
    { id: "openai/gpt-6.4-astra", pricing: { prompt: "0.000009", completion: "0.000045" }, supported_parameters: ["reasoning", "max_tokens"], context_length: 1050000 },
    { id: "google/gemini-4-carbon", created: 1, pricing: { prompt: "0.000004", completion: "0.00002" }, supported_parameters: [] },
    { id: "google/gemini-5-pro", created: 2, pricing: { prompt: "0.000005", completion: "0.000025" }, supported_parameters: [] },
    { id: "~google/gemini-pro-latest", alias_target: { slug: "google/gemini-5-pro" } },
  ] });
  const listed = (id: string) => findCandidates([role(id)], listing)[0] ?? null;

  test("no list cached: nothing can be said", () => {
    expect(nativeCandidateForRole(role("model.grok"), { providers: {} }, listing, null, now)).toMatchObject({ kind: "unknown" });
  });

  test("OpenAI: newest id of the tier by the provider's dates; variants and other tiers ignored; prices from OpenRouter's row", () => {
    const native: NativeCatalog = { providers: { openai: { fetchedAt: at, models: [
      { id: "gpt-6.3-astra", created: 100 }, { id: "gpt-6.4-astra", created: 200 },
      { id: "gpt-6.4-astra-healthcare", created: 300 }, { id: "gpt-6.5-sol", created: 400 },
    ] } } };
    const r = nativeCandidateForRole(role("model.openai_flagship"), native, listing, null, now);
    expect(r).toMatchObject({ kind: "candidate", candidate: { candidate: "gpt-6.4-astra", pinned: role("model.openai_flagship").pinned, priceIn: 9, priceOut: 45, pinnedPriceIn: 8, pinnedPriceOut: 40, missingParams: [] } });
  });

  test("OpenAI: the pin is the newest, or a model past its shutdown date, is no candidate", () => {
    const pin = role("model.openai_flagship").pinned;
    const older = { providers: { openai: { fetchedAt: at, models: [{ id: pin, created: 200 }, { id: "gpt-6-astra", created: 100 }] } } };
    expect(nativeCandidateForRole(role("model.openai_flagship"), older, listing, null, now).kind).toBe("none");
    const dead = { providers: { openai: { fetchedAt: at, models: [{ id: pin, created: 200 }, { id: "gpt-6.9-astra", created: 300, shutdownAt: "2026-12-01T00:00:00Z" }] } } };
    expect(nativeCandidateForRole(role("model.openai_flagship"), dead, listing, null, now).kind).toBe("none");
  });

  test("xAI: the provider's own prices and context are used", () => {
    const pin = role("model.grok").pinned;
    const native: NativeCatalog = { providers: { grok: { fetchedAt: at, models: [
      { id: pin, created: 100, contextLength: 500000, priceIn: 2, priceOut: 6 },
      { id: "grok-4.8", created: 200, contextLength: 600000, priceIn: 2.5, priceOut: 7 },
      { id: "grok-imagine-image-2.0", created: 900 },
    ] } } };
    expect(nativeCandidateForRole(role("model.grok"), native, [], null, now)).toMatchObject({
      kind: "candidate", candidate: { candidate: "grok-4.8", priceIn: 2.5, priceOut: 7, pinnedPriceIn: 2, pinnedPriceOut: 6, contextLength: 600000, pinnedContextLength: 500000 },
    });
  });

  test("Gemini: the rolling alias target counts only when Google's own list has it; limits come from Google", () => {
    const pin = role("model.gemini_pro").pinned;
    const without: NativeCatalog = { providers: { gemini: { fetchedAt: at, models: [{ id: pin, contextLength: 1048576, maxOutput: 65536 }] } } };
    expect(nativeCandidateForRole(role("model.gemini_pro"), without, listing, listed("model.gemini_pro"), now).kind).toBe("none");
    const withIt: NativeCatalog = { providers: { gemini: { fetchedAt: at, models: [...without.providers.gemini!.models, { id: "gemini-5-pro", contextLength: 2097152, maxOutput: 65536 }] } } };
    expect(nativeCandidateForRole(role("model.gemini_pro"), withIt, listing, listed("model.gemini_pro"), now)).toMatchObject({
      kind: "candidate", candidate: { candidate: "gemini-5-pro", contextLength: 2097152, pinnedContextLength: 1048576, priceIn: 5, pinnedPriceIn: 4 },
    });
  });
});

test("a mistyped Azure transport value keeps the OpenAI key away from api.openai.com", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "native-typo-"));
  const fetchImpl = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [{ id: "x" }] }) })) as any;
  const env = { OPENAI_API_KEY: "sk-native-test", TACHI_OPENAI_TRANSPORT: "azuer" } as NodeJS.ProcessEnv;
  const r = await refreshNativeCatalog({ file: path.join(dir, "p.json"), fetchImpl, env });
  expect(r.openai).toBeUndefined();
  for (const c of fetchImpl.mock.calls) expect(String(c[0])).not.toContain("api.openai.com");
  fs.rmSync(dir, { recursive: true, force: true });
});
