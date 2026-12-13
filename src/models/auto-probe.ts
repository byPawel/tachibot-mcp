/**
 * Opt-in auto: probes, the only network part. A probe is one tiny request to the candidate on
 * the endpoint its role really uses (OpenRouter chat, OpenRouter System One for Jev, OpenAI
 * Responses, Google generateContent, xAI chat), with the user's key, made off the request path (server start, or
 * `tachibot models --qualify`), and its result is stored for decideAuto to read.
 */

import path from "node:path";
import { ROLES, type RoleDef } from "../config/roles.js";
import { priceChange } from "./auto-eligibility.js";
import { loadUserConfig, type UserConfig } from "../config/user-config.js";
import { getGeminiApiKey, getGrokApiKey, getOpenRouterApiKey, isProviderLocked } from "../utils/api-keys.js";
import { refreshNativeCatalogIfStale, type NativeProvider } from "./native-catalog.js";
import { getOpenAITransport } from "../utils/openai-transport.js";
import { candidateForRole, decideAuto, recordProbe, type AutoFiles } from "./auto-state.js";
import { getCatalogCachePath, readCatalogCache } from "./catalog-cache.js";

export interface ProbeResult {
  ok: boolean;
  status?: number;
  answeredBy?: string;
  latencyMs: number;
  cost?: number;
  /** Set when the request failed or another model answered. */
  error?: string;
}

/** Remove a credential (and its bare token) from text that is about to be printed or stored. */
function scrub(text: string, ...secrets: Array<string | undefined>): string {
  let out = text;
  for (const s of secrets) {
    if (!s || s.length < 8) continue;
    out = out.split(s).join("[key]").split(s.replace(/^Bearer /, "")).join("[key]");
  }
  return out.replace(/(sk-[A-Za-z0-9_-]{12,}|xai-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{20,})/g, "[key]").slice(0, 300);
}

const hasText = (v: unknown): boolean => typeof v === "string" && v.trim().length > 0;

/** A dated snapshot of `id`: `<id>-YYYYMMDD` or `<id>-YYYY-MM-DD`. Any other suffix is another model. */
const isSnapshotOf = (answered: string, id: string): boolean =>
  answered.startsWith(`${id}-`) && /^(\d{8}|\d{4}-\d{2}-\d{2})$/.test(answered.slice(id.length + 1));

/** The answering model is normally a dated canonical id (`<id>-YYYYMMDD`), not the requested id. */
export function isRequestedModel(answered: string, id: string, canonicalSlug?: string): boolean {
  if (answered === id || (canonicalSlug !== undefined && answered === canonicalSlug)) return true;
  return isSnapshotOf(answered, id);
}

export async function probeOpenRouterModel(
  id: string,
  opts: { key: string; fetchImpl?: typeof fetch; reasoning?: boolean; canonicalSlug?: string; timeoutMs?: number },
): Promise<ProbeResult> {
  const doFetch = opts.fetchImpl ?? globalThis.fetch;
  const body: Record<string, unknown> = { model: id, max_tokens: 256, messages: [{ role: "user", content: "Reply with OK" }] };
  if (opts.reasoning) body.reasoning_effort = "low";
  const started = Date.now();
  try {
    const res = await doFetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${opts.key}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
    });
    const latencyMs = Date.now() - started;
    const data: any = await res.json().catch(() => null);
    const answeredBy = typeof data?.model === "string" ? scrub(data.model, opts.key).slice(0, 120) : undefined;
    const cost = typeof data?.usage?.cost === "number" ? data.usage.cost : undefined;
    if (!res.ok) {
      return { ok: false, status: res.status, answeredBy, latencyMs, cost, error: scrub(String(data?.error?.message ?? "request failed"), opts.key) };
    }
    if (data?.error || !hasText(data?.choices?.[0]?.message?.content) || !answeredBy) {
      return { ok: false, status: res.status, answeredBy, latencyMs, cost, error: scrub(String(data?.error?.message ?? "the response carried no completion"), opts.key) };
    }
    if (!isRequestedModel(answeredBy, id, opts.canonicalSlug)) {
      return { ok: false, status: res.status, answeredBy, latencyMs, cost, error: `answered by ${scrub(answeredBy).slice(0, 80)}, not the requested ${id}` };
    }
    return { ok: true, status: res.status, answeredBy, latencyMs, cost };
  } catch (e) {
    return { ok: false, latencyMs: Date.now() - started, error: scrub(e instanceof Error ? e.message : String(e), opts.key) };
  }
}

/**
 * One tiny Responses API request on the OpenAI transport, for an OpenAI role's candidate.
 * Never run on Azure (decideAuto keeps the pin there before a probe is asked for).
 */
export async function probeOpenAIModel(
  id: string,
  opts: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<ProbeResult> {
  const transport = getOpenAITransport(opts.env ?? process.env);
  if (!transport || transport.provider !== "openai") return { ok: false, latencyMs: 0, error: "no OpenAI key" };
  const doFetch = opts.fetchImpl ?? globalThis.fetch;
  const started = Date.now();
  try {
    const res = await doFetch(transport.responsesUrl, {
      method: "POST",
      headers: { ...transport.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ model: id, input: "Reply with OK", reasoning: { effort: "low" }, max_output_tokens: 256 }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
    });
    const latencyMs = Date.now() - started;
    const data: any = await res.json().catch(() => null);
    const answeredBy = typeof data?.model === "string" ? scrub(data.model, ...Object.values(transport.headers)).slice(0, 120) : undefined;
    if (!res.ok) {
      return { ok: false, status: res.status, answeredBy, latencyMs, error: scrub(String(data?.error?.message ?? "request failed"), ...Object.values(transport.headers)) };
    }
    const text = Array.isArray(data?.output)
      ? data.output.flatMap((o: any) => (o?.type === "message" && Array.isArray(o.content) ? o.content : [])).map((c: any) => c?.text).find(hasText)
      : undefined;
    if (data?.error || data?.status !== "completed" || !text || !answeredBy) {
      return { ok: false, status: res.status, answeredBy, latencyMs, error: scrub(String(data?.error?.message ?? "the response carried no output"), ...Object.values(transport.headers)) };
    }
    if (!isRequestedModel(answeredBy, id)) {
      return { ok: false, status: res.status, answeredBy, latencyMs, error: `answered by ${scrub(answeredBy).slice(0, 80)}, not the requested ${id}` };
    }
    return { ok: true, status: res.status, answeredBy, latencyMs };
  } catch (e) {
    return { ok: false, latencyMs: Date.now() - started, error: scrub(e instanceof Error ? e.message : String(e), ...Object.values(transport.headers)) };
  }
}

/** Shared shape of the three small probes below: POST, read `model`, compare with the id asked for. */
async function probePost(
  id: string,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  secret: string,
  answeredOf: (data: any) => unknown,
  answered: (data: any) => boolean,
  opts: { fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<ProbeResult> {
  const doFetch = opts.fetchImpl ?? globalThis.fetch;
  const started = Date.now();
  try {
    const res = await doFetch(url, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
    });
    const latencyMs = Date.now() - started;
    const data: any = await res.json().catch(() => null);
    const raw = answeredOf(data);
    const answeredBy = typeof raw === "string" ? scrub(raw, secret).slice(0, 120) : undefined;
    if (!res.ok) {
      return { ok: false, status: res.status, answeredBy, latencyMs, error: scrub(String(data?.error?.message ?? "request failed"), secret) };
    }
    if (data?.error || !answered(data) || !answeredBy) {
      return { ok: false, status: res.status, answeredBy, latencyMs, error: scrub(String(data?.error?.message ?? "the response carried no answer or no model id"), secret) };
    }
    // A provider that serves another model under the requested id says so only in this field.
    if (answeredBy !== id && !isSnapshotOf(answeredBy, id)) {
      return { ok: false, status: res.status, answeredBy, latencyMs, error: `answered by ${scrub(answeredBy).slice(0, 80)}, not the requested ${id}` };
    }
    return { ok: true, status: res.status, answeredBy, latencyMs };
  } catch (e) {
    return { ok: false, latencyMs: Date.now() - started, error: scrub(e instanceof Error ? e.message : String(e), secret) };
  }
}

type ProbeOpts = { key: string; fetchImpl?: typeof fetch; timeoutMs?: number };

/** One tiny generateContent request to Google for a Gemini role's candidate. */
export function probeGeminiModel(id: string, opts: ProbeOpts): Promise<ProbeResult> {
  return probePost(
    id,
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(id)}:generateContent`,
    { "x-goog-api-key": opts.key },
    { contents: [{ parts: [{ text: "Reply with OK" }] }], generationConfig: { maxOutputTokens: 256 } },
    opts.key,
    (d) => d?.modelVersion,
    (d) => (d?.candidates?.[0]?.content?.parts ?? []).some((p: any) => hasText(p?.text)),
    opts,
  );
}

/** One tiny chat completion to xAI for a Grok role's candidate. */
export function probeGrokModel(id: string, opts: ProbeOpts): Promise<ProbeResult> {
  return probePost(
    id,
    "https://api.x.ai/v1/chat/completions",
    { Authorization: `Bearer ${opts.key}` },
    { model: id, messages: [{ role: "user", content: "Reply with OK" }], max_tokens: 256, reasoning: { effort: "low" }, stream: false },
    opts.key,
    (d) => d?.model,
    (d) => hasText(d?.choices?.[0]?.message?.content),
    opts,
  );
}

/** One yes/no question on OpenRouter's System One endpoint, for the Jev role's candidate. */
export function probeJevModel(id: string, opts: ProbeOpts): Promise<ProbeResult> {
  return probePost(
    id,
    "https://openrouter.ai/api/v1/systemone",
    { Authorization: `Bearer ${opts.key}` },
    { model: id, state: "The sky is blue.", questions: { ok: { type: "noul", instructions: "Does the state mention a colour?" } } },
    opts.key,
    (d) => d?.model,
    (d) => typeof d?.answers?.ok?.noul === "number",
    opts,
  );
}

export interface QualifyLine { roleId: string; text: string }

/** The price change a followed successor brings, so the cost of auto is always on screen. */
function priceNote(role: RoleDef, files: AutoFiles): string {
  const found = candidateForRole(role, files);
  const change = "candidate" in found && found.candidate ? priceChange(found.candidate) : "";
  return change ? `; price ${change}` : "";
}

const nativeFileOf = (f: AutoFiles): string | undefined =>
  f.nativeFile ?? (f.cacheFile ? path.join(path.dirname(f.cacheFile), "provider-models.json") : undefined);

/**
 * For every role with auto on: probe its candidate when a probe is the only thing missing,
 * store the result, and report what the role runs now. Makes no request under the provider
 * lock, with TACHI_MODEL_UPDATES=off, or without an OpenRouter key.
 */
export async function qualifyAutoRoles(
  opts: { env?: NodeJS.ProcessEnv; config?: UserConfig; fetchImpl?: typeof fetch; key?: string } & AutoFiles = {},
): Promise<QualifyLine[]> {
  const env = opts.env ?? process.env;
  const config = opts.config ?? loadUserConfig().config;
  const files: AutoFiles = { cacheFile: opts.cacheFile, stateFile: opts.stateFile, nativeFile: opts.nativeFile, now: opts.now };
  // The direct providers' own model lists are where their successors are discovered.
  // Every direct provider with an opted-in role that is not set by hand. Whether a list is
  // fetched never depends on what the (possibly stale) cached list says; the lock, Azure and
  // gateway rules are applied inside the refresh.
  const providers = [...new Set(ROLES
    .filter((r) => (r.provider === "openai" || r.provider === "gemini" || r.provider === "grok") && config.auto?.[r.id] === true)
    .filter((r) => { const d = decideAuto(r, env, config, files); return !(d.state === "pin" && d.runs); })
    .map((r) => r.provider as NativeProvider))];
  if (providers.length && env.TACHI_MODEL_UPDATES?.trim().toLowerCase() !== "off") {
    await refreshNativeCatalogIfStale({ file: nativeFileOf(opts), fetchImpl: opts.fetchImpl, env, now: opts.now, providers });
  }
  const out: QualifyLine[] = [];
  const key = opts.key ?? getOpenRouterApiKey();
  const rows = readCatalogCache(opts.cacheFile ?? getCatalogCachePath())?.models ?? [];
  for (const role of ROLES) {
    let d = decideAuto(role, env, config, files);
    if (d.state === "off") continue;
    if (d.state === "pin" && d.needsProbe && d.candidate && !isProviderLocked(env)) {
      const cand = d.candidate;
      let r: ProbeResult;
      const directKey = role.provider === "gemini" ? getGeminiApiKey() : role.provider === "grok" ? getGrokApiKey() : undefined;
      if (role.provider === "openai") {
        r = await probeOpenAIModel(cand, { env, fetchImpl: opts.fetchImpl });
      } else if (role.provider === "gemini" || role.provider === "grok") {
        if (!directKey) {
          out.push({ roleId: role.id, text: `${role.id}: stays on ${role.pinned} — no ${role.provider} key, so ${cand} cannot be probed` });
          continue;
        }
        r = await (role.provider === "gemini" ? probeGeminiModel : probeGrokModel)(cand, { key: directKey, fetchImpl: opts.fetchImpl });
      } else if (role.id === "model.jev") {
        if (!key) {
          out.push({ roleId: role.id, text: `${role.id}: stays on ${role.pinned} — OPENROUTER_API_KEY is not set, so ${cand} cannot be probed` });
          continue;
        }
        r = await probeJevModel(cand, { key, fetchImpl: opts.fetchImpl });
      } else {
        if (!key) {
          out.push({ roleId: role.id, text: `${role.id}: stays on ${role.pinned} — OPENROUTER_API_KEY is not set, so ${cand} cannot be probed` });
          continue;
        }
        const row = rows.find((m) => m.id === cand);
        r = await probeOpenRouterModel(cand, {
          key, fetchImpl: opts.fetchImpl, reasoning: row?.supportedParameters.includes("reasoning"), canonicalSlug: row?.canonicalSlug,
        });
      }
      recordProbe(cand, r.ok, r.ok ? `HTTP ${r.status}, ${r.latencyMs} ms` : `${r.status ? `HTTP ${r.status}: ` : ""}${r.error ?? "failed"}`, files);
      d = decideAuto(role, env, config, files);
    }
    out.push({
      roleId: role.id,
      text: d.state === "active"
        ? `${role.id}: runs ${d.candidate} (pinned ${role.pinned}${priceNote(role, files)})`
        : d.state === "pin" && d.runs
          ? `${role.id}: runs ${d.runs} — ${d.reason}`
          : `${role.id}: stays on ${role.pinned} — ${d.state === "pin" ? d.reason : "auto is off"}`,
    });
  }
  return out;
}

/**
 * Server start: qualify in the background, after the listing refresh. Silent (stdout is the
 * MCP channel), never throws, and off under the same switches as the listing refresh.
 */
export async function backgroundQualifyAuto(opts: Parameters<typeof qualifyAutoRoles>[0] = {}): Promise<void> {
  try {
    const env = opts.env ?? process.env;
    if (env.TACHI_MODEL_UPDATES?.trim().toLowerCase() === "off" || isProviderLocked(env)) return;
    if (env.NO_UPDATE_CHECK === "1" || env.NO_UPDATE_CHECK === "true") return;
    await qualifyAutoRoles(opts);
  } catch {
    /* swallow */
  }
}
