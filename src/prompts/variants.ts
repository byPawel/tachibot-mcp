/**
 * Named prompt style presets. Config (`prompts.<role>`) or env (`TACHI_PROMPT_<ROLE>`) selects a
 * preset by id; it never carries prompt text. A preset adds one STYLE line immediately before the
 * shared format block, so it changes emphasis and length, never output structure.
 */

import { FORMAT_INSTRUCTION } from "../utils/format-constants.js";
import { currentConfig, type UserConfig } from "../config/user-config.js";
import { quoteValue } from "../config/key-shape.js";

export type PromptRole = "search" | "coder" | "subagent";

export interface PromptVariant {
  id: string;
  label: string;
  text: string;
}

/** First entry of each role is the default (adds nothing). */
export const PROMPT_VARIANTS: Record<PromptRole, readonly PromptVariant[]> = {
  search: [
    { id: "default", label: "Default", text: "" },
    { id: "cited", label: "Cited", text: "Give every claim an inline source link and its publication date. Say so when sources disagree." },
    { id: "deep", label: "Deep", text: "Where the required output format allows, cover background, current state and open questions, and say what is still unknown." },
    { id: "brief", label: "Brief", text: "Be as short as the required output format allows." },
  ],
  coder: [
    { id: "default", label: "Default", text: "" },
    { id: "patch", label: "Patch", text: "When the task is to write or change code, return a minimal patch and do not restate unchanged code. For review, explanation or analysis tasks keep the required output format." },
    { id: "explain", label: "Explain", text: "Where the required output format allows, briefly explain the approach and the trade-offs." },
  ],
  subagent: [
    { id: "default", label: "Default", text: "" },
    { id: "skeptic", label: "Skeptic", text: "Consider the strongest reason the obvious answer is wrong before settling on your answer." },
  ],
};

export const PROMPT_ROLES = Object.keys(PROMPT_VARIANTS) as PromptRole[];

const ENV_NAMES: Record<PromptRole, string> = {
  search: "TACHI_PROMPT_SEARCH",
  coder: "TACHI_PROMPT_CODER",
  subagent: "TACHI_PROMPT_SUBAGENT",
};

export interface ResolvedPromptVariant {
  variant: PromptVariant;
  source: "env" | "config" | "default";
  warnings: string[];
}

function find(role: PromptRole, id: string): PromptVariant | undefined {
  return PROMPT_VARIANTS[role].find((v) => v.id === id);
}

/** env > config > default. An unknown id never throws: it is skipped and reported as a warning. */
export function resolvePromptVariant(
  role: PromptRole,
  env: NodeJS.ProcessEnv = process.env,
  config?: UserConfig,
): ResolvedPromptVariant {
  const warnings: string[] = [];
  const known = PROMPT_VARIANTS[role].map((v) => v.id).join(", ");

  const envId = env[ENV_NAMES[role]]?.trim();
  if (envId) {
    const v = find(role, envId);
    if (v) return { variant: v, source: "env", warnings };
    warnings.push(`${ENV_NAMES[role]}: unknown ${role} prompt ${quoteValue(envId)} (known: ${known}); ignored`);
  }

  const cfgId = (config ?? currentConfig()).prompts[role]?.trim();
  if (cfgId) {
    const v = find(role, cfgId);
    if (v) return { variant: v, source: "config", warnings };
    warnings.push(`config prompts.${role}: unknown ${role} prompt ${quoteValue(cfgId)} (known: ${known}); using default`);
  }

  return { variant: PROMPT_VARIANTS[role][0], source: "default", warnings };
}

/** Warnings for every prompt role, for `doctor` and the config screen. */
export function promptWarnings(env: NodeJS.ProcessEnv = process.env, config?: UserConfig): string[] {
  return PROMPT_ROLES.flatMap((r) => resolvePromptVariant(r, env, config).warnings);
}

export interface ComposeOptions {
  /** false for prompts that never carried the format block (gemini_search, openai_search): the style goes last. */
  format?: boolean;
}

/**
 * body, then `STYLE: <text>` for a non-default variant, then the format block (exactly once, last).
 * A body that already ends with the format block has it stripped first.
 */
export function composeSystemPrompt(
  body: string,
  role?: PromptRole,
  env: NodeJS.ProcessEnv = process.env,
  config?: UserConfig,
  options: ComposeOptions = {},
): string {
  const withFormat = options.format !== false;
  let out = body.endsWith(FORMAT_INSTRUCTION) ? body.slice(0, -FORMAT_INSTRUCTION.length) : body;
  out = out.trimEnd();
  if (role) {
    const { variant } = resolvePromptVariant(role, env, config);
    if (variant.text) out += "\nSTYLE: " + variant.text;
  }
  return withFormat ? out + "\n" + FORMAT_INSTRUCTION : out;
}
