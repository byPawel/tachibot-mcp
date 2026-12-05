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
  return { path: envPath, found };
}
