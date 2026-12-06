/**
 * Invariant c: a key-shaped value (sk-, xai-, AIza, pplx-) is never used as a role value, from
 * the file or the env, and no screen or warning ever prints it.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { runConfigCommand } = await import("../../src/cli/config.js");
const { resolveRole, validateRoleValue, ROLES } = await import("../../src/config/roles.js");
const { doctorTool } = await import("../../src/tools/doctor-tool.js");

const KIMI_KEY = "sk-or-v1-0123456789abcdef0123456789abcdef";
const JUDGE_KEY = "sk-proj-ZYXWVUT987654321";
const PROMPT_KEY = "pplx-abcdef1234567890";
const ENV_KEY = "xai-ENVKEY0123456789";

let dir: string, file: string;
const saved = { ...process.env };
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "key-shaped-"));
  file = path.join(dir, "config.json");
  process.env.TACHI_CONFIG_FILE = file;
  for (const k of ["TACHI_MODEL_KIMI", "TACHI_JUDGE", "TACHI_PROMPT_SEARCH"]) delete process.env[k];
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    roles: { "model.kimi": KIMI_KEY, judge: JUDGE_KEY },
    prompts: { search: PROMPT_KEY },
  }));
});
afterEach(() => {
  process.env = { ...saved };
  fs.rmSync(dir, { recursive: true, force: true });
});

const run = (argv: string[], env: NodeJS.ProcessEnv = process.env) => {
  const lines: string[] = [];
  runConfigCommand(argv, { out: (s) => lines.push(s), file, env });
  return lines.join("\n");
};
const noKey = (text: string) => {
  for (const k of [KIMI_KEY, JUDGE_KEY, PROMPT_KEY, ENV_KEY]) expect(text).not.toContain(k);
  expect(text).not.toMatch(/sk-or-v1|sk-proj|pplx-abc|xai-ENV/);
};

test("validateRoleValue rejects key-shaped values for every settable role kind without echoing them", () => {
  for (const r of ROLES.filter((x) => !x.watchOnly)) {
    for (const v of ["sk-abc", "xai-abc", "AIzaSyabc", "pplx-abc"]) {
      const err = validateRoleValue(r.id, v);
      expect(err).toMatch(/looks like an API key/);
      expect(err).not.toContain(v);
    }
  }
});

test("from the file: both ignored, pins used, warning names role and source", () => {
  const kimi = resolveRole("model.kimi");
  const judge = resolveRole("judge");
  expect(kimi.source).toBe("default");
  expect(kimi.value).toBe(ROLES.find((r) => r.id === "model.kimi")!.pinned);
  expect(judge.value).toBe("gemini");
  expect(kimi.warnings.join("\n")).toMatch(/config roles\.model\.kimi: .*looks like an API key/);
  noKey([...kimi.warnings, ...judge.warnings].join("\n"));
});

test("from the env: ignored with a warning that names the env var, value not echoed", () => {
  const r = resolveRole("model.kimi", { TACHI_MODEL_KIMI: ENV_KEY });
  expect(r.source).toBe("default");
  expect(r.warnings.join("\n")).toMatch(/TACHI_MODEL_KIMI: .*looks like an API key/);
  noKey(r.warnings.join("\n"));
});

test("config list, config list --json and get never print the value", () => {
  const list = run(["list"]);
  expect(list).toMatch(/looks like an API key/);
  noKey(list);
  noKey(run(["list", "--json"]));
  noKey(run(["get", "roles.model.kimi"]));
  noKey(run(["get", "prompts.search"]));
  noKey(run(["list"], { ...process.env, TACHI_MODEL_KIMI: ENV_KEY, TACHI_PROMPT_SEARCH: ENV_KEY }));
});

test("doctor never prints the value", async () => {
  const out = String(await doctorTool.execute({} as any, { log: { info: () => {} } }));
  expect(out).toMatch(/looks like an API key/);
  noKey(out);
});
