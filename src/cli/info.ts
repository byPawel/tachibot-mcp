/**
 * `tachibot info` — which tool and model is the strongest pick for which job.
 *
 * Pure view/render functions over STRENGTHS plus the role resolver, so the screen shows both the
 * maintainer's recommendation and what would actually run from this shell. No network.
 */

import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { ROLES, detectKeys, providerReachable, resolveEffective } from "../config/roles.js";
import { loadUserConfig, getUserConfigPath, type UserConfig } from "../config/user-config.js";
import { STRENGTHS, STRENGTHS_AS_OF, type Pick, type Strength } from "../config/strengths.js";
import { loadServerEnv } from "../utils/load-env.js";

export interface InfoPick {
  tool: string;
  why: string;
  pinnedModel?: string;
  effectiveModel?: string;
  repointed: boolean;
  keyPresent: boolean;
}

export interface InfoEntry {
  task: string;
  title: string;
  basis: Strength["basis"];
  asOf: string;
  note?: string;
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
  if (!p.roleId) {
    return { ...base, repointed: false, keyPresent: providerReachable(p.provider ?? "openrouter", keys) };
  }
  const def = ROLES.find((r) => r.id === p.roleId);
  const eff = resolveEffective(p.roleId, keys, env, config);
  const keyPresent = p.roleId === "jury"
    ? eff.effective !== null
    : providerReachable(def?.provider === "mixed" ? eff.preferred : (def?.provider ?? "openrouter"), keys);
  if (def?.kind !== "model") return { ...base, repointed: false, keyPresent };
  return {
    ...base,
    pinnedModel: def.pinned,
    effectiveModel: eff.preferred,
    repointed: eff.preferred !== def.pinned,
    keyPresent,
  };
}

export function buildInfoView(env: NodeJS.ProcessEnv = process.env, config?: UserConfig): InfoView {
  return {
    asOf: STRENGTHS_AS_OF,
    entries: STRENGTHS.map((s) => ({
      task: s.task,
      title: s.title,
      basis: s.basis,
      asOf: s.asOf,
      ...(s.note ? { note: s.note } : {}),
      best: resolvePick(s.best, env, config),
      alternatives: s.alternatives.map((a) => resolvePick(a, env, config)),
    })),
  };
}

function pickLines(p: InfoPick, label: string): string[] {
  const mark = p.keyPresent ? " " : "!";
  const model = p.effectiveModel ? `  (${p.effectiveModel})` : "";
  const out = [`${mark} ${label} ${p.tool}${model}`, `      ${p.why}`];
  if (p.repointed) {
    out.push(`      Recommendation was written for ${p.pinnedModel} and the role now runs ${p.effectiveModel}.`);
  }
  return out;
}

function entryLines(e: InfoEntry): string[] {
  const out = [`${e.title}   [${e.task}; ${e.basis}, as of ${e.asOf}]`, ...pickLines(e.best, "best:")];
  for (const a of e.alternatives) out.push(...pickLines(a, "also:"));
  if (e.note) out.push(`      Note: ${e.note}`);
  return out;
}

const CAVEAT =
  "! = the provider key for that tool is missing. Keys are read from this shell and the server .env; keys set only in an MCP client's env block are not visible here, so ! can be a false alarm; run the doctor tool inside the client for the server's own view.";

export function renderInfoScreen(view: InfoView): string {
  const out = [
    `TACHIBOT INFO   the maintainer's picks as of ${view.asOf}; not a live benchmark.`,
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
    const here = path.dirname(fileURLToPath(import.meta.url));
    loadServerEnv(opts.envPath ?? path.resolve(here, "../../../.env"));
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
