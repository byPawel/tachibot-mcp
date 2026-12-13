/**
 * OpenRouter model catalog: pure normalisation and comparison against the pinned role models.
 * No fs, no network. Read-only by design: it reports candidates and warnings, it never
 * changes a pin (a pin changes only after `tachibot models --probe <id>` succeeds).
 */

import type { RoleDef } from "../config/roles.js";

export class CatalogError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CatalogError";
  }
}

export interface CatalogModel {
  id: string;
  canonicalSlug?: string;
  created?: number;
  /** $ per million tokens */
  priceIn?: number;
  priceOut?: number;
  supportedParameters: string[];
  expiresAt?: string;
  aliasTarget?: string;
  /** Listed context window, tokens. */
  contextLength?: number;
  /** Listed maximum completion tokens. */
  maxOutput?: number;
}

export interface RoleCandidate {
  roleId: string;
  pinned: string;
  candidate: string;
  via: "alias" | "family";
  /** Both rows had a `created` date and the candidate's is greater. */
  newer: boolean;
  /** The pinned id is present in the listing. */
  pinnedListed: boolean;
  priceIn?: number;
  priceOut?: number;
  pinnedPriceIn?: number;
  pinnedPriceOut?: number;
  missingParams: string[];
  contextLength?: number;
  maxOutput?: number;
  pinnedContextLength?: number;
  pinnedMaxOutput?: number;
  /** The candidate's own expiration date, when the listing gives one. */
  expiresAt?: string;
  /**
   * Set for a successor found in a direct provider's own list: that list may publish no context
   * or output limit (OpenAI publishes neither, xAI no output limit), so an unknown limit does not
   * block there. A limit that IS known and smaller still does.
   */
  limitsOptional?: boolean;
}

export interface RoleWarning {
  roleId: string;
  pinned: string;
  kind: "not_listed" | "expiring";
  detail: string;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** "0.0000014" ($/token) -> 1.4 ($/M tokens), rounded against float noise. */
function perMillion(v: unknown): number | undefined {
  const n = typeof v === "string" || typeof v === "number" ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 1e6 * 1e4) / 1e4 : undefined;
}

const posInt = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);

export function normalizeListing(raw: unknown): CatalogModel[] {
  const data = (raw as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) throw new CatalogError("listing has no data array");
  const out: CatalogModel[] = [];
  for (const r of data as any[]) {
    const id = str(r?.id);
    if (!id) continue;
    const target = r?.alias_target;
    out.push({
      id,
      canonicalSlug: str(r.canonical_slug),
      created: typeof r.created === "number" ? r.created : undefined,
      priceIn: perMillion(r.pricing?.prompt),
      priceOut: perMillion(r.pricing?.completion),
      supportedParameters: Array.isArray(r.supported_parameters)
        ? r.supported_parameters.filter((p: unknown): p is string => typeof p === "string")
        : [],
      expiresAt: str(r.expiration_date),
      aliasTarget: typeof target === "string" ? str(target) : str(target?.slug),
      contextLength: posInt(r.context_length),
      maxOutput: posInt(r.top_provider?.max_completion_tokens),
    });
  }
  return out;
}

const sameModel = (a: CatalogModel | undefined, b: CatalogModel | undefined, fallbackA: string, fallbackB: string): boolean =>
  (a?.canonicalSlug ?? a?.id ?? fallbackA) === (b?.canonicalSlug ?? b?.id ?? fallbackB);

const isNewer = (cand: CatalogModel | undefined, pinned: CatalogModel | undefined): boolean =>
  cand?.created !== undefined && pinned?.created !== undefined && cand.created > pinned.created;

function candidateFor(role: RoleDef, byId: Map<string, CatalogModel>, bySlug: Map<string, CatalogModel>, catalog: CatalogModel[]):
  { id: string; row?: CatalogModel; via: "alias" | "family"; newer: boolean } | null {
  const prefix = role.listingPrefix ?? "";
  const pinnedId = prefix + role.pinned;
  const pinned = byId.get(pinnedId);

  if (role.alias) {
    const target = byId.get(role.alias)?.aliasTarget;
    if (!target) return null;
    const row = byId.get(target) ?? bySlug.get(target);
    const id = row?.id ?? target;
    if (pinned && sameModel(row, pinned, id, pinnedId)) return null;
    if (!pinned && id === pinnedId) return null;
    return { id, row, via: "alias", newer: isNewer(row, pinned) };
  }

  if (role.family) {
    const family = role.family;
    let best: CatalogModel | undefined;
    for (const m of catalog) {
      if (m.id.includes(":") || m.id.startsWith("~") || !family.test(m.id)) continue;
      if (!best || (m.created ?? 0) > (best.created ?? 0)) best = m;
    }
    if (!best) return null;
    if (pinned) {
      if (sameModel(best, pinned, best.id, pinnedId)) return null;
      if ((best.created ?? 0) <= (pinned.created ?? 0)) return null;
    }
    return { id: best.id, row: best, via: "family", newer: isNewer(best, pinned) };
  }
  return null;
}

export function findCandidates(roles: readonly RoleDef[], catalog: CatalogModel[]): RoleCandidate[] {
  const byId = new Map(catalog.map((m) => [m.id, m]));
  const bySlug = new Map<string, CatalogModel>();
  for (const m of catalog) if (m.canonicalSlug && !bySlug.has(m.canonicalSlug)) bySlug.set(m.canonicalSlug, m);

  const out: RoleCandidate[] = [];
  for (const role of roles) {
    if (role.kind !== "model") continue;
    const prefix = role.listingPrefix ?? "";
    const pinned = byId.get(prefix + role.pinned);
    const c = candidateFor(role, byId, bySlug, catalog);
    if (!c) continue;
    out.push({
      roleId: role.id,
      pinned: role.pinned,
      candidate: prefix && c.id.startsWith(prefix) ? c.id.slice(prefix.length) : c.id,
      via: c.via,
      newer: c.newer,
      pinnedListed: !!pinned,
      priceIn: c.row?.priceIn,
      priceOut: c.row?.priceOut,
      pinnedPriceIn: pinned?.priceIn,
      pinnedPriceOut: pinned?.priceOut,
      missingParams: pinned ? pinned.supportedParameters.filter((p) => !(c.row?.supportedParameters ?? []).includes(p)) : [],
      contextLength: c.row?.contextLength,
      maxOutput: c.row?.maxOutput,
      pinnedContextLength: pinned?.contextLength,
      pinnedMaxOutput: pinned?.maxOutput,
      expiresAt: c.row?.expiresAt,
    });
  }
  return out;
}

export function findWarnings(roles: readonly RoleDef[], catalog: CatalogModel[]): RoleWarning[] {
  const byId = new Map(catalog.map((m) => [m.id, m]));
  const out: RoleWarning[] = [];
  for (const role of roles) {
    if (role.kind !== "model") continue;
    const row = byId.get((role.listingPrefix ?? "") + role.pinned);
    if (!row) {
      const system = role.pinned.startsWith("typesafe/")
        ? " Jev models are served by System One and are often absent from the chat listing; this is expected."
        : "";
      out.push({
        roleId: role.id,
        pinned: role.pinned,
        kind: "not_listed",
        detail: `${role.pinned} is not in the OpenRouter listing; it may still answer as an alias.${system}`,
      });
    } else if (row.expiresAt) {
      out.push({ roleId: role.id, pinned: role.pinned, kind: "expiring", detail: `${role.pinned} expires on ${row.expiresAt}` });
    }
  }
  return out;
}

function price(i?: number, o?: number): string {
  return i === undefined || o === undefined ? "price n/a" : `$${i.toFixed(2)}/$${o.toFixed(2)}`;
}

/** One doctor/report line per candidate. */
export function describeCandidate(c: RoleCandidate): string {
  const what = c.newer
    ? `${c.candidate} is newer than ${c.pinned}`
    : !c.pinnedListed
      ? `${c.candidate} is listed; the pinned ${c.pinned} is not`
      : c.via === "alias"
        ? `the alias now points to ${c.candidate} (pinned: ${c.pinned})`
        : `${c.candidate} is listed (pinned: ${c.pinned})`;
  return `${c.roleId}: ${what} — ${price(c.priceIn, c.priceOut)}`;
}

/** Deterministic: the same inputs give the same text (a CI job updates one issue, never duplicates). */
export function renderCatalogReport(candidates: RoleCandidate[], warnings: RoleWarning[], fetchedAt: string): string {
  const lines: string[] = [`MODEL CATALOG (OpenRouter listing fetched ${fetchedAt.slice(0, 10)})`, ""];
  if (candidates.length === 0 && warnings.length === 0) {
    lines.push("Nothing to report: every pin is listed and no newer candidate was found.");
  }
  if (candidates.length > 0) {
    lines.push("CANDIDATES (the pin is NOT changed)");
    for (const c of candidates) {
      lines.push(`  ${describeCandidate(c)}  [via ${c.via}]`);
      lines.push(`    pinned price: ${price(c.pinnedPriceIn, c.pinnedPriceOut)}`);
      if (c.missingParams.length > 0) lines.push(`    missing parameters vs the pin: ${c.missingParams.join(", ")}`);
      lines.push(`    before changing the pin run: tachibot models --probe ${c.candidate}`);
    }
    lines.push("");
  }
  if (warnings.length > 0) {
    lines.push("WARNINGS");
    for (const w of warnings) lines.push(`  ${w.roleId} [${w.kind}]: ${w.detail}`);
  }
  return lines.join("\n").trimEnd();
}
