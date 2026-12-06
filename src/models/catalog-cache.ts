/**
 * On-disk cache of OpenRouter's public model listing, and its refresh.
 * The listing request is anonymous: no Authorization header, no project or user identifiers.
 * Never touches the network under the provider lock.
 */

import fs from "node:fs";
import path from "node:path";
import { getCacheDir } from "../utils/paths.js";
import { isProviderLocked } from "../utils/api-keys.js";
import { normalizeListing, type CatalogModel } from "./catalog.js";

export const CATALOG_URL = "https://openrouter.ai/api/v1/models?output_modalities=all";
export const MIN_LISTING_ROWS = 50;
export const CACHE_MAX_AGE_HOURS = 24;

export function getCatalogCachePath(): string {
  return path.join(getCacheDir(), "openrouter-models.json");
}

export function readCatalogCache(
  file: string = getCatalogCachePath(),
  now: Date = new Date(),
): { models: CatalogModel[]; fetchedAt: string; ageHours: number } | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const fetched = Date.parse(parsed?.fetchedAt);
    if (!Array.isArray(parsed?.models) || Number.isNaN(fetched)) return null;
    const models = parsed.models.filter((m: any) => m && typeof m.id === "string" && Array.isArray(m.supportedParameters));
    return { models, fetchedAt: parsed.fetchedAt, ageHours: Math.max(0, (now.getTime() - fetched) / 3_600_000) };
  } catch {
    return null;
  }
}

export async function refreshCatalog(
  opts: { file?: string; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<{ ok: true; count: number } | { ok: false; reason: string }> {
  if (isProviderLocked()) return { ok: false, reason: "provider lock" };
  const file = opts.file ?? getCatalogCachePath();
  const doFetch = opts.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 15_000);
  try {
    const res = await doFetch(CATALOG_URL, { headers: { Accept: "application/json" }, signal: controller.signal });
    if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
    const raw = await res.json();
    const models = normalizeListing(raw);
    if (models.length < MIN_LISTING_ROWS) {
      return { ok: false, reason: `listing has only ${models.length} rows (minimum ${MIN_LISTING_ROWS}); cache kept` };
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ fetchedAt: new Date().toISOString(), models }));
      fs.renameSync(tmp, file);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      throw e;
    }
    return { ok: true, count: models.length };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One refresh at server start, never awaited by startup. Silent (stdout is the MCP channel),
 * never throws, skipped under the lock, when TACHI_MODEL_UPDATES=off, or when NO_UPDATE_CHECK is
 * 1/true (the existing opt-out for startup network calls).
 */
export async function backgroundRefreshCatalog(
  opts: { file?: string; fetchImpl?: typeof fetch; env?: NodeJS.ProcessEnv } = {},
): Promise<void> {
  try {
    const env = opts.env ?? process.env;
    if (env.TACHI_MODEL_UPDATES?.trim().toLowerCase() === "off" || isProviderLocked(env)) return;
    if (env.NO_UPDATE_CHECK === "1" || env.NO_UPDATE_CHECK === "true") return;
    const cache = readCatalogCache(opts.file);
    if (cache && cache.ageHours < CACHE_MAX_AGE_HOURS) return;
    await refreshCatalog({ file: opts.file, fetchImpl: opts.fetchImpl });
  } catch {
    /* swallow */
  }
}
