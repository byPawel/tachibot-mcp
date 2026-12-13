import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { jest } from "@jest/globals";
import { backgroundRefreshCatalog, readCatalogCache, refreshCatalog } from "../../src/models/catalog-cache.js";
import { runModelsCli } from "../../src/cli/models.js";

const row = (id: string, extra: Record<string, unknown> = {}) => ({ id, ...extra });
const bigListing = (n: number, extra: any[] = []) => ({ data: [...Array.from({ length: n }, (_, i) => row(`x/m${i}`, { created: i })), ...extra] });
const okFetch = (body: unknown) => (async () => ({ ok: true, status: 200, json: async () => { if (typeof body === "string") throw new SyntaxError("bad json"); return body; } })) as unknown as typeof fetch;
const failingFetch = () => (async () => { throw new Error("network down"); }) as unknown as typeof fetch;

let dir: string, file: string;
const saved = { ...process.env };
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-"));
  file = path.join(dir, "models.json");
  delete process.env.TACHI_PROVIDER_LOCK;
  delete process.env.TACHI_MODEL_UPDATES;
});
afterEach(() => { process.env = { ...saved }; fs.rmSync(dir, { recursive: true, force: true }); });

test("lock skips fetch for refresh, background refresh and probe", async () => {
  process.env.TACHI_PROVIDER_LOCK = "azure";
  process.env.OPENROUTER_API_KEY = "sk-or-test";
  const f = jest.fn();
  expect(await refreshCatalog({ file, fetchImpl: f as any })).toEqual({ ok: false, reason: "provider lock" });
  await backgroundRefreshCatalog({ file, fetchImpl: f as any });
  const lines: string[] = [];
  expect(await runModelsCli(["--probe", "z-ai/glm-5.4"], { out: (s) => lines.push(s), noEnvLoad: true, file, fetchImpl: f as any })).toBe(1);
  expect(await runModelsCli(["--refresh", "--exit-code"], { out: (s) => lines.push(s), noEnvLoad: true, file, fetchImpl: f as any })).toBe(1);
  expect(f).not.toHaveBeenCalled();
  expect(lines.join("\n")).toContain("provider lock");
});

test("listing request carries no auth header or identifiers", async () => {
  const f = jest.fn(okFetch(bigListing(60)) as any);
  await refreshCatalog({ file, fetchImpl: f as any });
  const [url, init] = f.mock.calls[0] as [string, any];
  expect(url).toBe("https://openrouter.ai/api/v1/models?output_modalities=all");
  expect(Object.keys(init.headers).map((h) => h.toLowerCase())).toEqual(["accept"]);
});

test("bad listing keeps cache byte-identical", async () => {
  expect((await refreshCatalog({ file, fetchImpl: okFetch(bigListing(60)) })).ok).toBe(true);
  const before = fs.readFileSync(file, "utf8");
  expect((await refreshCatalog({ file, fetchImpl: okFetch({ data: [row("a/b", {})] }) })).ok).toBe(false);
  expect((await refreshCatalog({ file, fetchImpl: okFetch("<html>") })).ok).toBe(false);
  expect((await refreshCatalog({ file, fetchImpl: okFetch({ nope: 1 }) })).ok).toBe(false);
  expect((await refreshCatalog({ file, fetchImpl: failingFetch() })).ok).toBe(false);
  expect(fs.readFileSync(file, "utf8")).toBe(before);
  expect(fs.readdirSync(dir)).toEqual(["models.json"]);
});

test("cache reports its age and returns null when missing or corrupt", async () => {
  expect(readCatalogCache(path.join(dir, "nope.json"))).toBeNull();
  fs.writeFileSync(file, "garbage");
  expect(readCatalogCache(file)).toBeNull();
  await refreshCatalog({ file, fetchImpl: okFetch(bigListing(60)) });
  const later = new Date(Date.now() + 5 * 3_600_000);
  expect(readCatalogCache(file, later)!.ageHours).toBeGreaterThan(4.9);
});

test("TACHI_MODEL_UPDATES=off skips the background refresh; a fresh cache does too", async () => {
  const f = jest.fn(okFetch(bigListing(60)) as any);
  process.env.TACHI_MODEL_UPDATES = "off";
  await backgroundRefreshCatalog({ file, fetchImpl: f as any });
  expect(f).not.toHaveBeenCalled();
  delete process.env.TACHI_MODEL_UPDATES;
  await backgroundRefreshCatalog({ file, fetchImpl: f as any });
  await backgroundRefreshCatalog({ file, fetchImpl: f as any });
  expect(f).toHaveBeenCalledTimes(1);
  await expect(backgroundRefreshCatalog({ file, fetchImpl: failingFetch() })).resolves.toBeUndefined();
});

describe("exit codes", () => {
  const withRow = (extra: any[]) => bigListing(60, extra);
  const run = (argv: string[], fetchImpl: typeof fetch) => {
    const lines: string[] = [];
    return runModelsCli(argv, { out: (s) => lines.push(s), noEnvLoad: true, file, fetchImpl }).then((code) => ({ code, text: lines.join("\n") }));
  };
  test("0 when nothing to report, 2 on candidates/warnings, 1 on failed fetch (cache untouched)", async () => {
    // Every pinned id listed, no candidate: build from PINS.
    const { ROLES } = await import("../../src/config/roles.js");
    const clean = ROLES.filter((r) => r.kind === "model").map((r) => row((r.listingPrefix ?? "") + r.pinned, { created: 1, canonical_slug: `${r.pinned}-s` }));
    expect((await run(["--refresh", "--exit-code"], okFetch(withRow(clean)))).code).toBe(0);
    const before = fs.readFileSync(file, "utf8");
    const warn = await run(["--refresh", "--exit-code"], okFetch(withRow(clean.slice(1))));
    expect(warn.code).toBe(2);
    const again = await run(["--refresh", "--exit-code"], okFetch(withRow(clean.slice(1))));
    expect(again.text).toBe(warn.text);
    const failed = await run(["--refresh", "--exit-code"], failingFetch());
    expect(failed.code).toBe(1);
    expect(failed.text).toContain("note:");
    expect(fs.readFileSync(file, "utf8")).not.toBe(before);
    const snap = fs.readFileSync(file, "utf8");
    await run(["--refresh", "--exit-code"], failingFetch());
    expect(fs.readFileSync(file, "utf8")).toBe(snap);
    // without --exit-code a failed fetch with a usable cache still reports, exit 0
    expect((await run(["--refresh"], failingFetch())).code).toBe(0);
  });
  test("1 with neither cache nor fetch", async () => {
    expect((await run([], failingFetch())).code).toBe(1);
  });
});

test("probe sends the key only in the Authorization header and never prints it", async () => {
  process.env.OPENROUTER_API_KEY = "sk-or-secret-123";
  const f = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: "OK" } }], model: "z-ai/glm-5.4", usage: { cost: 0.0001 } }) })) as any;
  const lines: string[] = [];
  const code = await runModelsCli(["--probe", "z-ai/glm-5.4"], { out: (s) => lines.push(s), noEnvLoad: true, file, fetchImpl: f });
  expect(code).toBe(0);
  expect(lines.join("\n")).toContain("answered by: z-ai/glm-5.4");
  expect(lines.join("\n")).not.toContain("secret");
  expect(f.mock.calls[0][1].headers.Authorization).toBe("Bearer sk-or-secret-123");
  expect(JSON.parse(f.mock.calls[0][1].body).max_tokens).toBe(256);
});

test("a failed rename leaves no temp file and the cache intact", async () => {
  await refreshCatalog({ file, fetchImpl: okFetch(bigListing(60)) });
  const before = fs.readFileSync(file, "utf8");
  const spy = jest.spyOn(fs, "renameSync").mockImplementation(() => { throw new Error("EXDEV"); });
  try {
    expect((await refreshCatalog({ file, fetchImpl: okFetch(bigListing(61)) })).ok).toBe(false);
  } finally { spy.mockRestore(); }
  expect(fs.readdirSync(dir)).toEqual(["models.json"]);
  expect(fs.readFileSync(file, "utf8")).toBe(before);
});

test("probe flags an answer from a different model than requested", async () => {
  process.env.OPENROUTER_API_KEY = "sk-or-secret-123";
  const f = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: "OK" } }], model: "z-ai/glm-5.3" }) })) as any;
  const lines: string[] = [];
  await runModelsCli(["--probe", "z-ai/glm-5.4"], { out: (s) => lines.push(s), noEnvLoad: true, file, fetchImpl: f });
  expect(lines.join("\n")).toContain("answered by z-ai/glm-5.3 — NOT the requested z-ai/glm-5.4");
});

test("probe accepts dated canonical ids of the requested model", async () => {
  process.env.OPENROUTER_API_KEY = "sk-or-secret-123";
  for (const [id, answered] of [["z-ai/glm-5.3", "z-ai/glm-5.3-20260816"], ["typesafe/jev-1.13", "typesafe/jev-1.13-20260917"]]) {
    const f = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: "OK" } }], model: answered }) })) as any;
    const lines: string[] = [];
    await runModelsCli(["--probe", id], { out: (s) => lines.push(s), noEnvLoad: true, file, fetchImpl: f });
    expect(lines.join("\n")).not.toContain("NOT the requested");
  }
  // canonical slug from the cache row
  await refreshCatalog({ file, fetchImpl: okFetch(bigListing(60, [row("a/b", { canonical_slug: "a/b-special" })])) });
  const f = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: "OK" } }], model: "a/b-special" }) })) as any;
  const lines: string[] = [];
  await runModelsCli(["--probe", "a/b"], { out: (s) => lines.push(s), noEnvLoad: true, file, fetchImpl: f });
  expect(lines.join("\n")).not.toContain("NOT the requested");
});

test("NO_UPDATE_CHECK=1 or true skips the background refresh", async () => {
  const f = jest.fn(okFetch(bigListing(60)) as any);
  for (const v of ["1", "true"]) {
    await backgroundRefreshCatalog({ file, fetchImpl: f as any, env: { NO_UPDATE_CHECK: v } });
  }
  expect(f).not.toHaveBeenCalled();
  await backgroundRefreshCatalog({ file, fetchImpl: f as any, env: { NO_UPDATE_CHECK: "0" } });
  expect(f).toHaveBeenCalledTimes(1);
});

test("doctor's MODEL FRESHNESS says it is disabled under the provider lock", async () => {
  process.env.TACHI_PROVIDER_LOCK = "azure";
  const { doctorTool } = await import("../../src/tools/doctor-tool.js");
  const out = String(await doctorTool.execute({} as any, { log: { info: () => {} } }));
  const section = out.slice(out.indexOf("MODEL FRESHNESS"), out.indexOf("ACTIVE PROFILE"));
  expect(section).toContain("disabled under the provider lock");
  expect(section).not.toContain("run: tachibot models");
});
