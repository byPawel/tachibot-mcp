import { config as dotenvConfig } from "dotenv";
import * as fs from "node:fs";

/**
 * Load the server's `.env` (override: true, so keys in the file win over the shell) while keeping
 * the theme vars the MCP client may have set. Shared by the server and `tachibot config`, so both
 * see the same keys from the same file.
 */
export function loadServerEnv(envPath: string): { path: string; found: boolean } {
  const saved = { RENDER_OUTPUT: process.env.RENDER_OUTPUT, TACHIBOT_THEME: process.env.TACHIBOT_THEME };
  const found = fs.existsSync(envPath);
  dotenvConfig({ path: envPath, override: true });
  if (saved.RENDER_OUTPUT) process.env.RENDER_OUTPUT = saved.RENDER_OUTPUT;
  if (saved.TACHIBOT_THEME) process.env.TACHIBOT_THEME = saved.TACHIBOT_THEME;
  applyPluginKeys(process.env);
  return { path: envPath, found };
}

/** Provider keys the Claude Code plugin can ask for when it is configured. */
export const PLUGIN_KEY_VARS = ["OPENROUTER_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GROK_API_KEY", "PERPLEXITY_API_KEY"] as const;

/**
 * The Claude Code plugin passes each key the user typed into its settings as `TACHI_PLUGIN_<NAME>`,
 * never as `<NAME>` itself: a setting left blank would otherwise replace a key from the shell with
 * an empty value. A plugin value fills `<NAME>` only when nothing else set it; a blank value and an
 * unreplaced `${user_config.…}` placeholder are ignored.
 */
export function applyPluginKeys(env: NodeJS.ProcessEnv): string[] {
  const filled: string[] = [];
  for (const name of PLUGIN_KEY_VARS) {
    const value = env[`TACHI_PLUGIN_${name}`]?.trim();
    if (!value || value.includes("${") || env[name]?.trim()) continue;
    env[name] = value;
    filled.push(name);
  }
  return filled;
}
