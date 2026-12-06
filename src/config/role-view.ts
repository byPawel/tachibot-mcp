/**
 * One row per role (preferred value, source, effective value, reason), shared by the config
 * screen (`tachibot config`, the shell's view) and `doctor` (the server's loaded config), so the
 * two can only differ in the env and config they are given. No I/O, no tool modules.
 */

import {
  ROLES,
  detectKeys,
  providerReachable,
  resolveEffective,
  resolveRole,
  type KeySet,
  type RoleDef,
  type RoleSource,
} from "./roles.js";
import type { UserConfig } from "./user-config.js";

export interface RoleRow {
  id: string;
  label: string;
  kind: RoleDef["kind"];
  /** What is set (env > file > pin): the preferred value. */
  value: string;
  source: RoleSource;
  /** What will actually run after availability and the provider lock; null = nothing can run. */
  effective: string | null;
  reason?: string;
  /** Extra line shown under the row (the search role at its default). */
  note?: string;
  pinned: string;
  provider: RoleDef["provider"];
  keyPresent: boolean;
  usedBy: string[];
  watchOnly: boolean;
  choices?: string[];
}

/** With the search role unset, each consumer keeps its own long-standing default. */
export const SEARCH_DEFAULT_VALUE = "per-tool default";
export const SEARCH_DEFAULT_NOTE = "tachi: grok → perplexity → gemini; scout: variant default (perplexity)";

/** The note for this env: Scout honours the legacy DEFAULT_SEARCH_PROVIDER=both itself. */
export function searchDefaultNote(env: NodeJS.ProcessEnv): string {
  return env.DEFAULT_SEARCH_PROVIDER?.trim().toLowerCase() === "both"
    ? "tachi: grok → perplexity → gemini; scout: both (DEFAULT_SEARCH_PROVIDER)"
    : SEARCH_DEFAULT_NOTE;
}

export function buildRoleRows(
  env: NodeJS.ProcessEnv,
  config: UserConfig,
  keys: KeySet = detectKeys(env),
): { rows: RoleRow[]; warnings: string[] } {
  const warnings: string[] = [];
  const rows = ROLES.map((def): RoleRow => {
    const eff = resolveEffective(def.id, keys, env, config);
    warnings.push(...resolveRole(def.id, env, config).warnings);
    const searchDefault = def.id === "search" && eff.source === "default";
    // "mixed" roles need the key of the provider currently chosen; a jury needs any listed juror.
    const keyPresent = def.id === "jury" || searchDefault
      ? eff.effective !== null
      : providerReachable(def.provider === "mixed" ? eff.preferred : def.provider, keys);
    const value = searchDefault ? SEARCH_DEFAULT_VALUE : eff.preferred;
    const effective = searchDefault && eff.effective !== null ? SEARCH_DEFAULT_VALUE : eff.effective;
    const reason = searchDefault && eff.effective !== null ? undefined : eff.reason;
    return {
      id: def.id,
      label: def.label,
      kind: def.kind,
      value,
      source: eff.source,
      effective,
      ...(reason ? { reason } : {}),
      ...(searchDefault ? { note: searchDefaultNote(env) } : {}),
      pinned: def.pinned,
      provider: def.provider,
      keyPresent,
      usedBy: [...def.usedBy],
      watchOnly: !!def.watchOnly,
      ...(def.choices ? { choices: [...def.choices] } : {}),
    };
  });
  return { rows, warnings };
}
