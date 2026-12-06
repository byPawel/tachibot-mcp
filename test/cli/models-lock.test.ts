/**
 * `tachibot models` honours a provider lock that lives only in the server .env, and plain
 * `tachibot models` does not auto-refresh when TACHI_MODEL_UPDATES=off.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { jest } from "@jest/globals";
import { runModelsCli } from "../../src/cli/models.js";

const GUARD_MARK = Symbol.for("tachibot.providerLock.fetchGuard");
const LOCK_VARS = ["TACHI_PROVIDER_LOCK", "AZURE_OPENAI_ENDPOINT", "AZURE_OPENAI_API_KEY", "OPENROUTER_API_KEY", "TACHI_MODEL_UPDATES"];

let dir: string, cacheFile: string, envFile: string;
let savedEnv: NodeJS.ProcessEnv;
let savedFetch: typeof fetch;
let globalFetch: jest.Mock;

beforeEach(() => {
  savedEnv = { ...process.env };
  savedFetch = globalThis.fetch;
  for (const k of LOCK_VARS) delete process.env[k];
  globalFetch = jest.fn(async () => { throw new Error("global fetch must not be called"); });
  globalThis.fetch = globalFetch as unknown as typeof fetch;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "models-lock-"));
  cacheFile = path.join(dir, "models.json");
  envFile = path.join(dir, ".env");
  fs.writeFileSync(envFile, [
    "TACHI_PROVIDER_LOCK=azure",
    "AZURE_OPENAI_ENDPOINT=https://res.openai.azure.com",
    "AZURE_OPENAI_API_KEY=az-test",
    "OPENROUTER_API_KEY=sk-or-from-dotenv",
  ].join("\n"));
});
afterEach(() => {
  globalThis.fetch = savedFetch;
  process.env = { ...savedEnv };
  fs.rmSync(dir, { recursive: true, force: true });
});

const run = async (argv: string[], fetchImpl: jest.Mock, extra: Record<string, unknown> = {}) => {
  const lines: string[] = [];
  const code = await runModelsCli(argv, { out: (s) => lines.push(s), file: cacheFile, fetchImpl: fetchImpl as unknown as typeof fetch, envPath: envFile, ...extra });
  return { code, text: lines.join("\n") };
};

describe("provider lock from the server .env", () => {
  test.each([[[]], [["--refresh"]], [["--refresh", "--exit-code"]], [["--probe", "z-ai/glm-5.4"]]])(
    "%j makes zero requests and says it is disabled under the provider lock",
    async (argv) => {
      const f = jest.fn();
      const { code, text } = await run(argv as string[], f);
      expect(f).not.toHaveBeenCalled();
      expect(globalFetch).not.toHaveBeenCalled();
      expect(code).toBe(1);
      expect(text).toContain("disabled under the provider lock");
    },
  );

  test("a stale cache is reported without a refresh; the egress guard is installed", async () => {
    fs.writeFileSync(cacheFile, JSON.stringify({ fetchedAt: new Date(Date.now() - 48 * 3_600_000).toISOString(), models: [] }));
    const f = jest.fn();
    const { code, text } = await run([], f);
    expect(f).not.toHaveBeenCalled();
    expect(code).toBe(0);
    expect(text).toContain("disabled under the provider lock");
    expect((globalThis.fetch as any)[GUARD_MARK]).toBeDefined();
    await expect(globalThis.fetch("https://openrouter.ai/api/v1/models")).rejects.toThrow(/TACHI_PROVIDER_LOCK/);
    expect(globalFetch).not.toHaveBeenCalled();
  });
});

describe("TACHI_MODEL_UPDATES=off", () => {
  const noLockEnv = () => { fs.writeFileSync(envFile, ""); };

  test("plain run with no cache does not fetch and says how to refresh", async () => {
    noLockEnv();
    process.env.TACHI_MODEL_UPDATES = "off";
    const f = jest.fn();
    const { code, text } = await run([], f);
    expect(f).not.toHaveBeenCalled();
    expect(code).toBe(1);
    expect(text).toContain("tachibot models --refresh");
  });

  test("plain run with a stale cache reports from it without fetching", async () => {
    noLockEnv();
    process.env.TACHI_MODEL_UPDATES = "off";
    fs.writeFileSync(cacheFile, JSON.stringify({ fetchedAt: new Date(Date.now() - 48 * 3_600_000).toISOString(), models: [] }));
    const f = jest.fn();
    const { code, text } = await run([], f);
    expect(f).not.toHaveBeenCalled();
    expect(code).toBe(0);
    expect(text).toContain("tachibot models --refresh");
  });

  test("--refresh still fetches", async () => {
    noLockEnv();
    process.env.TACHI_MODEL_UPDATES = "off";
    const f = jest.fn(async () => { throw new Error("network down"); });
    await run(["--refresh"], f);
    expect(f).toHaveBeenCalledTimes(1);
  });
});
