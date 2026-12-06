/**
 * Provider lock — `TACHI_PROVIDER_LOCK=azure` confines the server to one Azure resource.
 *
 * Two halves:
 *   - Availability (api-keys.ts `isProviderLocked`): every other provider reports "no key",
 *     so the registry, router, planner and panel code stop offering them.
 *   - Egress guard (here): `globalThis.fetch` is wrapped so a request to any origin other than
 *     the configured Azure resource (or loopback) throws BEFORE it is sent. This is the half
 *     that holds when some code path forgets to check availability.
 *
 * Scope of the guard: requests made through `fetch`. Anything using node:http(s) directly,
 * a child process, or a raw socket is NOT covered — the lock is not an OS-level firewall.
 */

import { getAzureOpenAIConfig, isProviderLocked } from "./api-keys.js";

type Env = Record<string, string | undefined>;

export type ProviderLock = "azure";

export class ProviderLockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderLockError";
  }
}

/** The active lock, or null. An unrecognised value throws — a typo must not run unlocked. */
export function getProviderLock(env: Env = process.env): ProviderLock | null {
  const raw = env.TACHI_PROVIDER_LOCK?.trim().toLowerCase();
  if (!raw) return null;
  if (raw === "azure") return "azure";
  throw new ProviderLockError(
    `TACHI_PROVIDER_LOCK="${env.TACHI_PROVIDER_LOCK}" is not a supported value. Use "azure", or unset it.`,
  );
}

/** Call at startup: a lock that cannot be honoured stops the server instead of degrading. */
export function validateProviderLock(env: Env = process.env): void {
  if (getProviderLock(env) === "azure" && !getAzureOpenAIConfig(env)) {
    throw new ProviderLockError(
      `TACHI_PROVIDER_LOCK=azure needs a usable Azure config: AZURE_OPENAI_ENDPOINT (https) plus AZURE_OPENAI_API_KEY or AZURE_OPENAI_AD_TOKEN.`,
    );
  }
}

/** Origin of the one remote resource the lock allows, or null when none is usable. */
export function allowedOrigin(env: Env = process.env): string | null {
  const azure = getAzureOpenAIConfig(env);
  return azure ? new URL(azure.baseUrl).origin : null;
}

/** localhost (with or without the root dot), any 127.0.0.0/8 address, or IPv6 ::1. */
function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/\.$/, "");
  return host === "localhost" || host === "[::1]" || /^127(\.\d{1,3}){3}$/.test(host);
}

/** Whether a URL points at a loopback host (unparseable: false). */
export function isLoopbackUrl(url: string): boolean {
  try {
    return isLoopbackHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** May this URL be requested? Unlocked: always. Locked: the Azure origin or loopback only. */
export function isEgressAllowed(url: string, env: Env = process.env): boolean {
  if (!isProviderLocked(env)) return true;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (isLoopbackHost(parsed.hostname)) return true;
  return parsed.origin === allowedOrigin(env);
}

/** Azure web search runs on Grounding with Bing, which leaves the tenant's compliance boundary. */
export function isWebSearchAllowed(env: Env = process.env): boolean {
  return !isProviderLocked(env) || env.AZURE_ALLOW_WEB_SEARCH === "1";
}

const GUARD_MARK = Symbol.for("tachibot.providerLock.fetchGuard");

function requestUrl(input: unknown): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return String((input as { url?: unknown })?.url ?? "");
}

/**
 * Wrap `globalThis.fetch` when the lock is on. Idempotent. Returns a restore function
 * (a no-op when nothing was installed). `env` is read on every request, not captured.
 */
export function installEgressGuard(env: Env = process.env): () => void {
  if (!isProviderLocked(env)) return () => {};

  const current = globalThis.fetch as typeof fetch & { [GUARD_MARK]?: () => void };
  if (current[GUARD_MARK]) return current[GUARD_MARK];

  const guarded = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = requestUrl(input);
    if (!isEgressAllowed(url, env)) {
      let host = url;
      try {
        host = new URL(url).host;
      } catch {
        // keep the raw value in the message
      }
      throw new ProviderLockError(
        `Blocked by TACHI_PROVIDER_LOCK: request to ${host} refused (only ${allowedOrigin(env) ?? "no remote origin"} and loopback are allowed).`,
      );
    }
    // A redirect could leave the allowed origin after the check above — refuse them outright.
    return current(input, { ...init, redirect: "error" });
  }) as typeof fetch & { [GUARD_MARK]?: () => void };

  const restore = () => {
    if (globalThis.fetch === guarded) globalThis.fetch = current;
  };
  guarded[GUARD_MARK] = restore;
  globalThis.fetch = guarded;
  return restore;
}
