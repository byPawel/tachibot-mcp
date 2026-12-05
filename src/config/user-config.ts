/**
 * User config file store (~/.config/tachibot/config.json, or TACHI_CONFIG_FILE).
 *
 * - Reads never throw: a bad file yields the last valid config (or empty) plus a warning.
 * - Writes go through updateUserConfig (lock + re-read + atomic rename).
 * - withConfigSnapshot pins one config for the duration of an operation (AsyncLocalStorage).
 */

import fs from "node:fs";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import { getConfigDir } from "../utils/paths.js";

export interface UserConfig {
  version: 1;
  roles: Record<string, string>;
  prompts: Record<string, string>;
  auto: Record<string, boolean>;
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
    const parsed = SECTION_SCHEMAS[section].safeParse(obj[section]);
    if (parsed.success) {
      (config[section] as Record<string, unknown>) = parsed.data;
    } else {
      warnings.push(`config ${file}: section "${section}" is invalid and was ignored`);
    }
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

function writeAtomic(config: UserConfig, file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

export function saveUserConfig(config: UserConfig, file?: string): void {
  const target = path.resolve(file ?? getUserConfigPath());
  writeAtomic(config, target);
  lastValid.set(target, config);
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function acquireLock(lock: string): void {
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, "wx"));
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    try {
      if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
        fs.rmSync(lock, { force: true });
        continue;
      }
    } catch { /* lock vanished between open and stat: retry */ continue; }
    if (Date.now() >= deadline) throw new Error(`could not take config lock ${lock} within ${LOCK_TIMEOUT_MS} ms`);
    sleepSync(LOCK_RETRY_MS);
  }
}

/**
 * Locked read-modify-write. Re-reads the file inside the lock, so a stale object is never
 * written back. Throws (CLI path, not request path) if the file on disk is corrupt, rather
 * than overwrite the user's edit.
 */
export function updateUserConfig(mutate: (c: UserConfig) => UserConfig, file?: string): UserConfig {
  const target = path.resolve(file ?? getUserConfigPath());
  const lock = `${target}.lock`;
  acquireLock(lock);
  try {
    const cur = readAndParse(target);
    if (cur.failed) throw new Error(`${cur.warnings[0]}; fix or remove the file before updating`);
    const next = mutate(structuredClone(cur.config));
    writeAtomic(next, target);
    lastValid.set(target, next);
    return next;
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

/** Pin one config for the whole async operation (a tool call): later file edits are not seen. */
export async function withConfigSnapshot<T>(fn: () => Promise<T>): Promise<T> {
  const result = loadUserConfig();
  return snapshotStore.run({ result }, fn);
}

export function currentConfig(): UserConfig {
  return loadUserConfig().config;
}
