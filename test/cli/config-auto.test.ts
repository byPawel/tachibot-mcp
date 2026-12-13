/** `tachibot config set auto.<role> on|off`, `auto.all`, and `tachibot models --qualify`. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { jest } from "@jest/globals";
import { loadUserConfig } from "../../src/config/user-config.js";
import { normalizeListing } from "../../src/models/catalog.js";
import { readAutoState } from "../../src/models/auto-state.js";

const { runConfigCommand, AUTO_ROLE_IDS } = await import("../../src/cli/config.js");
const { runModelsCli } = await import("../../src/cli/models.js");

const row = (id: string, extra: Record<string, unknown> = {}) => ({
  id, context_length: 1_000_000, top_provider: { max_completion_tokens: 100_000 },
  pricing: { prompt: "0.0000014", completion: "0.0000044" }, supported_parameters: ["reasoning"], ...extra,
});
const listing = { data: [
  row("z-ai/glm-5.3", { canonical_slug: "glm-5.3", created: 80 }),
  row("z-ai/glm-5.4", { canonical_slug: "glm-5.4", created: 200 }),
  row("~z-ai/glm-latest", { alias_target: { slug: "z-ai/glm-5.4" } }),
  row("minimax/minimax-m3", { created: 50, pricing: { prompt: "0.0000003", completion: "0.0000012" } }),
  row("minimax/minimax-m4", { created: 210, pricing: { prompt: "0.0000008", completion: "0.0000031" } }),
] };

let dir: string, file: string, cacheFile: string, stateFile: string;
const saved = { ...process.env };
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tachi-auto-cli-"));
  file = path.join(dir, "config.json");
  cacheFile = path.join(dir, "models.json");
  stateFile = path.join(dir, "model-auto.json");
  fs.writeFileSync(cacheFile, JSON.stringify({ fetchedAt: new Date().toISOString(), models: normalizeListing(listing) }));
});
afterEach(() => { process.env = { ...saved }; fs.rmSync(dir, { recursive: true, force: true }); });

const mk = (env: NodeJS.ProcessEnv = {}) => {
  const lines: string[] = [];
  return { io: { out: (s: string) => lines.push(s), file, env, autoFiles: { cacheFile, stateFile } }, lines };
};

describe("tachibot config auto.*", () => {
  test("set on writes the flag and says a probe is still needed; off removes it", () => {
    const { io, lines } = mk();
    expect(runConfigCommand(["set", "auto.model.glm", "on"], io)).toBe(0);
    expect(loadUserConfig(file).config.auto).toEqual({ "model.glm": true });
    expect(lines.join("\n")).toContain("auto.model.glm = on; stays on z-ai/glm-5.3");
    expect(lines.join("\n")).toContain("tachibot models --qualify");
    expect(runConfigCommand(["set", "auto.model.glm", "off"], io)).toBe(0);
    expect(loadUserConfig(file).config.auto).toEqual({});
  });

  test("auto.all switches every role auto can follow, and only those", () => {
    const { io } = mk();
    expect(runConfigCommand(["set", "auto.all", "on"], io)).toBe(0);
    expect(Object.keys(loadUserConfig(file).config.auto).sort()).toEqual([...AUTO_ROLE_IDS].sort());
    expect(AUTO_ROLE_IDS).toContain("model.qwen_max");
    expect(AUTO_ROLE_IDS).toContain("model.openai_flagship");
    for (const id of ["model.gemini_pro", "model.grok", "model.jev"]) expect(AUTO_ROLE_IDS).toContain(id);
    expect(AUTO_ROLE_IDS).not.toContain("judge");
    expect(runConfigCommand(["reset", "auto.all"], io)).toBe(0);
    expect(loadUserConfig(file).config.auto).toEqual({});
  });

  test("a role auto cannot follow, and a bad value, are refused without writing", () => {
    const { io, lines } = mk();
    expect(runConfigCommand(["set", "auto.judge", "on"], io)).toBe(1);
    expect(lines.join("\n")).toContain("not a model role");
    expect(runConfigCommand(["set", "auto.model.glm", "maybe"], io)).toBe(1);
    expect(fs.existsSync(file)).toBe(false);
  });

  test("auto.price_cap is the user's own limit: unset by default, set, shown, removed", () => {
    const { io, lines } = mk();
    expect(runConfigCommand(["get", "auto.price_cap"], io)).toBe(0);
    expect(lines.join("\n")).toContain("auto.price_cap = none");
    expect(runConfigCommand(["set", "auto.price_cap", "0.5"], io)).toBe(1);
    expect(runConfigCommand(["set", "auto.price_cap", "cheap"], io)).toBe(1);
    expect(fs.existsSync(file)).toBe(false);
    expect(runConfigCommand(["set", "auto.price_cap", "3"], io)).toBe(0);
    expect(loadUserConfig(file).config.autoPriceCap).toBe(3);
    runConfigCommand(["set", "auto.model.glm", "on"], io);
    expect(loadUserConfig(file).config).toMatchObject({ autoPriceCap: 3, auto: { "model.glm": true } });
    expect(runConfigCommand(["set", "auto.price_cap", "off"], io)).toBe(0);
    expect(loadUserConfig(file).config.autoPriceCap).toBeUndefined();
    expect(runConfigCommand(["reset", "auto.price_cap"], io)).toBe(0);
  });

  test("setting auto keeps roles and prompts, and an explicit role value is called out", () => {
    const { io, lines } = mk();
    runConfigCommand(["set", "roles.model.glm", "z-ai/glm-5.2"], io);
    runConfigCommand(["set", "auto.model.glm", "on"], io);
    expect(loadUserConfig(file).config).toMatchObject({ roles: { "model.glm": "z-ai/glm-5.2" }, auto: { "model.glm": true } });
    expect(lines.join("\n")).toContain("wins over auto");
  });
});

describe("tachibot models --qualify", () => {
  const run = async (fetchImpl: any) => {
    const lines: string[] = [];
    const code = await runModelsCli(["--qualify"], { out: (s) => lines.push(s), noEnvLoad: true, file: cacheFile, configFile: file, fetchImpl });
    return { code, text: lines.join("\n") };
  };
  const answering = (model: string, status = 200) => jest.fn(async () => ({
    ok: status === 200, status, json: async () => (status === 200 ? { choices: [{ message: { content: "OK" } }], model, usage: { cost: 0.00001 } } : { error: { message: "no provider" } }),
  }));
  beforeEach(() => {
    delete process.env.TACHI_MODEL_UPDATES;
    delete process.env.TACHI_PROVIDER_LOCK;
    process.env.OPENROUTER_API_KEY = "sk-or-test";
  });

  test("with no role on, it says how to switch auto on and makes no request", async () => {
    const f = jest.fn();
    const r = await run(f);
    expect(r.code).toBe(0);
    expect(r.text).toContain("tachibot config set auto.");
    expect(f).not.toHaveBeenCalled();
  });

  test("probes only what a probe can unblock, stores the result, and reports each role", async () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, autoPriceCap: 1.5, auto: { "model.glm": true, "model.minimax": true } }));
    const f = answering("glm-5.4");
    const r = await run(f);
    expect(f).toHaveBeenCalledTimes(1); // MiniMax M4 is over the limit this user set: not probed
    expect(JSON.parse((f.mock.calls[0] as any)[1].body)).toMatchObject({ model: "z-ai/glm-5.4", reasoning_effort: "low" });
    expect(r.text).toMatch(/model\.glm: runs z-ai\/glm-5\.4 \(pinned z-ai\/glm-5\.3; price \$.* → \$.*\)/);
    expect(r.text).toMatch(/model\.minimax: stays on minimax\/minimax-m3 — .*your 1\.5x price limit/);
    expect(readAutoState(stateFile).probes["z-ai/glm-5.4"]).toMatchObject({ ok: true });
    expect(r.text).not.toContain("sk-or-test");
  });

  test("a failed probe, or an answer from another model, leaves the pin", async () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, auto: { "model.glm": true } }));
    expect((await run(answering("", 404))).text).toContain("model.glm: stays on z-ai/glm-5.3");
    expect(readAutoState(stateFile).probes["z-ai/glm-5.4"]).toMatchObject({ ok: false });
    expect((await run(answering("z-ai/glm-5.3"))).text).toContain("not the requested z-ai/glm-5.4");
  });

  test("under the provider lock nothing is requested", async () => {
    process.env.TACHI_PROVIDER_LOCK = "azure";
    const f = jest.fn();
    expect((await run(f)).code).toBe(1);
    expect(f).not.toHaveBeenCalled();
  });
});
