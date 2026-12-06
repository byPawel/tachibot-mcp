/** The planner tier reads the `planner` role (env > config > pin). */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getPlannerTier, ALL_WORKFLOW_STEPS } from "../../src/tools/planner-tools.js";
import { validateRoleValue } from "../../src/config/roles.js";
import { EMPTY_USER_CONFIG } from "../../src/config/user-config.js";
import { saveUserConfig } from "../helpers/write-config.js";

let saved: Record<string, string | undefined> = {};
let dir: string;
let file: string;
beforeEach(() => {
  saved = { TACHI_PLANNER_TIER: process.env.TACHI_PLANNER_TIER, TACHI_CONFIG_FILE: process.env.TACHI_CONFIG_FILE };
  delete process.env.TACHI_PLANNER_TIER;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "planner-role-"));
  file = path.join(dir, "config.json");
  process.env.TACHI_CONFIG_FILE = file;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(dir, { recursive: true, force: true });
});
const codeStep = () => (ALL_WORKFLOW_STEPS as any[]).find((s) => s.id === "analyze_qwen").tool;

test("default is quality: the code-analysis step picks deepseek_reason", () => {
  expect(getPlannerTier()).toBe("quality");
  expect(codeStep()).toBe("deepseek_reason");
});
test("env standard picks qwen_coder, with the trim and lower-casing kept", () => {
  process.env.TACHI_PLANNER_TIER = "  STANDARD ";
  expect(getPlannerTier()).toBe("standard");
  expect(codeStep()).toBe("qwen_coder");
});
test("config standard applies, and a config edit applies to the next call", () => {
  saveUserConfig({ ...EMPTY_USER_CONFIG, roles: { planner: "standard" } }, file);
  expect(codeStep()).toBe("qwen_coder");
  saveUserConfig({ ...EMPTY_USER_CONFIG, roles: { planner: "quality" } }, file);
  expect(codeStep()).toBe("deepseek_reason");
});
test("env beats config", () => {
  saveUserConfig({ ...EMPTY_USER_CONFIG, roles: { planner: "standard" } }, file);
  process.env.TACHI_PLANNER_TIER = "quality";
  expect(getPlannerTier()).toBe("quality");
});
test("validateRoleValue folds case for choice roles", () => {
  expect(validateRoleValue("planner", "STANDARD")).toBeNull();
  expect(validateRoleValue("judge", "OpenAI")).toBeNull();
  expect(validateRoleValue("planner", "turbo")).not.toBeNull();
});
