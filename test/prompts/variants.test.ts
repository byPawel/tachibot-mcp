import { describe, test, expect, afterEach, beforeAll, afterAll } from "@jest/globals";
import os from "node:os";
import path from "node:path";
import { EMPTY_USER_CONFIG } from "../../src/config/user-config.js";
import { FORMAT_INSTRUCTION } from "../../src/utils/format-constants.js";

const { composeSystemPrompt, resolvePromptVariant, promptWarnings, PROMPT_VARIANTS } = await import("../../src/prompts/variants.js");
const { PROMPT_BUILDERS, PROMPT_ROLE_OF } = await import("../../src/prompts/builders.js");

const withPrompts = (prompts: Record<string, string>) => ({ ...EMPTY_USER_CONFIG, prompts });

describe("composeSystemPrompt", () => {
  test("default variant: body then the format block, no STYLE line", () => {
    expect(composeSystemPrompt("Find sources.", "search", {}, EMPTY_USER_CONFIG)).toBe("Find sources.\n" + FORMAT_INSTRUCTION);
  });

  test("a selected variant sits immediately before the format block", () => {
    const p = composeSystemPrompt("Find sources.", "search", {}, withPrompts({ search: "cited" }));
    expect(p.indexOf("STYLE: Give every claim")).toBeGreaterThan(p.indexOf("Find sources."));
    expect(p.endsWith("\nSTYLE: " + PROMPT_VARIANTS.search[1].text + "\n" + FORMAT_INSTRUCTION)).toBe(true);
  });

  test("the format block is never emitted twice", () => {
    const p = composeSystemPrompt("Find sources.\n" + FORMAT_INSTRUCTION, "search", {}, withPrompts({ search: "deep" }));
    expect(p.split(FORMAT_INSTRUCTION)).toHaveLength(2);
    expect(p.endsWith(FORMAT_INSTRUCTION)).toBe(true);
  });

  test("format:false keeps the style last and adds no format block", () => {
    const p = composeSystemPrompt("Find sources.", "search", {}, withPrompts({ search: "brief" }), { format: false });
    expect(p).not.toContain(FORMAT_INSTRUCTION);
    expect(p.endsWith(PROMPT_VARIANTS.search[3].text)).toBe(true);
  });
});

describe("resolvePromptVariant", () => {
  test("env beats config; unknown id falls back to default with a warning", () => {
    expect(resolvePromptVariant("coder", { TACHI_PROMPT_CODER: "patch" }, withPrompts({ coder: "explain" })).variant.id).toBe("patch");
    const r = resolvePromptVariant("coder", {}, withPrompts({ coder: "haiku" }));
    expect(r.variant.id).toBe("default");
    expect(r.source).toBe("default");
    expect(r.warnings[0]).toContain("haiku");
  });

  test("a bad env value falls through to config, with a warning", () => {
    const r = resolvePromptVariant("coder", { TACHI_PROMPT_CODER: "nope" }, withPrompts({ coder: "explain" }));
    expect(r.variant.id).toBe("explain");
    expect(r.source).toBe("config");
    expect(r.warnings[0]).toContain("nope");
  });

  test("an unknown id never throws on the request path and is surfaced by promptWarnings", () => {
    const cfg = withPrompts({ search: "zzz" });
    expect(() => composeSystemPrompt("x", "search", {}, cfg)).not.toThrow();
    expect(composeSystemPrompt("x", "search", {}, cfg)).toBe("x\n" + FORMAT_INSTRUCTION);
    expect(promptWarnings({}, cfg).join("\n")).toContain("zzz");
  });
});

describe("rendered system prompts", () => {
  // Never read the developer's real config: point at a file that does not exist.
  let savedConfigFile: string | undefined;
  beforeAll(() => {
    savedConfigFile = process.env.TACHI_CONFIG_FILE;
    process.env.TACHI_CONFIG_FILE = path.join(os.tmpdir(), `prompts-test-${process.pid}-missing`, "config.json");
  });
  afterAll(() => {
    if (savedConfigFile === undefined) delete process.env.TACHI_CONFIG_FILE;
    else process.env.TACHI_CONFIG_FILE = savedConfigFile;
  });

  test("coder: patch never unconditionally overrides an output shape", () => {
    const patch = PROMPT_VARIANTS.coder.find((v) => v.id === "patch")!;
    expect(patch.text).not.toMatch(/^Return a minimal patch/);
    process.env.TACHI_PROMPT_CODER = "patch";
    const p = PROMPT_BUILDERS.minimax_code();
    expect(p).toContain("[CRITICAL|WARNING|INFO]");
    expect(p).toContain("keep the required output format");
  });

  const render = () => Object.fromEntries(Object.entries(PROMPT_BUILDERS).map(([k, f]) => [k, f()]));
  const KEYS = ["TACHI_PROMPT_SEARCH", "TACHI_PROMPT_CODER", "TACHI_PROMPT_SUBAGENT"];
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  test("jurors keep distinct system prompts", () => {
    const jurors = Object.keys(PROMPT_BUILDERS).filter((k) => k.startsWith("jury:"));
    expect(jurors.length).toBeGreaterThan(5);
    expect(new Set(jurors.map((k) => PROMPT_BUILDERS[k]())).size).toBe(jurors.length);
  });

  test("rendered prompts match the committed snapshot", () => {
    for (const k of KEYS) delete process.env[k];
    expect(render()).toMatchSnapshot();
  });

  // Output contracts: every preset of a tool's role must leave the tool's own instructions and the
  // format block (verdict line, no-bold rules) intact, with the format block exactly once and last.
  const CONTRACTS: Record<string, string[]> = {
    grok_search: ["Provide concise, factual results with sources.", "Limit search to"],
    grok_search_lite: ["Provide concise, factual results with sources.", "Limit search to"],
    perplexity_ask: ["Provide accurate info with sources."],
    openai_search: ["Always include sources."],
    gemini_search: ["Always cite your sources with URLs", "Include publication dates when available"],
    qwen_coder: ["Focus on: clean code, best practices, performance, and maintainability."],
    kimi_code: ["minimal changes for fixes"],
    minimax_code: ["Code in fenced blocks. No conversational filler.", "OUTPUT:"],
  };

  for (const [tool, role] of Object.entries(PROMPT_ROLE_OF)) {
    for (const variant of PROMPT_VARIANTS[role]) {
      test(`${tool} keeps its output contract under ${role} preset "${variant.id}"`, () => {
        process.env[`TACHI_PROMPT_${role.toUpperCase()}`] = variant.id;
        const p = PROMPT_BUILDERS[tool]();
        for (const needle of CONTRACTS[tool] ?? []) expect(p).toContain(needle);
        if (variant.text) expect(p).toContain("STYLE: " + variant.text);
        else expect(p).not.toContain("STYLE:");
        if (tool === "openai_search" || tool === "gemini_search") {
          expect(p).not.toContain(FORMAT_INSTRUCTION);
        } else {
          expect(p.split(FORMAT_INSTRUCTION)).toHaveLength(2);
          expect(p.endsWith(FORMAT_INSTRUCTION)).toBe(true);
          if (variant.text) expect(p.indexOf("STYLE:")).toBeLessThan(p.indexOf(FORMAT_INSTRUCTION));
        }
      });
    }
  }

  test("jurors keep their own brief under every subagent preset", () => {
    for (const variant of PROMPT_VARIANTS.subagent) {
      process.env.TACHI_PROMPT_SUBAGENT = variant.id;
      const prompts = Object.entries(render()).filter(([k]) => k.startsWith("jury:"));
      expect(new Set(prompts.map(([, v]) => v)).size).toBe(prompts.length);
    }
  });
});
