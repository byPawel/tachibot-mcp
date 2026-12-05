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
