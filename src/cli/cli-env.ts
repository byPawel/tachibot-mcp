/**
 * Environment setup shared by the `tachibot config | info | models` CLIs: load the same server
 * `.env` the MCP server loads (same path, same override rule), then honour a provider lock
 * found there by installing the fetch egress guard, exactly as the server does.
 */

import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { loadServerEnv } from "../utils/load-env.js";
import { isProviderLocked } from "../utils/api-keys.js";
import { installEgressGuard } from "../utils/provider-lock.js";

/** The server's `.env` (dist/src/cli -> project root), the file server-main loads. */
export function defaultServerEnvPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../../../.env");
}

export function prepareCliEnv(envPath?: string): { path: string; found: boolean; locked: boolean } {
  const loaded = loadServerEnv(envPath ?? defaultServerEnvPath());
  const locked = isProviderLocked();
  if (locked) installEgressGuard();
  return { ...loaded, locked };
}
