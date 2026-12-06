import { describe, test, expect, beforeEach, afterEach } from "@jest/globals";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadUserConfig } from "../../src/config/user-config.js";

const { runConfigCommand, buildConfigView, renderConfigScreen, runConfigMenu } = await import("../../src/cli/config.js");

let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tachi-config-cli-"));
  file = path.join(dir, "config.json");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const mk = (env: NodeJS.ProcessEnv = {}) => {
  const lines: string[] = [];
  return { io: { out: (s: string) => lines.push(s), file, env }, lines };
};

describe("tachibot config", () => {
  test("list --json shows every role with its source", () => {
    const { io, lines } = mk();
    expect(runConfigCommand(["list", "--json"], io)).toBe(0);
    const view = JSON.parse(lines.join("\n"));
    expect(view.roles.find((r: any) => r.id === "judge")).toMatchObject({ value: "gemini", source: "default" });
    expect(view.roles.find((r: any) => r.id === "model.kimi").usedBy.length).toBeGreaterThan(2);
    expect(view.prompts.find((p: any) => p.role === "search").choices.map((c: any) => c.id)).toEqual(["default", "cited", "deep", "brief"]);
  });

  test("set writes the file and get reads it back", () => {
    const { io, lines } = mk();
    expect(runConfigCommand(["set", "roles.judge", "openai"], io)).toBe(0);
    expect(runConfigCommand(["get", "roles.judge"], io)).toBe(0);
    expect(lines.at(-1)).toContain("openai");
    expect(loadUserConfig(file).config.roles.judge).toBe("openai");
  });

  test("set rejects a bad value, lists the choices, writes nothing", () => {
    const { io, lines } = mk();
    expect(runConfigCommand(["set", "roles.judge", "claude"], io)).toBe(1);
    expect(lines.join(" ")).toContain("gemini, openai");
    expect(fs.existsSync(file)).toBe(false);
  });

  test("set rejects an unknown prompt variant with the choices and writes nothing", () => {
    const { io, lines } = mk();
    expect(runConfigCommand(["set", "prompts.search", "loud"], io)).toBe(1);
    expect(lines.join(" ")).toContain("default, cited, deep, brief");
    expect(runConfigCommand(["set", "prompts.nope", "cited"], io)).toBe(1);
    expect(fs.existsSync(file)).toBe(false);
  });

  test("set rejects a rolling alias and an invalid jury list without writing", () => {
    const { io } = mk();
    expect(runConfigCommand(["set", "roles.model.kimi", "~moonshotai/kimi-latest"], io)).toBe(1);
    expect(runConfigCommand(["set", "roles.jury", "grok,nobody"], io)).toBe(1);
    expect(fs.existsSync(file)).toBe(false);
  });

  test("set warns when env overrides", () => {
    const { io, lines } = mk({ TACHI_JUDGE: "gemini" });
    runConfigCommand(["set", "roles.judge", "openai"], io);
    expect(lines.join(" ")).toContain("TACHI_JUDGE");
  });

  test("set keeps what is already in the file (write goes through the locked re-read)", () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, roles: { planner: "standard" }, extra: { keep: true } }));
    const { io } = mk();
    runConfigCommand(["set", "roles.judge", "openai"], io);
    const onDisk = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(onDisk.roles).toEqual({ planner: "standard", judge: "openai" });
    expect(onDisk.extra).toEqual({ keep: true });
  });

  test("reset removes one key, reset with no key empties the file's roles and prompts", () => {
    const { io } = mk();
    runConfigCommand(["set", "roles.judge", "openai"], io);
    runConfigCommand(["set", "prompts.search", "cited"], io);
    runConfigCommand(["reset", "roles.judge"], io);
    expect(loadUserConfig(file).config).toMatchObject({ roles: {}, prompts: { search: "cited" } });
    runConfigCommand(["reset"], io);
    expect(loadUserConfig(file).config.prompts).toEqual({});
  });

  test("unknown key and unknown command exit 1", () => {
    const { io } = mk();
    expect(runConfigCommand(["set", "roles.nope", "x"], io)).toBe(1);
    expect(runConfigCommand(["get", "auto.x"], io)).toBe(1);
    expect(runConfigCommand(["frobnicate"], io)).toBe(1);
  });

  test("a corrupt file makes set exit 1 and leaves the file as it was", () => {
    fs.writeFileSync(file, "{not json");
    const { io, lines } = mk();
    expect(runConfigCommand(["set", "roles.judge", "openai"], io)).toBe(1);
    expect(lines.join(" ")).toContain("error:");
    expect(fs.readFileSync(file, "utf8")).toBe("{not json");
  });

  test("the screen shows source, key state and the tools behind each role", () => {
    const { io, lines } = mk({ TACHI_SEARCH: "grok", GROK_API_KEY: "x" });
    runConfigCommand(["list"], io);
    const text = lines.join("\n");
    expect(text).toMatch(/search\s+grok\s+env\s+ok\s+tachi, scout/);
    expect(text).toMatch(/^! judge\s+gemini\s+default\s+--/m);
    expect(text).toMatch(/model\.grok\s+grok-4\.7\s+\(watch only\)/);
    expect(text).toContain("used by (shares this model)");
    expect(text).toContain("scout (perplexity/grok only)");
    expect(text).toContain("picks a change up on its next tool call");
    expect(text).not.toContain("WARNINGS");
  });

  test("the screen shows the effective value and reason when it differs from what is set", () => {
    const { io } = mk({ OPENAI_API_KEY: "x" }); // judge = gemini by default, only OpenAI available
    const view = buildConfigView(io);
    const judge = view.roles.find((r) => r.id === "judge")!;
    expect(judge).toMatchObject({ value: "gemini", effective: "openai", reason: "no Gemini key" });
    expect(renderConfigScreen(view)).toMatch(/-> runs as openai: no Gemini key/);
  });

  test("used by shows two names and +N; --json carries the full list", () => {
    const { io } = mk();
    const text = renderConfigScreen(buildConfigView(io));
    expect(text).toMatch(/model\.kimi\s+\S+\s+\(?\S*\s*default\s+--\s+kimi_thinking, kimi_code \+5/);
  });

  test("endpoints: the gateway shows for OpenAI, Grok and Gemini, never Perplexity", () => {
    const { io } = mk({ USE_OPENROUTER_GATEWAY: "true", OPENROUTER_API_KEY: "k" });
    const view = buildConfigView(io);
    const t = (p: string) => view.endpoints.find((e) => e.provider === p)!.transport;
    expect(t("OpenAI")).toBe("openrouter gateway");
    expect(t("Grok")).toBe("openrouter gateway");
    expect(t("Gemini")).toBe("openrouter gateway");
    expect(t("Perplexity")).toBe("direct");
    expect(t("Kimi")).toBe("openrouter");
    expect(renderConfigScreen(view)).toContain("no reasoning effort, no live search, 4000-token default");
    const off = buildConfigView(mk().io);
    expect(off.endpoints.find((e) => e.provider === "OpenAI")!.transport).toBe("direct");
    expect(renderConfigScreen(off)).not.toContain("gateway: chat completions only");
  });

  test("warnings from a bad prompt id or a bad file are listed under WARNINGS", () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, prompts: { search: "loud" } }));
    const { io } = mk();
    const text = renderConfigScreen(buildConfigView(io));
    expect(text).toContain("WARNINGS");
    expect(text).toContain('unknown search prompt "loud"');
  });

  test("a watch-only role cannot be set", () => {
    const { io } = mk();
    expect(runConfigCommand(["set", "roles.model.grok", "grok-5"], io)).toBe(1);
  });

  test("prompts <tool> prints the rendered system prompt without calling a model", () => {
    const { io, lines } = mk();
    runConfigCommand(["set", "prompts.search", "cited"], io);
    const before = process.env.TACHI_CONFIG_FILE;
    expect(runConfigCommand(["prompts", "grok_search"], io)).toBe(0);
    expect(process.env.TACHI_CONFIG_FILE).toBe(before);
    expect(lines.join("\n")).toContain("STYLE: Give every claim");
    expect(runConfigCommand(["prompts", "no_such_tool"], io)).toBe(1);
    expect(lines.at(-1)).toContain("grok_search");
    expect(runConfigCommand(["prompts", "toString"], io)).toBe(1);
  });

  test("prompts with no tool lists the builders", () => {
    const { io, lines } = mk();
    expect(runConfigCommand(["prompts"], io)).toBe(0);
    expect(lines.join("\n")).toContain("grok_search");
  });
});

describe("tachibot config: keys, reset no-ops, credentials", () => {
  test("a keyless view renders where keys were read from and the false-alarm caveat", () => {
    const { io } = mk();
    const none = renderConfigScreen(buildConfigView(io));
    expect(none).toContain("no server .env found");
    expect(none).toContain("MCP client's env block are not visible here");
    expect(none).toContain("doctor tool");
    expect(none).toContain("picks a change up on its next tool call");
    const withEnv = renderConfigScreen(buildConfigView({ ...io, envFile: "/srv/tachi/.env" }));
    expect(withEnv).toContain("/srv/tachi/.env");
  });

  test("loadServerEnv reads a scratch .env with override and reports the path", async () => {
    const { loadServerEnv } = await import("../../src/utils/load-env.js");
    const envFile = path.join(dir, ".env");
    fs.writeFileSync(envFile, "TACHI_TEST_LOADENV_KEY=from-file\n");
    process.env.TACHI_TEST_LOADENV_KEY = "from-shell";
    try {
      expect(loadServerEnv(envFile)).toEqual({ path: envFile, found: true });
      expect(process.env.TACHI_TEST_LOADENV_KEY).toBe("from-file");
      expect(loadServerEnv(path.join(dir, "missing.env")).found).toBe(false);
    } finally {
      delete process.env.TACHI_TEST_LOADENV_KEY;
    }
  });

  test("runConfigCli loads the scratch .env and prints its path", async () => {
    const { runConfigCli } = await import("../../src/cli/config.js");
    const envFile = path.join(dir, ".env");
    fs.writeFileSync(envFile, "TACHI_TEST_CLI_MARK=1\n");
    const prevFile = process.env.TACHI_CONFIG_FILE;
    process.env.TACHI_CONFIG_FILE = file;
    const log = console.log;
    const captured: string[] = [];
    console.log = (s: string) => { captured.push(String(s)); };
    try {
      await runConfigCli(["list"], { envPath: envFile });
    } finally {
      console.log = log;
      if (prevFile === undefined) delete process.env.TACHI_CONFIG_FILE; else process.env.TACHI_CONFIG_FILE = prevFile;
      delete process.env.TACHI_TEST_CLI_MARK;
      process.exitCode = 0;
    }
    expect(captured.join("\n")).toContain(envFile);
  });

  test("set rejects a key-shaped value for any role and writes nothing", () => {
    const { io, lines } = mk();
    for (const v of ["sk-abc123", "xai-abc", "AIzaSyX", "pplx-1"]) {
      expect(runConfigCommand(["set", "roles.model.kimi", v], io)).toBe(1);
    }
    expect(runConfigCommand(["set", "roles.judge", "sk-x"], io)).toBe(1);
    expect(lines.join(" ")).toContain("never holds credentials");
    expect(fs.existsSync(file)).toBe(false);
  });

  test("reset of an absent key, or with no file, says nothing to reset and writes nothing", () => {
    const { io, lines } = mk();
    expect(runConfigCommand(["reset"], io)).toBe(0);
    expect(runConfigCommand(["reset", "roles.judge"], io)).toBe(0);
    expect(fs.existsSync(file)).toBe(false);
    fs.writeFileSync(file, JSON.stringify({ version: 1, roles: { planner: "standard" } }) + "\n");
    const before = fs.readFileSync(file, "utf8");
    const mtime = fs.statSync(file).mtimeMs;
    expect(runConfigCommand(["reset", "roles.judge"], io)).toBe(0);
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    expect(fs.statSync(file).mtimeMs).toBe(mtime);
    expect(lines.filter((l) => l === "nothing to reset")).toHaveLength(3);
  });

  test("reset keeps unknown top-level keys", () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, roles: { judge: "openai" }, extra: { keep: true } }));
    const { io } = mk();
    runConfigCommand(["reset"], io);
    const onDisk = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(onDisk.roles).toEqual({});
    expect(onDisk.extra).toEqual({ keep: true });
  });
});

describe("tachibot config menu", () => {
  const script = (answers: string[]) => {
    const asked: string[] = [];
    return { asked, rl: { question: async (p: string) => { asked.push(p); return answers.shift() ?? "q"; } } };
  };

  test("pick a role, pick a choice, quit: the file is written through the injected interface", async () => {
    const { io, lines } = mk();
    // judge is item 1; its choices are gemini(1), openai(2)
    const { rl } = script(["1", "2", "q"]);
    await runConfigMenu(io, rl);
    expect(loadUserConfig(file).config.roles.judge).toBe("openai");
    expect(lines.filter((l) => l.startsWith("TACHIBOT CONFIG")).length).toBe(2);
  });

  test("free text for a model role, d removes it, a bad value is reported and not written", async () => {
    const { io, lines } = mk();
    const idx = buildConfigView(io).roles.filter((r) => !r.watchOnly).findIndex((r) => r.id === "model.kimi") + 1;
    const { rl } = script([String(idx), "moonshotai/kimi-k3.1", String(idx), "~bad", String(idx), "d", "q"]);
    await runConfigMenu(io, rl);
    expect(lines.join("\n")).toContain("rolling aliases");
    expect(loadUserConfig(file).config.roles["model.kimi"]).toBeUndefined();
  });

  test("closed input ends the menu instead of hanging or throwing", async () => {
    const { io } = mk();
    await runConfigMenu(io, { question: async () => { throw new Error("closed"); } });
  });
});

describe("review follow-ups", () => {
  test("N3: set folds list-role values like env and file do", () => {
    const { io, lines } = mk();
    expect(runConfigCommand(["set", "roles.jury", "Grok,Kimi"], io)).toBe(0);
    expect(loadUserConfig(file).config.roles.jury).toBe("grok,kimi");
    expect(lines.join("\n")).not.toContain("unknown item");
  });

  test("N1: azure map refuses key-shaped deployment names and model ids without echoing them", () => {
    const keys = ["AIzaSyFAKE0123456789", "pplx-FAKE0123456789", "sk-FAKE0123456789", "xai-FAKE0123456789"];
    for (const k of keys) {
      const a = mk();
      expect(runConfigCommand(["azure", "map", "gpt-6.2-astra", k], a.io)).toBe(1);
      const b = mk();
      expect(runConfigCommand(["azure", "map", k, "corp-astra"], b.io)).toBe(1);
      const text = [...a.lines, ...b.lines].join("\n");
      expect(text).not.toContain(k);
      expect(text).toMatch(/looks like an API key/);
    }
    expect(fs.existsSync(file)).toBe(false);
  });

  test("N1: a key-shaped deployment name in the file is dropped on load, not echoed", () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, azure: { deployments: { "gpt-6.2-astra": "AIzaSyFAKE0123456789" } } }));
    const r = loadUserConfig(file);
    expect(r.config.azure?.deployments).toEqual({});
    expect(r.warnings.join("\n")).toMatch(/looks like an API key/);
    expect(r.warnings.join("\n")).not.toContain("AIzaSyFAKE");
  });

  test("N4: with DEFAULT_SEARCH_PROVIDER=both the search note says Scout runs both", () => {
    const view = buildConfigView({ out: () => {}, file, env: { PERPLEXITY_API_KEY: "k", DEFAULT_SEARCH_PROVIDER: "both" } });
    const search = view.roles.find((r: any) => r.id === "search")!;
    expect(search.note).toBe("tachi: grok → perplexity → gemini; scout: both (DEFAULT_SEARCH_PROVIDER)");
    expect(renderConfigScreen(view)).toContain("scout: both (DEFAULT_SEARCH_PROVIDER)");
    const plain = buildConfigView({ out: () => {}, file, env: { PERPLEXITY_API_KEY: "k" } });
    expect(plain.roles.find((r: any) => r.id === "search")!.note).toContain("scout: variant default (perplexity)");
  });
});
