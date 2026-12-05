import { describe, test, expect } from "@jest/globals";
import fs from "node:fs";
import path from "node:path";

const SRC_DIR = path.resolve(process.cwd(), "src");
const TOOLS_DIR = path.join(SRC_DIR, "tools");

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return walk(full);
    return e.name.endsWith(".ts") && !e.name.includes(".backup") ? [full] : [];
  });
}

function toolSourceFiles(): string[] {
  return walk(SRC_DIR);
}

describe("model-neutral system prompts", () => {
  test("no system prompt claims to be a named model", () => {
    const hits = toolSourceFiles().flatMap((f) =>
      fs
        .readFileSync(f, "utf8")
        .split("\n")
        .filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l))
        .filter((l) => /You are (Kimi|Qwen|DeepSeek|GLM|MiniMax|Grok|GPT|Gemini|StepFun|Zhipu)/.test(l))
        .map((l) => `${f}: ${l.trim()}`)
    );
    expect(hits).toEqual([]);
  });

  test("planner text sent to models does not name a product (user-facing labels may)", () => {
    const src = fs.readFileSync(path.join(TOOLS_DIR, "planner-tools.ts"), "utf8");
    for (const label of ["KIMI'S", "KIMI ANALYSIS", "QWEN'S", "GPT'S", "PRO ARGUMENTS (Grok)", "- Kimi:"]) {
      expect(src).not.toContain(label);
    }
  });
});
