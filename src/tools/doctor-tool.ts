/**
 * Doctor Tool — zero-cost diagnostic for "why am I only seeing N tools?"
 *
 * Tools self-gate registration on API keys (src/tools/registry.ts), so a user
 * with one key silently sees a fraction of the full set with no explanation.
 * `doctor` makes the gating legible: detected keys, which tools are hidden and
 * why, the active profile and where it came from, and a concrete first step.
 *
 * Registers UNCONDITIONALLY (no API-key gate) — it costs nothing and is most
 * useful precisely when no keys are set.
 */

import { z } from "zod";
import { defineModelTool } from "./factory/define-model-tool.js";
import {
  hasGrokApiKey,
  hasOpenAIApiKey,
  hasPerplexityApiKey,
  hasGeminiApiKey,
  hasOpenRouterApiKey,
  hasLocalLLM,
  isProviderLocked,
} from "../utils/api-keys.js";
import { getActiveProfile, getProfileSource } from "../utils/tool-config.js";
import { toolRouter } from "./tool-router.js";
import { PROVIDER_GROUPS, PANEL_TOOLS } from "./provider-catalog.js";
import { canRunPanel, resolveRole, ROLES } from "../config/roles.js";
import { describeCandidate, findCandidates, findWarnings } from "../models/catalog.js";
import { readCatalogCache } from "../models/catalog-cache.js";
import { decideAuto } from "../models/auto-state.js";
import { buildRoleRows } from "../config/role-view.js";
import { getUserConfigPath, loadUserConfig } from "../config/user-config.js";
import { promptWarnings } from "../prompts/variants.js";

const RULE = "─".repeat(48);

/** One line per key provider: ✓/✗ plus the env var(s) that set it. */
function renderKeyStatus(): string {
  const rows = PROVIDER_GROUPS.map((g) => {
    const ok = g.available();
    const mark = ok ? "✓" : "✗";
    const label = g.label.padEnd(16);
    const hint = ok ? g.envHint : `set ${g.envHint}`;
    const note = g.note ? `  — ${g.note}` : "";
    return `  ${mark} ${label} (${hint})${note}`;
  });
  return rows.join("\n");
}

/**
 * ROLES: what THIS server process loaded (the call's config snapshot, i.e. the last valid
 * config) and its env — the same rows as `tachibot config`, built by the same function.
 */
function renderRoles(): { roles: string; warnings: string } {
  const loaded = loadUserConfig();
  const { rows, warnings: roleWarnings } = buildRoleRows(process.env, loaded.config);
  const wId = Math.max(4, ...rows.map((r) => r.id.length));
  const wVal = Math.max(9, ...rows.map((r) => r.value.length));
  const lines = [`  ${"role".padEnd(wId)}  ${"preferred".padEnd(wVal)}  ${"source".padEnd(7)}  effective`];
  for (const r of rows) {
    const eff = r.effective === null ? `none — ${r.reason ?? "unavailable"}` : r.effective === r.value ? "same" : `${r.effective}${r.reason ? ` — ${r.reason}` : ""}`;
    lines.push(`  ${r.id.padEnd(wId)}  ${r.value.padEnd(wVal)}  ${r.source.padEnd(7)}  ${eff}`);
    if (r.note) lines.push(`  ${" ".repeat(wId)}  -> ${r.note}`);
  }
  lines.push(`  Config file: ${getUserConfigPath()}`);
  try {
    // D1: mark a file on disk that differs from what this call runs on (picked up next call).
    const onDisk = loadUserConfig(getUserConfigPath()).config;
    if (JSON.stringify(onDisk) !== JSON.stringify(loaded.config)) {
      lines.push("  The file on disk differs from the config this call loaded; the next tool call picks it up.");
    }
  } catch { /* reading config never throws; belt and braces */ }
  const warnings = [...new Set([...loaded.warnings, ...roleWarnings, ...promptWarnings(process.env, loaded.config)])];
  return {
    roles: lines.join("\n"),
    warnings: warnings.length ? warnings.map((w) => `  ${w}`).join("\n") : "  None.",
  };
}

/** One line per panel tool; an unregistered panel states why. */
function renderPanels(): string {
  return PANEL_TOOLS.map((p) => {
    const c = canRunPanel(p);
    return c.ok
      ? `  ✓ ${p} (judge: ${c.judge}; ${c.participants.length} participant${c.participants.length === 1 ? "" : "s"})`
      : `  ✗ ${p} not registered: ${c.reason}`;
  }).join("\n");
}

/** Opt-in auto, one line per role that has it on: what runs, and why when it is the pin. */
function renderAuto(): string[] {
  const config = loadUserConfig().config;
  const on = ROLES.filter((r) => config.auto[r.id] === true);
  if (on.length === 0) return ["  Auto: off for every role (tachibot config set auto.all on lets the OpenRouter model roles follow their successor)."];
  return on.map((r) => {
    const d = decideAuto(r, process.env, config);
    const explicit = resolveRole(r.id, process.env, { ...config, auto: {} });
    if (explicit.source !== "default") return `  auto ${r.id}: ${explicit.value} is set by ${explicit.source}, which wins over auto`;
    return d.state === "active"
      ? `  auto ${r.id}: runs ${d.candidate} (pinned ${r.pinned})`
      : d.state === "pin" && d.runs
        ? `  auto ${r.id}: runs ${d.runs} — ${d.reason}`
        : `  auto ${r.id}: stays on ${r.pinned} — ${d.state === "pin" ? d.reason : "off"}`;
  });
}

/** MODEL FRESHNESS: from the on-disk cache only; doctor never touches the network. */
function renderModelFreshness(): string {
  if (isProviderLocked()) return "  Model listing refresh and `tachibot models` are disabled under the provider lock (no request made).";
  const cache = readCatalogCache();
  if (!cache) return "  No cache yet — run: tachibot models";
  const lines = [`  Listing cache age: ${cache.ageHours.toFixed(1)} h (fetched ${cache.fetchedAt.slice(0, 10)})`];
  const candidates = findCandidates(ROLES, cache.models);
  const warnings = findWarnings(ROLES, cache.models);
  for (const c of candidates) lines.push(`  ${describeCandidate(c)}`);
  for (const w of warnings) lines.push(`  ${w.roleId}: ${w.detail}`);
  if (candidates.length === 0 && warnings.length === 0) lines.push("  Every pin is listed; no newer candidate.");
  lines.push(...renderAuto());
  return lines.join("\n");
}

/**
 * "Try this first" — pick a concrete entry point from the keys that ARE set,
 * so the suggestion always actually works for this user.
 */
function suggestFirstStep(): string {
  const gemini = hasGeminiApiKey();
  const openrouter = hasOpenRouterApiKey();
  const grok = hasGrokApiKey();
  const perplexity = hasPerplexityApiKey();
  const openai = hasOpenAIApiKey();
  const local = hasLocalLLM();

  const anyKey = gemini || openrouter || grok || perplexity || openai || local;
  if (!anyKey) {
    return [
      "  No API keys detected — external tools can't run yet.",
      "  Add ONE key to your .env, then restart the MCP server:",
      "    • OPENROUTER_API_KEY unlocks the most tools (Qwen/Kimi/DeepSeek/GLM/…)",
      "    • or GOOGLE_API_KEY / XAI_API_KEY / OPENAI_API_KEY / PERPLEXITY_API_KEY",
      "  (think, focus, nextThought, tachi and doctor work with no key.)",
    ].join("\n");
  }

  // A Gemini judge + at least one juror-capable key = the jury is the best demo.
  if (gemini && (openrouter || grok || openai || perplexity)) {
    return '  jury  question="What\'s the best way to X?"   (parallel panel → Gemini synthesis)';
  }
  if (grok) {
    return '  tachi  query="how does X work?"   (auto-routes to Grok live search)';
  }
  if (perplexity) {
    return '  perplexity_ask  query="..."   (web-grounded answer with sources)';
  }
  if (openrouter) {
    return '  deepseek_reason  query="..."   (frontier open-weight reasoning)';
  }
  if (openai) {
    return '  openai_reason  query="..."   (OpenAI deep reasoning)';
  }
  if (gemini) {
    return '  gemini_brainstorm  query="..."   (fast ideation)';
  }
  // local only
  return '  local_query  query="..."   (offline, zero-cost via your local server)';
}

export const doctorTool = defineModelTool({
  name: "doctor",
  description:
    "Diagnose your TachiBot setup: which API keys are detected, which tools are available vs hidden (and why), the active profile, and a suggested first step. Zero-cost, needs no API key. Call it when tools seem missing.",
  parameters: z.object({}),
  execute: async (_args: Record<string, never>, context: any): Promise<string> => {
    context?.log?.info?.("Running TachiBot doctor diagnostic");

    // (a) API keys
    const keys = renderKeyStatus();

    // (b) Tool availability report from the router (available vs hidden + why)
    const routerStatus = toolRouter.getStatus();

    // Also summarize the key-gated tool count across ALL providers (the router
    // only covers a subset of categories), so the "hidden" story is complete.
    let gatedTotal = 0;
    let gatedHidden = 0;
    const hiddenByProvider: string[] = [];
    for (const g of PROVIDER_GROUPS) {
      gatedTotal += g.tools.length;
      const hidden = g.hiddenCount ? g.hiddenCount() : g.available() ? 0 : g.tools.length;
      if (hidden > 0) {
        gatedHidden += hidden;
        hiddenByProvider.push(`  ✗ ${g.label}: ${hidden} tool(s) hidden (set ${g.envHint})`);
      }
    }
    const gatedVisible = gatedTotal - gatedHidden;
    const hiddenSummary =
      hiddenByProvider.length > 0
        ? hiddenByProvider.join("\n")
        : "  All key-gated providers are configured — nothing hidden by missing keys.";

    // (c) Active profile + where it was resolved from
    const profile = getActiveProfile();
    const profileName = profile?.name ?? "default";
    const profileDesc = profile?.description ? `\n  ${profile.description}` : "";
    const profileFrom = getProfileSource();

    // (d) Try-this-first suggestion, tailored to available keys
    const suggestion = suggestFirstStep();

    // (e) Roles and config warnings, from this server's loaded config
    const roles = renderRoles();

    return [
      "TACHIBOT DOCTOR",
      "═".repeat(48),
      "",
      "API KEYS DETECTED",
      RULE,
      keys,
      "",
      "KEY-GATED TOOLS",
      RULE,
      `  Visible: ${gatedVisible}/${gatedTotal}  (${gatedHidden} hidden by missing keys)`,
      hiddenSummary,
      "  Note: think, focus, nextThought, tachi, doctor + workflow/prompt tools",
      "  are always on (no key needed); profile membership still applies.",
      "",
      "ROLES",
      RULE,
      roles.roles,
      "",
      "WARNINGS",
      RULE,
      roles.warnings,
      "",
      "PANEL TOOLS",
      RULE,
      renderPanels(),
      "",
      "MODEL FRESHNESS",
      RULE,
      renderModelFreshness(),
      "",
      "ACTIVE PROFILE",
      RULE,
      `  Profile: ${profileName}   (source: ${profileFrom})${profileDesc}`,
      "  Switch with TACHIBOT_PROFILE=<name> or activeProfile in tools.config.json.",
      "  Profiles: minimal, code_focus, research_power, balanced, heavy_coding, full.",
      "",
      "TOOL ROUTER STATUS",
      RULE,
      routerStatus,
      "",
      "TRY THIS FIRST",
      RULE,
      suggestion,
      "",
      "Run tachi (no query) for the full tool + skill catalog.",
    ].join("\n");
  },
});

/** Export for central registry (mirrors getTachiTools). */
export function getDoctorTools() {
  return [doctorTool];
}
