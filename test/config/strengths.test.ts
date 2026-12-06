import { describe, test, expect } from "@jest/globals";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ROLES } from "../../src/config/roles.js";
import { PROVIDER_GROUPS } from "../../src/tools/provider-catalog.js";
import { STRENGTHS, STRENGTHS_AS_OF } from "../../src/config/strengths.js";

const known = new Set(PROVIDER_GROUPS.flatMap((g) => g.tools).concat(["tachi", "scout", "planner_maker"]));
const roleIds = new Set(ROLES.map((r) => r.id));
const picks = STRENGTHS.flatMap((s) => [s.best, ...s.alternatives]);

describe("STRENGTHS", () => {
  test("every tool is registered and every roleId exists", () => {
    for (const p of picks) {
      expect(known.has(p.tool)).toBe(true);
      if (p.roleId) expect(roleIds.has(p.roleId)).toBe(true);
      else expect(p.provider).toBeTruthy();
    }
  });
  test("task ids are unique; asOf is ISO; why is non-empty; basis is valid", () => {
    expect(new Set(STRENGTHS.map((s) => s.task)).size).toBe(STRENGTHS.length);
    for (const s of STRENGTHS) {
      expect(s.asOf).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(["measured", "maintainer"]).toContain(s.basis);
      expect(s.title.length).toBeGreaterThan(0);
    }
    for (const p of picks) expect(p.why.trim().length).toBeGreaterThan(0);
  });
  test("STRENGTHS_AS_OF is the newest entry date", () => {
    expect(STRENGTHS_AS_OF).toBe([...STRENGTHS.map((s) => s.asOf)].sort().pop());
  });
  test("no hard-coded model id in the file", () => {
    const raw = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src/config/strengths.ts"), "utf8");
    // Source comments quote CLAUDE.md verbatim (ids included); only code and strings must be id-free.
    const text = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    expect(text).not.toMatch(/\b(gpt|gemini|grok|kimi|glm|qwen|step|minimax|deepseek|claude)[-/]?v?\d/i);
    expect(text).not.toMatch(/[a-z]+-\d/);
  });
});
