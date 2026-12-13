/**
 * Each direct provider's own model list: OpenAI `/v1/models`, Google `/v1beta/models`,
 * xAI `/v1/models`. This is what the user's key can actually call, so a successor for a
 * direct-provider role is discovered here and not in OpenRouter's listing.
 *
 * What each list carries (measured 2026-12-13):
 *   OpenAI  id, created, shutdown_date            — no prices, no limits
 *   Google  name, inputTokenLimit, outputTokenLimit — no prices, no dates
 *   xAI     id, created, context_length, prices   — prices in 1/10000 USD per million tokens
 * Prices OpenAI and Google do not publish through their API are read from OpenRouter's listing
 * of the same model (`openai/<id>`, `google/<id>`).
 *
 * The requests carry the provider's own key and nothing else. Never made under the provider lock.
 *
 * Import rule: types only from roles.ts (roles.ts imports auto-state.ts, which imports this).
 */

import fs from "node:fs";
import path from "node:path";
import type { RoleDef } from "../config/roles.js";
import { getCacheDir } from "../utils/paths.js";
import { getGeminiApiKey, getGrokApiKey, isAzureOpenAIRequested, isAzureOpenAISelected, isProviderLocked } from "../utils/api-keys.js";
import type { CatalogModel, RoleCandidate } from "./catalog.js";

export type NativeProvider = "openai" | "gemini" | "grok";
export const NATIVE_PROVIDERS: readonly NativeProvider[] = ["openai", "gemini", "grok"];

export interface NativeModel {
  id: string;
  /** Unix seconds. */
  created?: number;
  /** ISO date the provider retires the model, when it says so. */
  shutdownAt?: string;
  contextLength?: number;
  maxOutput?: number;
  /** $ per million tokens */
  priceIn?: number;
  priceOut?: number;
}

export interface NativeCatalog {
  /** Per provider: when its list was fetched, and the list. A provider without a key is absent. */
  providers: Partial<Record<NativeProvider, { fetchedAt: string; models: NativeModel[] }>>;
}

export const NATIVE_CACHE_MAX_AGE_HOURS = 24;

export function getNativeCatalogPath(): string {
  return path.join(getCacheDir(), "provider-models.json");
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
const pos = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);

export function normalizeOpenAIModels(raw: unknown): NativeModel[] {
  const data = (raw as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return [];
  const out: NativeModel[] = [];
  for (const r of data as any[]) {
    const id = str(r?.id);
    if (!id) continue;
    const shutdown = typeof r.shutdown_date === "number" ? new Date(r.shutdown_date * 1000).toISOString() : str(r.shutdown_date);
    out.push({ id, created: pos(r.created), ...(shutdown ? { shutdownAt: shutdown } : {}) });
  }
  return out;
}

export function normalizeGeminiModels(raw: unknown): NativeModel[] {
  const data = (raw as { models?: unknown } | null)?.models;
  if (!Array.isArray(data)) return [];
  const out: NativeModel[] = [];
  for (const r of data as any[]) {
    const name = str(r?.name);
    if (!name) continue;
    out.push({ id: name.replace(/^models\//, ""), contextLength: pos(r.inputTokenLimit), maxOutput: pos(r.outputTokenLimit) });
  }
  return out;
}

/** xAI prices are integers in 1/10000 USD per million tokens (12500 = $1.25 per million). */
const xaiPrice = (v: unknown): number | undefined => {
  const n = num(v);
  return n === undefined ? undefined : Math.round(n) / 10000;
};

export function normalizeXaiModels(raw: unknown): NativeModel[] {
  const data = (raw as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return [];
  const out: NativeModel[] = [];
  for (const r of data as any[]) {
    const id = str(r?.id);
    if (!id) continue;
    out.push({
      id,
      created: pos(r.created),
      contextLength: pos(r.context_length),
      priceIn: xaiPrice(r.prompt_text_token_price),
      priceOut: xaiPrice(r.completion_text_token_price),
    });
  }
  return out;
}

interface Memo { key: string; value: NativeCatalog }
const memo = new Map<string, Memo>();

export function readNativeCatalog(file: string = getNativeCatalogPath()): NativeCatalog {
  let key: string;
  try {
    const st = fs.statSync(file);
    key = `${st.mtimeMs}|${st.size}`;
  } catch {
    return { providers: {} };
  }
  const hit = memo.get(file);
  if (hit && hit.key === key) return hit.value;
  const value: NativeCatalog = { providers: {} };
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const p of NATIVE_PROVIDERS) {
      const entry = raw?.providers?.[p];
      if (!entry || Number.isNaN(Date.parse(entry.fetchedAt)) || !Array.isArray(entry.models)) continue;
      value.providers[p] = { fetchedAt: entry.fetchedAt, models: entry.models.filter((m: any) => m && typeof m.id === "string") };
    }
  } catch {
    /* unreadable: nothing cached */
  }
  memo.set(file, { key, value });
  return value;
}

async function getJson(doFetch: typeof fetch, url: string, headers: Record<string, string>, timeoutMs: number): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await doFetch(url, { headers: { Accept: "application/json", ...headers }, signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/** Azure selected OR asked for with a typo/missing config: either way the key never goes to api.openai.com. */
const azureAsked = (env: NodeJS.ProcessEnv): boolean => isAzureOpenAISelected(env) || isAzureOpenAIRequested(env);

export type NativeRefresh = Partial<Record<NativeProvider, { ok: true; count: number } | { ok: false; reason: string }>>;

/**
 * Fetch every provider's list that has a key, keeping the cached list of a provider whose
 * request failed. Never throws.
 */
export async function refreshNativeCatalog(
  opts: { file?: string; fetchImpl?: typeof fetch; env?: NodeJS.ProcessEnv; timeoutMs?: number; now?: Date; providers?: readonly NativeProvider[] } = {},
): Promise<NativeRefresh> {
  const env = opts.env ?? process.env;
  const out: NativeRefresh = {};
  if (isProviderLocked(env)) return out;
  // Gateway mode sends these providers' calls through OpenRouter, and auto keeps their pins
  // there: no direct request is made for a list nothing will use.
  if (env.USE_OPENROUTER_GATEWAY === "true" && env.OPENROUTER_API_KEY) return out;
  const wanted = (p: NativeProvider) => !opts.providers || opts.providers.includes(p);
  const file = opts.file ?? getNativeCatalogPath();
  const doFetch = opts.fetchImpl ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const fetchedAt = (opts.now ?? new Date()).toISOString();
  const cur = readNativeCatalog(file);
  const next: NativeCatalog = { providers: { ...cur.providers } };

  const jobs: Array<[NativeProvider, () => Promise<NativeModel[]>]> = [];
  // api.openai.com only: on Azure the id is a deployment name, and auto keeps the pin there.
  const openaiKey = azureAsked(env) ? undefined : env.OPENAI_API_KEY?.trim();
  if (openaiKey && wanted("openai")) {
    jobs.push(["openai", async () => normalizeOpenAIModels(await getJson(doFetch, "https://api.openai.com/v1/models", { Authorization: `Bearer ${openaiKey}` }, timeoutMs))]);
  }
  const geminiKey = getGeminiApiKey();
  if (geminiKey && wanted("gemini")) {
    jobs.push(["gemini", async () => normalizeGeminiModels(await getJson(doFetch, "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000", { "x-goog-api-key": geminiKey }, timeoutMs))]);
  }
  const grokKey = getGrokApiKey();
  if (grokKey && wanted("grok")) {
    jobs.push(["grok", async () => normalizeXaiModels(await getJson(doFetch, "https://api.x.ai/v1/models", { Authorization: `Bearer ${grokKey}` }, timeoutMs))]);
  }

  await Promise.all(jobs.map(async ([provider, run]) => {
    try {
      const models = await run();
      if (models.length === 0) { out[provider] = { ok: false, reason: "the list came back empty; cache kept" }; return; }
      next.providers[provider] = { fetchedAt, models };
      out[provider] = { ok: true, count: models.length };
    } catch (e) {
      // A key never appears in these messages: fetch errors name the host, not the headers.
      out[provider] = { ok: false, reason: e instanceof Error ? e.message.slice(0, 120) : "request failed" };
    }
  }));

  if (Object.values(out).some((r) => r?.ok)) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      try {
        fs.writeFileSync(tmp, JSON.stringify(next));
        fs.renameSync(tmp, file);
      } catch (e) {
        fs.rmSync(tmp, { force: true });
        throw e;
      }
      memo.delete(file);
    } catch {
      /* a lost write only delays discovery */
    }
  }
  return out;
}

/** Refresh when any keyed provider's list is missing or older than a day. */
export async function refreshNativeCatalogIfStale(opts: Parameters<typeof refreshNativeCatalog>[0] = {}): Promise<NativeRefresh> {
  const env = opts.env ?? process.env;
  const cur = readNativeCatalog(opts.file ?? getNativeCatalogPath());
  const now = (opts.now ?? new Date()).getTime();
  const stale = (p: NativeProvider) => {
    const e = cur.providers[p];
    return !e || (now - Date.parse(e.fetchedAt)) / 3_600_000 >= NATIVE_CACHE_MAX_AGE_HOURS;
  };
  const wanted = (p: NativeProvider) => !opts.providers || opts.providers.includes(p);
  const keyed: NativeProvider[] = [];
  if (wanted("openai") && !azureAsked(env) && env.OPENAI_API_KEY?.trim()) keyed.push("openai");
  if (wanted("gemini") && getGeminiApiKey()) keyed.push("gemini");
  if (wanted("grok") && getGrokApiKey()) keyed.push("grok");
  const due = keyed.filter(stale);
  return due.length ? refreshNativeCatalog({ ...opts, providers: due }) : {};
}

const PROVIDER_NAME: Record<NativeProvider, string> = { openai: "OpenAI", gemini: "Google", grok: "xAI" };

export type NativeCandidate =
  /** `usedListing`: an OpenRouter row supplied a price, limit or parameter the provider's list lacked. */
  | { kind: "candidate"; candidate: RoleCandidate; ageHours: number; usedListing: boolean }
  /** The provider's list is cached and names nothing newer. */
  | { kind: "none"; ageHours: number }
  /** Nothing can be said: no list cached for the provider. */
  | { kind: "unknown"; reason: string };

/**
 * The successor a direct-provider role has in the provider's own list.
 *  - OpenAI, xAI: the newest id of the role's family (`nativeFamily`) and of the pin's generation
 *    that is newer than the pin.
 *  - Google: its list has no dates and names tiers by element, so the successor is the target
 *    of OpenRouter's `~google/gemini-pro-latest`, accepted only when Google's own list has it.
 * Limits and prices come from the provider where it publishes them, else from OpenRouter's row.
 */
export function nativeCandidateForRole(
  role: RoleDef,
  native: NativeCatalog,
  listing: CatalogModel[],
  listingCandidate: RoleCandidate | null,
  now: Date = new Date(),
): NativeCandidate {
  const provider = role.provider as NativeProvider;
  const entry = native.providers[provider];
  if (!entry) {
    return { kind: "unknown", reason: `no ${PROVIDER_NAME[provider]} model list cached yet (fetched at server start, or run: tachibot models --qualify)` };
  }
  const ageHours = Math.max(0, (now.getTime() - Date.parse(entry.fetchedAt)) / 3_600_000);
  const byId = new Map(entry.models.map((m) => [m.id, m]));
  const pinned = byId.get(role.pinned);
  const prefix = role.listingPrefix ?? "";
  const row = (id: string) => listing.find((m) => m.id === prefix + id);

  let best: NativeModel | undefined;
  if (provider === "gemini") {
    if (!listingCandidate) return { kind: "none", ageHours };
    best = byId.get(listingCandidate.candidate);
    if (!best) return { kind: "none", ageHours };
  } else {
    const family = role.nativeFamily;
    if (!family) return { kind: "none", ageHours };
    // Same generation as the pin only (gpt-6.x, grok-4.x): the call paths key their API rules
    // on that prefix, so a model of the next generation waits for a release.
    const generation = (id: string) => /^[a-z]+-\d+/.exec(id)?.[0];
    for (const m of entry.models) {
      if (!family.test(m.id) || generation(m.id) !== generation(role.pinned)) continue;
      if (m.shutdownAt && Date.parse(m.shutdownAt) <= now.getTime()) continue;
      if (!best || (m.created ?? 0) > (best.created ?? 0)) best = m;
    }
    if (!best || best.id === role.pinned) return { kind: "none", ageHours };
    if (pinned && (best.created ?? 0) <= (pinned.created ?? 0)) return { kind: "none", ageHours };
  }

  const candRow = row(best.id);
  const pinRow = row(role.pinned);
  const lacks = (m: NativeModel | undefined) => !m || m.priceIn === undefined || m.priceOut === undefined || m.contextLength === undefined || m.maxOutput === undefined;
  return {
    kind: "candidate",
    ageHours,
    usedListing: (!!candRow && lacks(best)) || (!!pinRow && lacks(pinned)),
    candidate: {
      roleId: role.id,
      pinned: role.pinned,
      candidate: best.id,
      via: provider === "gemini" ? "alias" : "family",
      newer: provider === "gemini" ? !!listingCandidate?.newer : true,
      pinnedListed: !!pinned,
      priceIn: best.priceIn ?? candRow?.priceIn,
      priceOut: best.priceOut ?? candRow?.priceOut,
      pinnedPriceIn: pinned?.priceIn ?? pinRow?.priceIn,
      pinnedPriceOut: pinned?.priceOut ?? pinRow?.priceOut,
      missingParams: pinRow && candRow ? pinRow.supportedParameters.filter((p) => !candRow.supportedParameters.includes(p)) : [],
      contextLength: best.contextLength ?? candRow?.contextLength,
      maxOutput: best.maxOutput ?? candRow?.maxOutput,
      pinnedContextLength: pinned?.contextLength ?? pinRow?.contextLength,
      pinnedMaxOutput: pinned?.maxOutput ?? pinRow?.maxOutput,
      expiresAt: best.shutdownAt ?? candRow?.expiresAt,
      limitsOptional: true,
    },
  };
}
