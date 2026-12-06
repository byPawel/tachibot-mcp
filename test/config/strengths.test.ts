import { describe, test, expect } from "@jest/globals";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ROLES } from "../../src/config/roles.js";
import { PROVIDER_GROUPS } from "../../src/tools/provider-catalog.js";
import { STRENGTHS, STRENGTHS_AS_OF } from "../../src/config/strengths.js";

const srcPath = (rel: string) => path.resolve(path.dirname(fileURLToPath(import.meta.url)), rel);
const known = new Set(PROVIDER_GROUPS.flatMap((g) => g.tools).concat(["tachi", "scout", "planner_maker"]));
const roleIds = new Set(ROLES.map((r) => r.id));
const picks = STRENGTHS.flatMap((s) => [s.best, ...s.alternatives]);

describe("STRENGTHS", () => {
  test("every tool is registered and every roleId exists", () => {
    for (const p of picks) {
      expect(known.has(p.tool)).toBe(true);
      if (p.roleId) {
        expect(roleIds.has(p.roleId)).toBe(true);
        expect(ROLES.find((r) => r.id === p.roleId)!.usedBy).toContain(p.tool);
      }
      else expect(p.provider || p.panel).toBeTruthy();
    }
  });
  test("task ids are unique; asOf is ISO; why is non-empty; basis is valid", () => {
    expect(new Set(STRENGTHS.map((s) => s.task)).size).toBe(STRENGTHS.length);
    for (const s of STRENGTHS) {
      if (s.asOf !== undefined) expect(s.asOf).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(["measured", "maintainer"]).toContain(s.basis);
      expect(s.title.length).toBeGreaterThan(0);
    }
    for (const p of picks) expect(p.why.trim().length).toBeGreaterThan(0);
  });
  test("STRENGTHS_AS_OF is the newest entry date", () => {
    expect(STRENGTHS_AS_OF).toBe(STRENGTHS.map((s) => s.asOf).filter(Boolean).sort().pop());
  });
  test("every ranked entry's source comment contains a ranking word from the source", () => {
    const raw = fs.readFileSync(srcPath("../../src/config/strengths.ts"), "utf8");
    for (const s of STRENGTHS.filter((x) => x.kind === "ranked")) {
      const at = raw.indexOf(`task: "${s.task}"`);
      const before = raw.slice(0, raw.lastIndexOf("\n  {", at)).split("\n");
      const comment: string[] = [];
      for (let i = before.length - 1; i >= 0 && /^\s*\/\//.test(before[i]); i--) comment.unshift(before[i]);
      expect(comment.join("\n")).toMatch(/strongest|runner|\d+\/\d+\/\d+/);
    }
    expect(STRENGTHS.filter((x) => x.kind === "ranked").map((x) => x.task)).toEqual(["algorithms", "cited-search"]);
  });
  test("no hard-coded model id in strengths.ts or info.ts", () => {
    for (const f of ["../../src/config/strengths.ts", "../../src/cli/info.ts"]) {
      const raw = fs.readFileSync(srcPath(f), "utf8");
      // Source comments quote CLAUDE.md verbatim (ids included); only code and strings must be id-free.
      const text = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      expect(text).not.toMatch(/\b(gpt|gemini|grok|kimi|glm|qwen|step|minimax|deepseek|claude)[-/]?v?\d/i);
      expect(text).not.toMatch(/[a-z]+-\d/);
    }
  });
});
