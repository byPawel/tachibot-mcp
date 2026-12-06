/**
 * `tachibot info` — which tool and model is the strongest pick for which job.
 *
 * Pure view/render functions over STRENGTHS plus the role resolver, so the screen shows both the
 * maintainer's recommendation and what would actually run from this shell. No network.
 */

import { ROLES, canRunPanel, detectKeys, providerReachable, resolveEffective } from "../config/roles.js";
import { loadUserConfig, getUserConfigPath, type UserConfig } from "../config/user-config.js";
import { SEARCH_DEFAULT_VALUE, searchDefaultNote } from "../config/role-view.js";
import { STRENGTHS, STRENGTHS_AS_OF, type Pick, type Strength } from "../config/strengths.js";
import { prepareCliEnv } from "./cli-env.js";

export interface InfoPick {
  tool: string;
  why: string;
  pinnedModel?: string;
  effectiveModel?: string;
  repointed: boolean;
  keyPresent: boolean;
  /** Why the tool cannot run from here (panels), when it cannot. */
  unavailableReason?: string;
}

export interface InfoEntry {
  task: string;
  title: string;
  kind: Strength["kind"];
  basis: Strength["basis"];
  asOf?: string;
  note?: string;
  /** Live resolution of the entry's context role (e.g. the default search provider). */
  context?: { label: string; preferred: string; effective: string | null; note?: string };
  best: InfoPick;
  alternatives: InfoPick[];
}

export interface InfoView {
  asOf: string;
  entries: InfoEntry[];
  envFile?: string | null;
}

function resolvePick(p: Pick, env: NodeJS.ProcessEnv, config: UserConfig | undefined): InfoPick {
  const keys = detectKeys(env);
  const base = { tool: p.tool, why: p.why };
  if (p.panel) {
    const cap = canRunPanel(p.panel, keys, env, config);
    return { ...base, repointed: false, keyPresent: cap.ok, ...(cap.ok ? {} : { unavailableReason: cap.reason ?? "cannot run" }) };
  }
  if (!p.roleId) {
    return { ...base, repointed: false, keyPresent: providerReachable(p.provider ?? "openrouter", keys) };
  }
  const def = ROLES.find((r) => r.id === p.roleId);
  const eff = resolveEffective(p.roleId, keys, env, config);
  const keyPresent = providerReachable(def?.provider === "mixed" ? eff.preferred : (def?.provider ?? "openrouter"), keys);
  // A model is shown only when a role that governs THIS tool exists.
  if (def?.kind !== "model" || !def.usedBy.includes(p.tool)) return { ...base, repointed: false, keyPresent };
  return {
    ...base,
    pinnedModel: def.pinned,
    effectiveModel: eff.preferred,
    repointed: eff.preferred !== def.pinned,
    keyPresent,
  };
}

function contextOf(roleId: string, env: NodeJS.ProcessEnv, config: UserConfig | undefined): NonNullable<InfoEntry["context"]> {
  const eff = resolveEffective(roleId, detectKeys(env), env, config);
  const label = ROLES.find((r) => r.id === roleId)?.label ?? roleId;
  // An unset search role is not "perplexity": each tool keeps its own default (same text as the config screen).
  if (roleId === "search" && eff.source === "default") {
    return { label, preferred: SEARCH_DEFAULT_VALUE, effective: eff.effective === null ? null : SEARCH_DEFAULT_VALUE, note: searchDefaultNote(env) };
  }
  return { label, preferred: eff.preferred, effective: eff.effective };
}

export function buildInfoView(env: NodeJS.ProcessEnv = process.env, config?: UserConfig): InfoView {
  return {
    asOf: STRENGTHS_AS_OF,
    entries: STRENGTHS.map((s) => ({
      task: s.task,
      title: s.title,
      kind: s.kind,
      basis: s.basis,
      ...(s.asOf ? { asOf: s.asOf } : {}),
      ...(s.note ? { note: s.note } : {}),
      ...(s.contextRole ? { context: contextOf(s.contextRole, env, config) } : {}),
      best: resolvePick(s.best, env, config),
      alternatives: s.alternatives.map((a) => resolvePick(a, env, config)),
    })),
  };
}

function pickLines(p: InfoPick, label: string): string[] {
  const mark = p.keyPresent ? " " : "!";
  const model = p.effectiveModel ? `  (${p.effectiveModel})` : "";
  const reason = p.unavailableReason ? `  [cannot run here: ${p.unavailableReason}]` : "";
  const out = [`${mark} ${label} ${p.tool}${model}${reason}`, `      ${p.why}`];
  if (p.repointed) {
    out.push(`      Recommendation was written for ${p.pinnedModel} and the role now runs ${p.effectiveModel}.`);
  }
  return out;
}

function entryLines(e: InfoEntry): string[] {
  const when = e.asOf ? `as of ${e.asOf}` : "undated";
  const out = [`${e.title}   [${e.task}; ${e.basis}, ${when}]`, ...pickLines(e.best, e.kind === "ranked" ? "best:" : "use: ")];
  for (const a of e.alternatives) out.push(...pickLines(a, "also:"));
  if (e.context) {
    out.push(`      Here the default ${e.context.label.toLowerCase()} is ${e.context.preferred}${e.context.effective && e.context.effective !== e.context.preferred ? `, resolving to ${e.context.effective}` : e.context.effective === null ? " (not available from here)" : ""}${e.context.note ? ` (${e.context.note})` : ""}.`);
  }
  if (e.note) out.push(`      Note: ${e.note}`);
  return out;
}

const CAVEAT =
  "! = the provider key for that tool is missing. Keys are read from this shell and the server .env; keys set only in an MCP client's env block are not visible here, so ! can be a false alarm; run the doctor tool inside the client for the server's own view.";

export function renderInfoScreen(view: InfoView): string {
  const out = [
    "TACHIBOT INFO   the maintainer's notes; each entry shows its own date (undated where the source gives none). Not a live benchmark.",
    "Newer models: tachibot models   ·   Change a role: tachibot config   ·   One job: tachibot info <task>",
    "",
  ];
  for (const e of view.entries) out.push(...entryLines(e), "");
  out.push(CAVEAT);
  return out.join("\n");
}

export interface InfoCliOptions {
  envPath?: string;
  /** Tests: skip loading the server .env. */
  noEnvLoad?: boolean;
}

/** Entry point for `tachibot info [task] [--json]`. Returns the exit code. */
export async function runInfoCli(argv: string[], opts: InfoCliOptions = {}): Promise<number> {
  if (!opts.noEnvLoad) {
    prepareCliEnv(opts.envPath);
  }
  const json = argv.includes("--json");
  const rest = argv.filter((a) => a !== "--json");
  const taskId = rest[0];
  const view = buildInfoView(process.env, loadUserConfig(getUserConfigPath()).config);

  let entries = view.entries;
  if (taskId) {
    entries = view.entries.filter((e) => e.task === taskId);
    if (entries.length === 0) {
      console.error(`Unknown task "${taskId}". Tasks: ${view.entries.map((e) => e.task).join(", ")}`);
      return 1;
    }
  }
  const shown: InfoView = { ...view, entries };
  console.log(json ? JSON.stringify(shown, null, 2) : renderInfoScreen(shown));
  return 0;
}
