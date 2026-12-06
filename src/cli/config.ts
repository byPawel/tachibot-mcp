/**
 * `tachibot config` — list, get, set, reset roles and prompt styles; show the screen; print a
 * rendered prompt.
 *
 * Every decision lives in a pure exported function (buildConfigView, renderConfigScreen,
 * runConfigCommand) so tests need no TTY. The interactive menu is thin glue over them and takes
 * an injected readline interface. Every write goes through updateUserConfig (lock + re-read).
 * Nothing here touches the network. The CLI is a separate process from the MCP server: it
 * reports the file on disk and this shell's environment.
 */

import * as fs from "node:fs";
import os from "node:os";
import * as readline from "node:readline/promises";
import {
  ROLES,
  detectKeys,
  providerReachable,
  resolveEffective,
  resolveRole,
  validateRoleValue,
  type RoleDef,
  type RoleSource,
} from "../config/roles.js";
import { deploymentNameError, getUserConfigPath, loadUserConfig, updateUserConfig, type UserConfig } from "../config/user-config.js";
import { OPENAI_MODELS } from "../config/model-constants.js";
import { resolveAzureDeployments } from "../utils/openai-transport.js";
import { PROMPT_ROLES, PROMPT_VARIANTS, promptWarnings, resolvePromptVariant, type PromptRole } from "../prompts/variants.js";
import { PROMPT_BUILDERS } from "../prompts/builders.js";
import { getAzureOpenAIConfig, isAzureOpenAISelected } from "../utils/api-keys.js";
import { isGatewayEnabled } from "../utils/openrouter-gateway.js";
import { loadServerEnv } from "../utils/load-env.js";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export interface ConfigIO {
  out: (s: string) => void;
  file: string;
  env: NodeJS.ProcessEnv;
  /** The server .env that was loaded into `env` (null: none found). Only used for the screen's footer. */
  envFile?: string | null;
}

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
  pinned: string;
  provider: RoleDef["provider"];
  keyPresent: boolean;
  usedBy: string[];
  watchOnly: boolean;
  choices?: string[];
}

export interface PromptRow {
  role: PromptRole;
  value: string;
  source: "env" | "config" | "default";
  choices: { id: string; label: string }[];
}

export interface EndpointRow {
  provider: string;
  transport: string;
  note?: string;
}

export interface AzureDeploymentRow {
  model: string;
  deployment: string | null;
  source: "env" | "config" | "unmapped";
}

export interface ConfigView {
  file: string;
  roles: RoleRow[];
  endpoints: EndpointRow[];
  prompts: PromptRow[];
  warnings: string[];
  envFile: string | null;
  /** Present only when Azure is selected (TACHI_OPENAI_TRANSPORT=azure or the provider lock). */
  azure?: { selected: boolean; usable: boolean; deployments: AzureDeploymentRow[] };
}

const GATEWAY_NOTE = "gateway: chat completions only — no reasoning effort, no live search, 4000-token default";

function endpointRows(env: NodeJS.ProcessEnv): EndpointRow[] {
  const gw = isGatewayEnabled(env);
  const gated = (provider: string): EndpointRow =>
    gw ? { provider, transport: "openrouter gateway", note: GATEWAY_NOTE } : { provider, transport: "direct" };
  return [
    isAzureOpenAISelected(env) ? { provider: "OpenAI", transport: "azure" } : gated("OpenAI"),
    gated("Grok"),
    gated("Gemini"),
    { provider: "Perplexity", transport: "direct" },
    ...["Kimi", "Qwen", "DeepSeek", "GLM", "MiniMax", "StepFun", "Jev"].map((provider) => ({ provider, transport: "openrouter" })),
  ];
}

/** Every OpenAI model id the tools can send: role values in use first, then the constants (incl. fallbacks). */
function openAIModelIds(env: NodeJS.ProcessEnv, config: UserConfig): string[] {
  const inUse = ["model.openai_flagship", "model.jury_openai"].map((id) => resolveRole(id, env, config).value);
  return [...new Set([...inUse, ...Object.values(OPENAI_MODELS)])];
}

function azureView(env: NodeJS.ProcessEnv, config: UserConfig): ConfigView["azure"] {
  if (!isAzureOpenAISelected(env)) return undefined;
  const { map, source } = resolveAzureDeployments(env, config);
  return {
    selected: true,
    usable: !!getAzureOpenAIConfig(env),
    deployments: openAIModelIds(env, config).map((model) => ({
      model,
      deployment: map.get(model) ?? null,
      source: source[model] ?? "unmapped",
    })),
  };
}

export function buildConfigView(io: ConfigIO): ConfigView {
  const loaded = loadUserConfig(io.file);
  const config = loaded.config;
  const keys = detectKeys(io.env);
  const warnings: string[] = [...loaded.warnings];

  const roles: RoleRow[] = ROLES.map((def) => {
    const eff = resolveEffective(def.id, keys, io.env, config);
    warnings.push(...resolveRole(def.id, io.env, config).warnings);
    // "mixed" roles need the key of the provider currently chosen; a jury needs any listed juror.
    const keyPresent = def.id === "jury"
      ? eff.effective !== null
      : providerReachable(def.provider === "mixed" ? eff.preferred : def.provider, keys);
    return {
      id: def.id,
      label: def.label,
      kind: def.kind,
      value: eff.preferred,
      source: eff.source,
      effective: eff.effective,
      ...(eff.reason ? { reason: eff.reason } : {}),
      pinned: def.pinned,
      provider: def.provider,
      keyPresent,
      usedBy: [...def.usedBy],
      watchOnly: !!def.watchOnly,
      ...(def.choices ? { choices: [...def.choices] } : {}),
    };
  });

  const prompts: PromptRow[] = PROMPT_ROLES.map((role) => {
    const r = resolvePromptVariant(role, io.env, config);
    return {
      role,
      value: r.variant.id,
      source: r.source,
      choices: PROMPT_VARIANTS[role].map((v) => ({ id: v.id, label: v.label })),
    };
  });
  warnings.push(...promptWarnings(io.env, config));

  const azure = azureView(io.env, config);
  return {
    file: io.file, roles, endpoints: endpointRows(io.env), prompts, warnings: [...new Set(warnings)], envFile: io.envFile ?? null,
    ...(azure ? { azure } : {}),
  };
}

// ---------------------------------------------------------------------------
// Screen
// ---------------------------------------------------------------------------

function tilde(p: string): string {
  const home = os.homedir();
  return home && p.startsWith(home) ? "~" + p.slice(home.length) : p;
}

function usedByText(row: RoleRow): string {
  const names = row.usedBy.map((n) => (row.id === "search" && n === "scout" ? "scout (perplexity/grok only)" : n));
  const shown = names.slice(0, 2).join(", ");
  return names.length > 2 ? `${shown} +${names.length - 2}` : shown;
}

function pad(s: string, n: number): string {
  return s.length >= n ? s : s + " ".repeat(n - s.length);
}

function roleSection(title: string, rows: RoleRow[], usedByHeader: string): string[] {
  const valueOf = (r: RoleRow) => (r.watchOnly ? `${r.value}  (watch only)` : r.value);
  const wId = Math.max(4, ...rows.map((r) => r.id.length));
  const wVal = Math.max(5, ...rows.map((r) => valueOf(r).length));
  const wSrc = Math.max(6, ...rows.map((r) => r.source.length));
  const lines = [title, `  ${pad("role", wId)}  ${pad("value", wVal)}  ${pad("source", wSrc)}  key  ${usedByHeader}`];
  for (const r of rows) {
    lines.push(
      `${r.keyPresent ? " " : "!"} ${pad(r.id, wId)}  ${pad(valueOf(r), wVal)}  ${pad(r.source, wSrc)}  ${pad(r.keyPresent ? "ok" : "--", 3)}  ${usedByText(r)}`,
    );
    if (r.effective === null) {
      lines.push(`    -> will not run: ${r.reason ?? "unavailable"}`);
    } else if (r.effective !== r.value) {
      lines.push(`    -> runs as ${r.effective}${r.reason ? `: ${r.reason}` : ""}`);
    }
  }
  return lines;
}

function azureSection(azure: NonNullable<ConfigView["azure"]>): string[] {
  const wModel = Math.max(...azure.deployments.map((d) => d.model.length));
  const lines = ["AZURE DEPLOYMENTS"];
  if (!azure.usable) lines.push("  Azure is selected but AZURE_OPENAI_ENDPOINT / credential are missing or unusable; OpenAI tools will not run.");
  for (const d of azure.deployments) {
    const target = d.deployment === null ? "unmapped — sent as-is" : `${d.deployment}  (${d.source})`;
    lines.push(`  ${pad(d.model, wModel)}  ${target}`);
  }
  lines.push("  Azure addresses a deployment name, not a model id: an unmapped id is a 404 unless a deployment has that exact name. Map: tachibot config azure map <model-id> <deployment>");
  return lines;
}

export function renderConfigScreen(view: ConfigView): string {
  const rows = (kind: "model" | "other") => view.roles.filter((r) => (kind === "model") === (r.kind === "model"));
  const out: string[] = [`TACHIBOT CONFIG   ${tilde(view.file)}`, ""];

  out.push(...roleSection("WHO DOES WHAT", rows("other"), "used by"), "");
  out.push(...roleSection("MODELS", rows("model"), "used by (shares this model)"), "");

  const wProv = Math.max(...view.endpoints.map((e) => e.provider.length));
  out.push("ENDPOINTS");
  for (const e of view.endpoints) out.push(`  ${pad(e.provider, wProv)}  ${e.transport}`);
  const note = view.endpoints.find((e) => e.note)?.note;
  if (note) out.push(`  ${note}`);
  out.push("");

  if (view.azure) out.push(...azureSection(view.azure), "");

  const wRole = Math.max(...view.prompts.map((p) => p.role.length));
  const wVal = Math.max(...view.prompts.map((p) => p.value.length));
  out.push("PROMPT STYLES");
  for (const p of view.prompts) out.push(`  ${pad(p.role, wRole)}  ${pad(p.value, wVal)}  ${p.source}`);
  out.push("");

  if (view.warnings.length > 0) {
    out.push("WARNINGS", ...view.warnings.map((w) => `  ${w}`), "");
  }

  out.push(
    "! = the provider key for that row is missing. 'used by (shares this model)' lists tools on the same pinned model; only the role named in the row is changed by setting it.",
    "Change: tachibot config set roles.judge openai   ·   Menu: tachibot config   ·   Prompt text: tachibot config prompts <tool>   ·   Which tool for which job: tachibot info",
    `Keys read from: ${view.envFile ? `this shell and the server .env (${tilde(view.envFile)})` : "this shell; no server .env found"}. Keys set only in an MCP client's env block are not visible here, so ! can be a false alarm; run the doctor tool inside the client for the server's own view.`,
    "Shows the config file on disk; a running server picks a change up on its next tool call.",
  );
  return out.join("\n");
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

type KeyRef = { section: "roles"; id: string; def: RoleDef } | { section: "prompts"; id: PromptRole };

function parseKey(key: string): KeyRef | string {
  const dot = key.indexOf(".");
  const section = dot < 0 ? key : key.slice(0, dot);
  const id = dot < 0 ? "" : key.slice(dot + 1);
  if (section === "roles") {
    const def = ROLES.find((r) => r.id === id);
    return def ? { section, id, def } : `unknown role "${id}"; roles: ${ROLES.map((r) => r.id).join(", ")}`;
  }
  if (section === "prompts") {
    return (PROMPT_ROLES as string[]).includes(id)
      ? { section, id: id as PromptRole }
      : `unknown prompt role "${id}"; prompt roles: ${PROMPT_ROLES.join(", ")}`;
  }
  return `unknown key "${key}"; keys are roles.<id> or prompts.<role>`;
}

const USAGE = [
  "usage: tachibot config [command]",
  "  (no command)           interactive menu in a terminal, otherwise list",
  "  list [--json]          show every role, endpoint and prompt style",
  "  get <key>              show one value (roles.<id> or prompts.<role>)",
  "  set <key> <value>      validate, then write to the config file",
  "  reset [<key>]          remove one key, or all roles and prompts, from the file",
  "  azure                  show Azure deployment mappings (names only; endpoint and keys stay in the environment)",
  "  azure map <model-id> <deployment>   map a model id to an Azure deployment name",
  "  azure unmap <model-id> remove a mapping",
  "  prompts [<tool>]       list prompt builders, or print the rendered prompt for a tool",
].join("\n");

/** One line: the value, where it comes from, and what actually runs when that differs. */
function describe(ref: KeyRef, io: ConfigIO, config: UserConfig): string {
  if (ref.section === "prompts") {
    const r = resolvePromptVariant(ref.id, io.env, config);
    return `prompts.${ref.id} = ${r.variant.id}  [${r.source}]`;
  }
  const eff = resolveEffective(ref.id, detectKeys(io.env), io.env, config);
  let line = `roles.${ref.id} = ${eff.preferred}  [${eff.source}]`;
  if (eff.effective === null) line += `; effective: none — ${eff.reason ?? "unavailable"}`;
  else if (eff.effective !== eff.preferred) line += `; effective: ${eff.effective}${eff.reason ? ` — ${eff.reason}` : ""}`;
  return line;
}

/** Name of the env var that currently overrides the file for this key, if one is in effect. */
function overridingEnv(ref: KeyRef, io: ConfigIO, config: UserConfig): string | null {
  if (ref.section === "prompts") {
    return resolvePromptVariant(ref.id, io.env, config).source === "env" ? `TACHI_PROMPT_${ref.id.toUpperCase()}` : null;
  }
  if (resolveRole(ref.id, io.env, config).source !== "env") return null;
  return ref.def.env.find((n) => io.env[n]?.trim()) ?? null;
}

function cmdList(args: string[], io: ConfigIO): number {
  const view = buildConfigView(io);
  io.out(args.includes("--json") ? JSON.stringify(view, null, 2) : renderConfigScreen(view));
  return 0;
}

function cmdGet(args: string[], io: ConfigIO): number {
  if (args.length !== 1) { io.out("usage: tachibot config get <key>"); return 1; }
  const ref = parseKey(args[0]);
  if (typeof ref === "string") { io.out(`error: ${ref}`); return 1; }
  io.out(describe(ref, io, loadUserConfig(io.file).config));
  return 0;
}

const KEY_SHAPED = /^(sk-|xai-|AIza|pplx-)/i;

function cmdSet(args: string[], io: ConfigIO): number {
  if (args.length < 2) { io.out("usage: tachibot config set <key> <value>"); return 1; }
  const ref = parseKey(args[0]);
  if (typeof ref === "string") { io.out(`error: ${ref}`); return 1; }
  const raw = args.slice(1).join(" ").trim();
  if (KEY_SHAPED.test(raw)) {
    io.out("error: that value looks like an API key; the config file never holds credentials (set keys in the environment or .env)");
    return 1;
  }

  // Validate everything before touching the file.
  let value = raw;
  if (ref.section === "roles") {
    const err = validateRoleValue(ref.id, raw);
    if (err) { io.out(`error: ${err}`); return 1; }
    if (ref.def.kind === "choice") value = raw.toLowerCase();
  } else {
    const known = PROMPT_VARIANTS[ref.id].map((v) => v.id);
    if (!known.includes(raw)) {
      io.out(`error: unknown ${ref.id} prompt "${raw}"; choices: ${known.join(", ")}`);
      return 1;
    }
  }

  const next = updateUserConfig(
    (c) => ({ ...c, [ref.section]: { ...c[ref.section], [ref.id]: value } }),
    io.file,
  );
  io.out(`set ${describe(ref, io, next)}`);
  const envName = overridingEnv(ref, io, next);
  if (envName) io.out(`note: ${envName} in this shell overrides the file value; the file takes effect where it is unset`);
  return 0;
}

function cmdReset(args: string[], io: ConfigIO): number {
  if (args.length > 1) { io.out("usage: tachibot config reset [<key>]"); return 1; }
  let ref: KeyRef | null = null;
  if (args.length === 1) {
    const parsed = parseKey(args[0]);
    if (typeof parsed === "string") { io.out(`error: ${parsed}`); return 1; }
    ref = parsed;
  }
  const current = fs.existsSync(io.file) ? loadUserConfig(io.file).config : null;
  const isSet = current && (ref ? ref.id in current[ref.section] : Object.keys(current.roles).length + Object.keys(current.prompts).length > 0);
  if (!isSet) {
    io.out("nothing to reset");
    return 0;
  }
  const next = updateUserConfig((c) => {
    if (!ref) return { ...c, roles: {}, prompts: {} };
    const { [ref.id]: _removed, ...rest } = c[ref.section];
    return { ...c, [ref.section]: rest };
  }, io.file);
  io.out(ref ? `reset ${describe(ref, io, next)}` : "reset: all roles and prompts removed from the file");
  return 0;
}

const MODEL_ID = /^[A-Za-z0-9._:/-]+$/;

function cmdAzure(args: string[], io: ConfigIO): number {
  const [sub, ...rest] = args;
  if (sub === undefined) {
    const config = loadUserConfig(io.file).config;
    const selected = isAzureOpenAISelected(io.env);
    const { map, source } = resolveAzureDeployments(io.env, config);
    const lines = [selected
      ? "Azure is selected in this shell."
      : "Azure is not selected in this shell (set TACHI_OPENAI_TRANSPORT=azure or the provider lock); mappings have no effect until it is."];
    if (map.size === 0) lines.push("no deployments mapped");
    for (const [model, name] of map) lines.push(`  ${model} -> ${name}  (${source[model]})`);
    io.out(lines.join("\n"));
    return 0;
  }
  if (sub === "map") {
    if (rest.length !== 2) { io.out("usage: tachibot config azure map <model-id> <deployment>"); return 1; }
    const [model, name] = rest;
    if (!MODEL_ID.test(model) || model === "__proto__") { io.out(`error: "${model}" is not a model id`); return 1; }
    const bad = deploymentNameError(name);
    if (bad) {
      io.out(`error: deployment name ${bad}; the config file holds deployment names only (endpoint and keys stay in the environment)`);
      return 1;
    }
    const known = openAIModelIds(io.env, loadUserConfig(io.file).config);
    updateUserConfig((c) => ({ ...c, azure: { ...c.azure, deployments: { ...c.azure?.deployments, [model]: name } } }), io.file);
    io.out(`mapped ${model} -> ${name}`);
    if (!known.includes(model)) {
      io.out(`warning: no OpenAI role or model constant uses "${model}"; the mapping is saved but nothing will send that id (known: ${known.join(", ")})`);
    }
    if (io.env.AZURE_OPENAI_DEPLOYMENTS?.split(",").some((p) => p.split("=")[0]?.trim() === model)) {
      io.out(`note: AZURE_OPENAI_DEPLOYMENTS in this shell maps ${model} too and wins over the file`);
    }
    if (!isAzureOpenAISelected(io.env)) io.out("note: Azure is not selected in this shell, so the mapping has no effect yet");
    return 0;
  }
  if (sub === "unmap") {
    if (rest.length !== 1) { io.out("usage: tachibot config azure unmap <model-id>"); return 1; }
    const current = loadUserConfig(io.file).config.azure?.deployments ?? {};
    if (!Object.prototype.hasOwnProperty.call(current, rest[0])) { io.out(`${rest[0]} is not mapped in the file`); return 0; }
    updateUserConfig((c) => {
      const { [rest[0]]: _gone, ...left } = c.azure?.deployments ?? {};
      return { ...c, azure: { ...c.azure, deployments: left } };
    }, io.file);
    io.out(`unmapped ${rest[0]}`);
    return 0;
  }
  io.out(`error: unknown azure command "${sub}"\n${USAGE}`);
  return 1;
}

function cmdPrompts(args: string[], io: ConfigIO): number {
  const names = Object.keys(PROMPT_BUILDERS);
  if (args.length === 0) {
    io.out(["Prompt builders (tachibot config prompts <tool>):", ...names.map((n) => `  ${n}`)].join("\n"));
    return 0;
  }
  const build = Object.prototype.hasOwnProperty.call(PROMPT_BUILDERS, args[0]) ? PROMPT_BUILDERS[args[0]] : undefined;
  if (!build) {
    io.out(`error: unknown tool "${args[0]}"; known: ${names.join(", ")}`);
    return 1;
  }
  // The builders read the config through currentConfig(); point it at this run's file.
  const prev = process.env.TACHI_CONFIG_FILE;
  process.env.TACHI_CONFIG_FILE = io.file;
  try {
    io.out(build());
  } finally {
    if (prev === undefined) delete process.env.TACHI_CONFIG_FILE;
    else process.env.TACHI_CONFIG_FILE = prev;
  }
  return 0;
}

export function runConfigCommand(argv: string[], io: ConfigIO): number {
  const [cmd, ...args] = argv;
  try {
    switch (cmd) {
      case "list": return cmdList(args, io);
      case "get": return cmdGet(args, io);
      case "set": return cmdSet(args, io);
      case "reset": return cmdReset(args, io);
      case "prompts": return cmdPrompts(args, io);
      case "azure": return cmdAzure(args, io);
      case "help": case "--help": case "-h": io.out(USAGE); return 0;
      default:
        io.out(`error: unknown command "${cmd}"\n${USAGE}`);
        return 1;
    }
  } catch (e) {
    io.out(`error: ${(e as Error).message}`);
    return 1;
  }
}

// ---------------------------------------------------------------------------
// Interactive menu
// ---------------------------------------------------------------------------

/** The slice of a readline interface the menu needs; the caller owns its lifecycle. */
export interface MenuReadline {
  question(prompt: string): Promise<string>;
}

interface MenuItem {
  key: string;
  current: string;
  choices: string[] | null;
  hint: string;
}

function menuItems(view: ConfigView): MenuItem[] {
  const roles = view.roles
    .filter((r) => !r.watchOnly)
    .map((r): MenuItem => ({
      key: `roles.${r.id}`,
      current: `${r.value} (${r.source})`,
      choices: r.kind === "choice" ? (r.choices ?? null) : null,
      hint: r.kind === "list" ? `comma-separated, from: ${(r.choices ?? []).join(", ")}` : r.kind === "model" ? "model id" : "",
    }));
  const prompts = view.prompts.map((p): MenuItem => ({
    key: `prompts.${p.role}`,
    current: `${p.value} (${p.source})`,
    choices: p.choices.map((c) => c.id),
    hint: "",
  }));
  return [...roles, ...prompts];
}

async function ask(rl: MenuReadline, prompt: string): Promise<string | null> {
  try {
    return (await rl.question(prompt)).trim();
  } catch {
    return null; // input closed
  }
}

/** Loops until `q` (or the input closes). Never creates its own readline interface. */
export async function runConfigMenu(io: ConfigIO, rl: MenuReadline): Promise<void> {
  for (;;) {
    const view = buildConfigView(io);
    io.out(renderConfigScreen(view));
    const items = menuItems(view);
    io.out("\nChange which setting?");
    items.forEach((it, i) => io.out(`  ${String(i + 1).padStart(2)}) ${it.key}  ${it.current}`));

    const pick = await ask(rl, "\nNumber, or q to quit > ");
    if (pick === null || pick.toLowerCase() === "q") return;
    const item = items[Number(pick) - 1];
    if (!item) { io.out(`not a choice: "${pick}"`); continue; }

    let value: string | null;
    if (item.choices) {
      item.choices.forEach((c, i) => io.out(`  ${i + 1}) ${c}`));
      io.out("  d) remove from file (back to default)");
      const ans = await ask(rl, `${item.key} > `);
      if (ans === null) return;
      if (ans === "") continue;
      if (ans.toLowerCase() === "d") {
        runConfigCommand(["reset", item.key], io);
        continue;
      }
      value = item.choices[Number(ans) - 1] ?? ans;
    } else {
      const ans = await ask(rl, `${item.key}${item.hint ? ` (${item.hint})` : ""}, blank to cancel, d to remove > `);
      if (ans === null) return;
      if (ans === "") continue;
      if (ans.toLowerCase() === "d") {
        runConfigCommand(["reset", item.key], io);
        continue;
      }
      value = ans;
    }
    runConfigCommand(["set", item.key, value], io);
  }
}

/** Entry point for `tachibot config ...`. Sets process.exitCode; the bin dispatcher exits with it. */
export async function runConfigCli(argv: string[], opts: { envPath?: string } = {}): Promise<void> {
  // Same .env, same override rule as the server (dist/src/cli -> project root).
  const here = path.dirname(fileURLToPath(import.meta.url));
  const loaded = loadServerEnv(opts.envPath ?? path.resolve(here, "../../../.env"));
  const io: ConfigIO = {
    out: (s) => console.log(s),
    file: getUserConfigPath(),
    env: process.env,
    envFile: loaded.found ? loaded.path : null,
  };
  if (argv.length === 0 && process.stdin.isTTY && process.stdout.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      await runConfigMenu(io, rl);
    } finally {
      rl.close();
    }
    process.exitCode = 0;
    return;
  }
  process.exitCode = runConfigCommand(argv.length === 0 ? ["list"] : argv, io);
}
