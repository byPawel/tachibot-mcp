import { describe, test, expect } from "@jest/globals";
import fs from "node:fs";
import path from "node:path";

const TOOLS_DIR = path.resolve(process.cwd(), "src/tools");

function toolSourceFiles(): string[] {
  return fs
    .readdirSync(TOOLS_DIR)
    .filter((f) => f.endsWith(".ts") && !f.includes(".backup"))
    .map((f) => path.join(TOOLS_DIR, f));
}

describe("model-neutral system prompts", () => {
  test("no system prompt claims to be a named model", () => {
    const hits = toolSourceFiles().flatMap((f) =>
      fs
        .readFileSync(f, "utf8")
        .split("\n")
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
