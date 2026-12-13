/**
 * User config file store: getUserConfigPath() — TACHI_CONFIG_FILE, else config.json in the
 * platform config dir (utils/paths.ts: ~/Library/Preferences/tachibot on macOS, ~/.config/tachibot
 * on Linux, %APPDATA%\tachibot\Config on Windows). User-facing text prints getUserConfigPath().
 *
 * - Reads never throw: a bad file yields the last valid config (or empty) plus a warning.
 * - Writes go through updateUserConfig (lock + re-read + atomic rename).
 * - withConfigSnapshot pins one config for the duration of an operation (AsyncLocalStorage).
 */

import fs from "node:fs";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { getConfigDir } from "../utils/paths.js";
import { isKeyShaped, quoteValue } from "./key-shape.js";

export interface UserConfig {
  version: 1;
  roles: Record<string, string>;
  prompts: Record<string, string>;
  auto: Record<string, boolean>;
  /** Optional limit the user chose: an auto successor may cost at most this multiple of the pinned price. Absent = no limit. */
  autoPriceCap?: number;
  /** Azure deployment NAMES only (model id -> deployment). Never an endpoint, key or transport switch. */
  azure?: { deployments?: Record<string, string> };
}

export interface LoadResult {
  config: UserConfig;
  warnings: string[];
}

export const EMPTY_USER_CONFIG: UserConfig = Object.freeze({
  version: 1,
  roles: Object.freeze({}),
  prompts: Object.freeze({}),
  auto: Object.freeze({}),
}) as UserConfig;

const LOCK_RETRY_MS = 50;
const LOCK_TIMEOUT_MS = 2000;
const LOCK_STALE_MS = 10_000;

/**
 * Why a string cannot be an Azure deployment name, or null when it can. The config file holds
 * names only: anything URL-, key- or token-shaped is refused so a credential never lands in it.
 */
export function deploymentNameError(value: string): string | null {
  if (!value) return "is empty";
  if (/https?:\/\//i.test(value)) return "looks like a URL";
  if (isKeyShaped(value)) return "looks like an API key";
  if (value.length > 64) return "is longer than 64 characters";
  if (!/^[A-Za-z0-9._-]+$/.test(value)) return "has characters outside A-Z a-z 0-9 . _ -";
  return null;
}

/** Validate the `azure` section: only `deployments` survives; every drop is a warning. */
function parseAzureSection(value: unknown, file: string, warnings: string[]): UserConfig["azure"] | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    warnings.push(`config ${file}: section "azure" is invalid and was ignored`);
    return undefined;
  }
  const out: { deployments?: Record<string, string> } = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (key !== "deployments") {
      warnings.push(`config ${file}: azure.${key} is not allowed in the config file (deployment names only; endpoint and credentials stay in the environment) and was ignored`);
      continue;
    }
    if (v === null || typeof v !== "object" || Array.isArray(v)) {
      warnings.push(`config ${file}: azure.deployments is invalid and was ignored`);
      continue;
    }
    const deployments: Record<string, string> = {};
    for (const [model, name] of Object.entries(v as Record<string, unknown>)) {
      const err = typeof name === "string" ? deploymentNameError(name) : "is not a string";
      if (err || !model.trim()) {
        warnings.push(`config ${file}: azure.deployments[${quoteValue(model)}] ${err ?? "has an empty model id"} and was ignored`);
        continue;
      }
      deployments[model] = name as string;
    }
    out.deployments = deployments;
  }
  return out;
}

const SECTION_SCHEMAS = {
  roles: z.record(z.string()),
  prompts: z.record(z.string()),
  auto: z.record(z.boolean()),
} as const;

export function getUserConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.TACHI_CONFIG_FILE || path.join(getConfigDir(), "config.json");
}

function emptyConfig(): UserConfig {
  return { version: 1, roles: {}, prompts: {}, auto: {} };
}

type ParseOutcome =
  | { ok: true; config: UserConfig; warnings: string[] }
  | { ok: false; warning: string };

/** Parse and validate file text; one bad section never discards the others. */
function parseConfigText(text: string, file: string): ParseOutcome {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return { ok: false, warning: `config ${file}: invalid JSON (${(e as Error).message})` };
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, warning: `config ${file}: top level must be an object` };
  }
  const obj = raw as Record<string, unknown>;
  const warnings: string[] = [];
  if (obj.version !== undefined && obj.version !== 1) {
    warnings.push(`config ${file}: unsupported version ${JSON.stringify(obj.version)}, reading as version 1`);
  }
  const config = emptyConfig();
  for (const section of Object.keys(SECTION_SCHEMAS) as (keyof typeof SECTION_SCHEMAS)[]) {
    if (obj[section] === undefined) continue;
    let value = obj[section];
    if (section === "auto" && value !== null && typeof value === "object" && !Array.isArray(value)) {
      const kept: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (typeof v === "boolean") kept[k] = v;
        else warnings.push(`config ${file}: auto.${k} must be true or false and was ignored`);
      }
      value = kept;
    }
    const parsed = SECTION_SCHEMAS[section].safeParse(value);
    if (parsed.success) {
      (config[section] as Record<string, unknown>) = parsed.data;
    } else {
      warnings.push(`config ${file}: section "${section}" is invalid and was ignored`);
    }
  }
  if (obj.autoPriceCap !== undefined) {
    if (typeof obj.autoPriceCap === "number" && Number.isFinite(obj.autoPriceCap) && obj.autoPriceCap >= 1) config.autoPriceCap = obj.autoPriceCap;
    else warnings.push(`config ${file}: "autoPriceCap" must be a number of at least 1 and was ignored`);
  }
  if (obj.azure !== undefined) {
    const azure = parseAzureSection(obj.azure, file, warnings);
    if (azure) config.azure = azure;
  }
  return { ok: true, config, warnings };
}

interface CacheEntry { key: string; result: LoadResult }
const parseCache = new Map<string, CacheEntry>();
const lastValid = new Map<string, UserConfig>();

function readAndParse(file: string): LoadResult & { failed: boolean } {
  try {
    fs.statSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      return { config: emptyConfig(), warnings: [], failed: false };
    }
    return failure(file, `cannot stat (${(e as Error).message})`);
  }
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    return failure(file, `cannot read (${(e as Error).message})`);
  }
  const out = parseConfigText(text, file);
  if (!out.ok) return failure(file, undefined, out.warning);
  lastValid.set(file, out.config);
  return { config: out.config, warnings: out.warnings, failed: false };
}

function failure(file: string, why?: string, warning?: string): LoadResult & { failed: true } {
  const prev = lastValid.get(file);
  const base = warning ?? `config ${file}: ${why}`;
  return {
    config: prev ?? emptyConfig(),
    warnings: [prev ? `${base}; keeping the last valid config` : `${base}; using defaults`],
    failed: true,
  };
}

interface Snapshot { result: LoadResult }
const snapshotStore = new AsyncLocalStorage<Snapshot>();

export function loadUserConfig(file?: string): LoadResult {
  if (file === undefined) {
    const snap = snapshotStore.getStore();
    if (snap) return snap.result;
  }
  const target = path.resolve(file ?? getUserConfigPath());
  try {
    let key: string | null = null;
    try {
      const st = fs.statSync(target);
      key = `${target}|${st.mtimeMs}|${st.size}`;
    } catch { /* missing or unreadable: handled by readAndParse */ }
    const cached = parseCache.get(target);
    if (key && cached && cached.key === key) return cached.result;
    const { config, warnings } = readAndParse(target);
    const result: LoadResult = { config, warnings };
    if (key) parseCache.set(target, { key, result });
    else parseCache.delete(target);
    return result;
  } catch (e) {
    // Reading config must never throw on the request path.
    return { config: lastValid.get(target) ?? emptyConfig(), warnings: [`config ${target}: ${(e as Error).message}`] };
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function acquireLock(lock: string): string {
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const token = `${process.pid}-${randomUUID()}`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const fd = fs.openSync(lock, "wx");
      try { fs.writeSync(fd, token); } finally { fs.closeSync(fd); }
      return token;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    try {
      const seen = fs.statSync(lock).mtimeMs;
      if (Date.now() - seen > LOCK_STALE_MS) {
        // Remove only if it is still the same stale file (not a fresh lock taken meanwhile).
        if (fs.statSync(lock).mtimeMs === seen) fs.rmSync(lock, { force: true });
        continue;
      }
    } catch { continue; /* lock vanished between open and stat: retry */ }
    if (Date.now() >= deadline) throw new Error(`could not take config lock ${lock} within ${LOCK_TIMEOUT_MS} ms`);
    sleepSync(LOCK_RETRY_MS);
  }
}

function releaseLock(lock: string, token: string): void {
  try {
    if (fs.readFileSync(lock, "utf8") === token) fs.rmSync(lock, { force: true });
  } catch { /* already gone or taken over: not ours to remove */ }
}

const SECTIONS = Object.keys(SECTION_SCHEMAS) as (keyof typeof SECTION_SCHEMAS)[];

/**
 * Locked read-modify-write. Re-reads the file inside the lock, so a stale object is never
 * written back. Works on the raw JSON: only sections `mutate` actually changed are replaced;
 * unknown top-level keys, a newer `version`, and sections that failed validation (which the
 * user may have hand-edited) are carried through unchanged. Throws (CLI path, not request
 * path) if the file is unreadable or not a JSON object, rather than overwrite it.
 */
export function updateUserConfig(mutate: (c: UserConfig) => UserConfig, file?: string): UserConfig {
  const target = path.resolve(file ?? getUserConfigPath());
  const lock = `${target}.lock`;
  const token = acquireLock(lock);
  try {
    let raw: Record<string, unknown> = {};
    let text: string | null = null;
    try {
      text = fs.readFileSync(target, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error(`config ${target}: cannot read (${(e as Error).message}); fix or remove the file before updating`);
      }
    }
    let cur: UserConfig = emptyConfig();
    if (text !== null) {
      const parsed = parseConfigText(text, target);
      if (!parsed.ok) throw new Error(`${parsed.warning}; fix or remove the file before updating`);
      cur = parsed.config;
      raw = JSON.parse(text) as Record<string, unknown>;
    }
    const next = mutate(structuredClone(cur));
    const out: Record<string, unknown> = { ...raw };
    for (const k of SECTIONS) {
      if (JSON.stringify(next[k]) !== JSON.stringify(cur[k])) out[k] = next[k];
    }
    if (JSON.stringify(next.azure) !== JSON.stringify(cur.azure)) {
      if (next.azure === undefined) delete out.azure;
      else out.azure = next.azure;
    }
    if (next.autoPriceCap !== cur.autoPriceCap) {
      if (next.autoPriceCap === undefined) delete out.autoPriceCap;
      else out.autoPriceCap = next.autoPriceCap;
    }
    if (typeof raw.version !== "number" || raw.version < 1) out.version = 1;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(out, null, 2) + "\n");
    fs.renameSync(tmp, target);
    lastValid.set(target, next);
    return next;
  } finally {
    releaseLock(lock, token);
  }
}

/** Pin one config for the whole async operation (a tool call): later file edits are not seen. */
export async function withConfigSnapshot<T>(fn: () => Promise<T>): Promise<T> {
  const result = loadUserConfig();
  return snapshotStore.run({ result }, fn);
}

/** Wrap a tool's execute so every call runs in its own config snapshot (one choke point). */
export function wrapToolExecute<A extends unknown[], R>(fn: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  return (...args: A) => withConfigSnapshot(() => fn(...args));
}

export function currentConfig(): UserConfig {
  return loadUserConfig().config;
}
