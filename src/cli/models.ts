/**
 * `tachibot models [--refresh] [--json] [--exit-code] [--probe <id>]`
 *
 * Read-only check of OpenRouter's public listing against each role's pinned model. It never
 * changes a pin. Exit codes with --exit-code: 0 nothing to report, 2 candidate or warning,
 * 1 the check itself failed (a refresh was attempted and failed, or there is no data at all).
 * --probe is the only path that uses the user's OpenRouter key; it never prints the key.
 */

import { ROLES } from "../config/roles.js";
import { findCandidates, findWarnings, renderCatalogReport } from "../models/catalog.js";
import {
  CACHE_MAX_AGE_HOURS,
  readCatalogCache,
  refreshCatalog,
} from "../models/catalog-cache.js";
import { getOpenRouterApiKey, isProviderLocked } from "../utils/api-keys.js";

export interface ModelsIO {
  out: (s: string) => void;
  file?: string;
  fetchImpl?: typeof fetch;
}

const USAGE = "usage: tachibot models [--refresh] [--json] [--exit-code] [--probe <model-id>]";
const MODEL_ID_RE = /^[A-Za-z0-9._:/-]{1,100}$/;

export async function runModelsCli(argv: string[], io?: Partial<ModelsIO>): Promise<number> {
  const out = io?.out ?? ((s: string) => console.log(s));
  const flags = new Set<string>();
  let probeId: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--probe") {
      probeId = argv[++i];
      if (!probeId) { out(USAGE); return 1; }
    } else if (a === "--refresh" || a === "--json" || a === "--exit-code") flags.add(a);
    else { out(USAGE); return 1; }
  }

  if (probeId !== undefined) return runProbe(probeId, out, io);

  const cacheOpts = { file: io?.file, fetchImpl: io?.fetchImpl };
  let cache = readCatalogCache(io?.file);
  let refreshFailed: string | null = null;
  if (flags.has("--refresh") || !cache || cache.ageHours >= CACHE_MAX_AGE_HOURS) {
    const r = await refreshCatalog(cacheOpts);
    if (r.ok) cache = readCatalogCache(io?.file);
    else if (r.reason === "provider lock") {
      // Not an error unless the caller asked for a refresh: the cache (if any) is still usable.
      if (flags.has("--refresh")) refreshFailed = "provider lock: model listing refresh is disabled (no request made)";
    } else refreshFailed = `listing fetch failed: ${r.reason}`;
    if (!r.ok && !cache) {
      out(refreshFailed ?? "provider lock: no cached listing and refresh is disabled (no request made)");
      return 1;
    }
  }
  if (!cache) { out("no model listing available"); return 1; }
  if (refreshFailed) out(`note: ${refreshFailed}; reporting from the cache fetched ${cache.fetchedAt}`);

  const candidates = findCandidates(ROLES, cache.models);
  const warnings = findWarnings(ROLES, cache.models);
  if (flags.has("--json")) {
    out(JSON.stringify({ fetchedAt: cache.fetchedAt, ageHours: Math.round(cache.ageHours * 10) / 10, candidates, warnings }, null, 2));
  } else {
    out(renderCatalogReport(candidates, warnings, cache.fetchedAt));
  }
  if (flags.has("--exit-code")) {
    if (refreshFailed) return 1;
    return candidates.length > 0 || warnings.length > 0 ? 2 : 0;
  }
  return 0;
}

async function runProbe(id: string, out: (s: string) => void, io?: Partial<ModelsIO>): Promise<number> {
  if (isProviderLocked()) { out("provider lock: --probe is disabled (no request made)"); return 1; }
  if (!MODEL_ID_RE.test(id) || id.startsWith("~")) {
    out(`invalid model id "${id}" (rolling aliases "~..." are never probed)`);
    return 1;
  }
  const key = getOpenRouterApiKey();
  if (!key) { out("OPENROUTER_API_KEY is not set; --probe needs it"); return 1; }
  const doFetch = io?.fetchImpl ?? globalThis.fetch;
  const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  const row = readCatalogCache(io?.file)?.models.find((m) => m.id === id);
  const started = Date.now();
  let url: string;
  let body: Record<string, unknown>;
  if (id.startsWith("typesafe/")) {
    const { buildJevRequest, JEV_API_URL } = await import("../tools/jev-tool.js");
    const built = buildJevRequest({
      state: "The customer asks for a refund.",
      questions: { refund: { type: "noul", instructions: "Is a refund requested?" } },
      model: id,
    });
    if ("error" in built) { out(built.error); return 1; }
    url = JEV_API_URL;
    body = built.body;
  } else {
    url = "https://openrouter.ai/api/v1/chat/completions";
    body = { model: id, max_tokens: 16, messages: [{ role: "user", content: "Reply with OK" }] };
    if (row?.supportedParameters.includes("reasoning")) body.reasoning_effort = "low";
  }
  try {
    const res = await doFetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
    const latency = Date.now() - started;
    const data: any = await res.json().catch(() => null);
    const cost = data?.usage?.cost;
    out(`probe ${id}: HTTP ${res.status}  answered by: ${data?.model ?? "n/a"}  latency: ${latency} ms  cost: ${cost ?? "n/a"}`);
    if (res.ok && typeof data?.model === "string" && !isRequestedModel(data.model, id, row?.canonicalSlug)) {
      out(`  answered by ${data.model} — NOT the requested ${id}`);
    }
    if (!res.ok) out(`  error: ${String(data?.error?.message ?? "request failed").slice(0, 300)}`);
    return res.ok ? 0 : 1;
  } catch (e) {
    out(`probe ${id} failed: ${(e instanceof Error ? e.message : String(e)).split(key).join("[key]")}`);
    return 1;
  }
}

/** The answering model is normally a dated canonical id (`<id>-YYYYMMDD`), not the requested id. */
function isRequestedModel(answered: string, id: string, canonicalSlug?: string): boolean {
  if (answered === id || (canonicalSlug !== undefined && answered === canonicalSlug)) return true;
  return answered.startsWith(`${id}-`) && /^\d{8}$/.test(answered.slice(id.length + 1));
}
