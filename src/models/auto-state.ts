/**
 * Opt-in auto: the decision for one role, and the on-disk state behind it (probe results and
 * failure holds, in the cache directory so both survive a restart).
 *
 * On the request path this only reads two small files, memoised by mtime. It never touches
 * the network: probes are made by auto-probe.ts, off the request path.
 *
 * Import rule: types only from roles.ts (roles.ts imports this module).
 */

import fs from "node:fs";
import path from "node:path";
import type { RoleDef } from "../config/roles.js";
import type { UserConfig } from "../config/user-config.js";
import { getCacheDir } from "../utils/paths.js";
import { isAzureOpenAIRequested, isAzureOpenAISelected, isProviderLocked } from "../utils/api-keys.js";
import { findCandidates, type CatalogModel, type RoleCandidate } from "./catalog.js";
import { getCatalogCachePath, readCatalogCache } from "./catalog-cache.js";
import { AUTO_LIMITS, autoCapableError, autoPriceCap, autoRoute, checkEligible } from "./auto-eligibility.js";
import { ROLES, resolveRole } from "../config/roles.js";
import { getNativeCatalogPath, nativeCandidateForRole, readNativeCatalog } from "./native-catalog.js";

export interface ProbeRecord { ok: boolean; at: string; detail: string }
export interface FailureRecord { count: number; lastAt: string; reason: string; heldUntil?: string }
export interface AutoState {
  probes: Record<string, ProbeRecord>;
  failures: Record<string, FailureRecord>;
}

export interface AutoFiles {
  /** The model listing cache (default: the shared catalog cache). */
  cacheFile?: string;
  /** Probe and hold state (default: model-auto.json in the cache directory). */
  stateFile?: string;
  /** The direct providers' own model lists (default: provider-models.json in the cache directory). */
  nativeFile?: string;
  now?: Date;
}

export type AutoDecision =
  /** Auto is not switched on for the role. */
  | { state: "off" }
  /** The candidate runs. */
  | { state: "active"; candidate: string }
  /** The pin runs; `needsProbe` means a successful probe is the only thing missing. */
  /** `runs`: the model that runs when it is not the pin (a value the user set by hand). */
  | { state: "pin"; reason: string; candidate?: string; needsProbe?: boolean; runs?: string };

export function getAutoStatePath(): string {
  return path.join(getCacheDir(), "model-auto.json");
}

let fileDefaults: AutoFiles | null = null;
/** Tests: redirect the files read when a caller passes none (the cache dir cannot be moved on macOS). */
export function setAutoFileDefaults(files: AutoFiles | null): void {
  fileDefaults = files;
}
const cacheOf = (files: AutoFiles): string => files.cacheFile ?? fileDefaults?.cacheFile ?? getCatalogCachePath();
const stateOf = (files: AutoFiles): string => files.stateFile ?? fileDefaults?.stateFile ?? getAutoStatePath();
/** Beside a redirected listing cache when not named, so a redirected cache (tests) redirects both. */
const nativeOf = (files: AutoFiles): string => {
  const named = files.nativeFile ?? fileDefaults?.nativeFile;
  if (named) return named;
  const cache = files.cacheFile ?? fileDefaults?.cacheFile;
  return cache ? path.join(path.dirname(cache), "provider-models.json") : getNativeCatalogPath();
};
const nowOf = (files: AutoFiles): Date => files.now ?? fileDefaults?.now ?? new Date();

const HOUR = 3_600_000;
const emptyState = (): AutoState => ({ probes: {}, failures: {} });

interface Memo<T> { key: string; value: T }
const stateMemo = new Map<string, Memo<AutoState>>();
const catalogMemo = new Map<string, Memo<{ models: CatalogModel[]; fetchedAt: string } | null>>();

function statKey(file: string): string | null {
  try {
    const st = fs.statSync(file);
    return `${st.mtimeMs}|${st.size}`;
  } catch {
    return null;
  }
}

export function readAutoState(file: string = getAutoStatePath()): AutoState {
  const key = statKey(file);
  if (!key) return emptyState();
  const hit = stateMemo.get(file);
  if (hit && hit.key === key) return hit.value;
  let value = emptyState();
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const rec = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : {});
    for (const [id, p] of Object.entries(rec(raw?.probes))) {
      if (typeof p?.ok === "boolean" && !Number.isNaN(Date.parse(p?.at))) {
        value.probes[id] = { ok: p.ok, at: p.at, detail: String(p.detail ?? "") };
      }
    }
    for (const [id, f] of Object.entries(rec(raw?.failures))) {
      if (typeof f?.count === "number" && !Number.isNaN(Date.parse(f?.lastAt))) {
        value.failures[id] = {
          count: f.count,
          lastAt: f.lastAt,
          reason: String(f.reason ?? ""),
          ...(typeof f.heldUntil === "string" && !Number.isNaN(Date.parse(f.heldUntil)) ? { heldUntil: f.heldUntil } : {}),
        };
      }
    }
  } catch {
    value = emptyState();
  }
  stateMemo.set(file, { key, value });
  return value;
}

/** Key-shaped text never reaches the state file, whatever a provider echoed back. */
export function scrubKeys(text: string): string {
  return text.replace(/(Bearer\s+)?(sk-[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{16,}|pplx-[A-Za-z0-9_-]{8,})/g, "[key]");
}

const LOCK_STALE_MS = 5_000;

/** A lock file held for the read-change-write, so two processes do not lose each other's update. */
function withStateLock(file: string, fn: () => void): void {
  const lock = `${file}.lock`;
  let have = false;
  for (let i = 0; i < 200 && !have; i++) {
    try {
      fs.closeSync(fs.openSync(lock, "wx"));
      have = true;
    } catch {
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) fs.rmSync(lock, { force: true });
      } catch { /* gone: retry */ }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  // Not acquired after ~2 s (a stale lock is removed after 5 s): skip this update. The state is advisory, and writing without the
  // lock could overwrite another process's hold or probe.
  if (!have) return;
  try {
    fn();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

/** Read, change, write atomically under a lock. Never throws: state is advisory, a lost write only delays auto. */
function updateAutoState(file: string, change: (s: AutoState) => void): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    withStateLock(file, () => {
      stateMemo.delete(file);
      const cur = readAutoState(file);
      const next: AutoState = { probes: { ...cur.probes }, failures: { ...cur.failures } };
      change(next);
      const tmp = `${file}.${process.pid}.tmp`;
      try {
        fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
        fs.renameSync(tmp, file);
      } catch (e) {
        fs.rmSync(tmp, { force: true });
        throw e;
      }
      stateMemo.delete(file);
    });
  } catch {
    /* advisory */
  }
}

/** Store a probe result. A success after an expired hold clears the hold. */
export function recordProbe(modelId: string, ok: boolean, detail: string, files: AutoFiles = {}): void {
  const now = nowOf(files);
  updateAutoState(stateOf(files), (s) => {
    s.probes[modelId] = { ok, at: now.toISOString(), detail: scrubKeys(detail).slice(0, 200) };
    const f = s.failures[modelId];
    if (ok && f?.heldUntil && Date.parse(f.heldUntil) <= now.getTime()) delete s.failures[modelId];
  });
}

/** One candidate failure that ended in a pin hop. Returns true when this one starts a hold. */
export function recordAutoFailure(modelId: string, reason: string, files: AutoFiles = {}): boolean {
  const now = nowOf(files);
  let held = false;
  updateAutoState(stateOf(files), (s) => {
    const prev = s.failures[modelId];
    // A late failure from a call that started before the hold must not shorten or cancel it.
    if (prev?.heldUntil && Date.parse(prev.heldUntil) > now.getTime()) return;
    const count = (prev?.heldUntil ? 0 : prev?.count ?? 0) + 1;
    held = count >= AUTO_LIMITS.failureThreshold;
    s.failures[modelId] = {
      count,
      lastAt: now.toISOString(),
      reason: scrubKeys(reason).slice(0, 200),
      ...(held ? { heldUntil: new Date(now.getTime() + AUTO_LIMITS.holdHours * HOUR).toISOString() } : {}),
    };
  });
  return held;
}

/** A candidate answered: its consecutive-failure count starts over. Writes only when there is one. */
export function recordAutoSuccess(modelId: string, files: AutoFiles = {}): void {
  const file = stateOf(files);
  const f = readAutoState(file).failures[modelId];
  if (!f || f.heldUntil) return;
  updateAutoState(file, (s) => { if (!s.failures[modelId]?.heldUntil) delete s.failures[modelId]; });
}

function readCatalogMemo(file: string): { models: CatalogModel[]; fetchedAt: string } | null {
  const key = statKey(file);
  if (!key) return null;
  const hit = catalogMemo.get(file);
  if (hit && hit.key === key) return hit.value;
  const cache = readCatalogCache(file);
  const value = cache ? { models: cache.models, fetchedAt: cache.fetchedAt } : null;
  catalogMemo.set(file, { key, value });
  return value;
}

/** The candidate's probe and hold standing: null when it may run. */
function standing(candidate: string, state: AutoState, now: Date): { reason: string; needsProbe: boolean } | null {
  const hold = state.failures[candidate]?.heldUntil;
  const holdEnds = hold ? Date.parse(hold) : 0;
  if (hold && holdEnds > now.getTime()) {
    const f = state.failures[candidate];
    return { reason: `${candidate} is held until ${hold} after ${f.count} failures in a row (${f.reason})`, needsProbe: false };
  }
  const probe = state.probes[candidate];
  const probeCmd = `tachibot models --qualify`;
  if (!probe) return { reason: `${candidate} has no successful probe yet (made at server start, or run: ${probeCmd})`, needsProbe: true };
  const probedAt = Date.parse(probe.at);
  if (hold && probedAt < holdEnds) {
    return { reason: `${candidate} was held until ${hold}; it needs a fresh successful probe (run: ${probeCmd})`, needsProbe: true };
  }
  if ((now.getTime() - probedAt) / HOUR > AUTO_LIMITS.probeMaxAgeHours) {
    return { reason: `the last probe of ${candidate} is older than ${AUTO_LIMITS.probeMaxAgeHours} h (run: ${probeCmd})`, needsProbe: true };
  }
  if (!probe.ok) return { reason: `the last probe of ${candidate} failed (${probe.detail}); run: ${probeCmd}`, needsProbe: true };
  return null;
}

const isDirect = (role: RoleDef): boolean => role.provider === "openai" || role.provider === "gemini" || role.provider === "grok";

/**
 * The successor for one role and the age of the list it came from, or `unknown` with the reason
 * nothing can be said. OpenRouter roles (and Jev) read OpenRouter's listing; OpenAI, Gemini and
 * Grok roles read the provider's own model list, with OpenRouter's rows only as the price and
 * limit source where the provider publishes none.
 */
export function candidateForRole(
  role: RoleDef,
  files: AutoFiles = {},
): { candidate: RoleCandidate | null; ageHours: number } | { unknown: string } {
  const now = nowOf(files);
  const cache = readCatalogMemo(cacheOf(files));
  const listingAge = cache ? Math.max(0, (now.getTime() - Date.parse(cache.fetchedAt)) / HOUR) : 0;
  const listed = cache ? findCandidates([role], cache.models)[0] ?? null : null;
  if (!isDirect(role)) {
    if (!cache) return { unknown: "no model listing cached yet (run: tachibot models)" };
    return { candidate: listed, ageHours: listingAge };
  }
  const found = nativeCandidateForRole(role, readNativeCatalog(nativeOf(files)), cache?.models ?? [], listed, now);
  if (found.kind === "unknown") return { unknown: found.reason };
  if (found.kind === "none") return { candidate: null, ageHours: found.ageHours };
  // OpenRouter's listing contributed too (Gemini: the tier alias; OpenAI and Gemini: the prices
  // and parameters; xAI only when its own list lacked a field), so its age counts as well.
  const usedListing = !!cache && (role.provider === "gemini" || found.usedListing);
  return { candidate: found.candidate, ageHours: usedListing ? Math.max(found.ageHours, listingAge) : found.ageHours };
}

/**
 * The role, if any, through which the user set `model` by hand (env or config file). A call
 * site sees only a model id, so a hand-set id is never replaced by auto: neither for the role
 * that set it, nor because it happens to be another role's pin. Imports from roles.ts are used
 * at call time only (roles.ts imports this module).
 */
export function explicitlyChosen(model: string, env: NodeJS.ProcessEnv, config: UserConfig): string | null {
  const noAuto = { ...config, auto: {} };
  for (const r of ROLES) {
    if (r.kind !== "model") continue;
    const res = resolveRole(r.id, env, noAuto);
    if (res.source !== "default" && res.value === model) return r.id;
  }
  return null;
}

/**
 * What auto does for `role` right now. Never throws; anything unexpected resolves to the pin.
 * Precedence is the caller's: an env or config value is checked before this is asked.
 */
export function decideAuto(
  role: RoleDef,
  env: NodeJS.ProcessEnv,
  config: UserConfig,
  files: AutoFiles = {},
): AutoDecision {
  if (config.auto?.[role.id] !== true) return { state: "off" };
  try {
    const incapable = autoCapableError(role, role.id);
    if (incapable) return { state: "pin", reason: incapable };
    const own = resolveRole(role.id, env, { ...config, auto: {} });
    if (own.source !== "default") {
      return { state: "pin", runs: own.value, reason: `set by ${own.source === "env" ? "an environment variable" : "roles.* in the config file"}, which wins over auto` };
    }
    // Call-site roles are matched by model id: the same id set by hand for another role stays put.
    const via = autoRoute(role) === "call-site" ? explicitlyChosen(role.pinned, env, config) : null;
    if (via) return { state: "pin", reason: `${role.pinned} is also the value set by hand for ${via}, and a hand-set model is never replaced` };
    if (env.TACHI_MODEL_UPDATES?.trim().toLowerCase() === "off") return { state: "pin", reason: "TACHI_MODEL_UPDATES=off" };
    if (isProviderLocked(env)) return { state: "pin", reason: "provider lock" };
    // Same test as utils/openrouter-gateway.ts isGatewayEnabled (not imported: it loads dotenv).
    if (isDirect(role) && env.USE_OPENROUTER_GATEWAY === "true" && !!env.OPENROUTER_API_KEY) {
      return { state: "pin", reason: "the OpenRouter gateway is on (USE_OPENROUTER_GATEWAY); auto follows direct provider calls only" };
    }
    // isAzureOpenAIRequested: a mistyped transport value fails closed too (no api.openai.com).
    if (role.provider === "openai" && (isAzureOpenAISelected(env) || isAzureOpenAIRequested(env))) {
      return { state: "pin", reason: "the Azure transport addresses deployments by name; auto follows on api.openai.com only" };
    }
    const found = candidateForRole(role, files);
    if ("unknown" in found) return { state: "pin", reason: found.unknown };
    const c = found.candidate;
    if (!c) return { state: "pin", reason: `${role.pinned} is the newest listed` };
    // The direct call paths key their API shape on the generation prefix (gpt-6: Responses API and
    // effort values; grok-4.x: reasoning effort and timeouts): a successor from another generation
    // is not sent until a release covers it.
    const generation = (id: string) => /^[a-z]+-\d+/.exec(id)?.[0];
    if (isDirect(role) && generation(c.candidate) !== generation(role.pinned)) {
      return { state: "pin", reason: `${c.candidate} is a different model generation than ${role.pinned}; its API rules are not verified, so it needs a TachiBot release`, candidate: c.candidate };
    }
    const eligible = checkEligible(c, found.ageHours, autoPriceCap(env, config.autoPriceCap));
    if (!eligible.ok) return { state: "pin", reason: eligible.reason, candidate: c.candidate };
    const blocked = standing(c.candidate, readAutoState(stateOf(files)), nowOf(files));
    if (blocked) return { state: "pin", reason: blocked.reason, candidate: c.candidate, needsProbe: blocked.needsProbe };
    return { state: "active", candidate: c.candidate };
  } catch (e) {
    return { state: "pin", reason: `auto check failed (${e instanceof Error ? e.message : String(e)})` };
  }
}

const announced = new Set<string>();
/** One stderr line per role per process, the first time auto sends its candidate. */
export function announceAutoOnce(roleId: string, candidate: string, pinned: string): void {
  if (announced.has(roleId)) return;
  announced.add(roleId);
  console.error(`[tachibot] auto: ${roleId} → ${candidate} (pinned ${pinned})`);
}
