/** The committed Claude Code plugin matches the repo, and a blank plugin setting never hides a key. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { applyPluginKeys, PLUGIN_KEY_VARS } from "../../src/utils/load-env.js";

const root = process.cwd(); // jest runs from the repo root (ESM: no __dirname)
const read = (rel: string) => JSON.parse(fs.readFileSync(path.join(root, rel), "utf8"));

test("plugin/ is what the generator writes from the current skills and version", () => {
  const out = execFileSync("node", ["scripts/build-plugin.mjs", "--check"], { cwd: root, encoding: "utf8" });
  expect(out).toContain("up to date");
});

test("the plugin runs the npm package at its own version and asks for every key the server maps", () => {
  const version = read("package.json").version;
  const manifest = read("plugin/.claude-plugin/plugin.json");
  const server = manifest.mcpServers.tachibot;
  expect(manifest.version).toBe(version);
  expect(server.args).toContain(`tachibot-mcp@${version}`);
  expect(Object.keys(server.env).sort()).toEqual(PLUGIN_KEY_VARS.map((k) => `TACHI_PLUGIN_${k}`).sort());
  for (const [envVar, value] of Object.entries<string>(server.env)) {
    const id = /^\$\{user_config\.([a-z_]+)\}$/.exec(value)?.[1];
    expect(manifest.userConfig[id!]).toMatchObject({ sensitive: true, required: false });
    expect(envVar).toBe(`TACHI_PLUGIN_${id!.toUpperCase()}`);
  }
});

test("no generated skill still names the hand-added server's tools", () => {
  const skills = path.join(root, "plugin", "skills");
  for (const name of fs.readdirSync(skills)) {
    expect(fs.readFileSync(path.join(skills, name, "SKILL.md"), "utf8")).not.toContain("mcp__tachibot-mcp__");
  }
});

test("a plugin key fills an unset key only; blank and unreplaced values are ignored", () => {
  const env: NodeJS.ProcessEnv = {
    TACHI_PLUGIN_OPENROUTER_API_KEY: " from-plugin ",
    TACHI_PLUGIN_OPENAI_API_KEY: "from-plugin", OPENAI_API_KEY: "from-shell",
    TACHI_PLUGIN_GEMINI_API_KEY: "", GEMINI_API_KEY: "from-shell",
    TACHI_PLUGIN_GROK_API_KEY: "${user_config.grok_api_key}",
    TACHI_PLUGIN_PERPLEXITY_API_KEY: "   ",
  };
  expect(applyPluginKeys(env)).toEqual(["OPENROUTER_API_KEY"]);
  expect(env.OPENROUTER_API_KEY).toBe("from-plugin");
  expect(env.OPENAI_API_KEY).toBe("from-shell");
  expect(env.GEMINI_API_KEY).toBe("from-shell");
  expect(env.GROK_API_KEY).toBeUndefined();
  expect(env.PERPLEXITY_API_KEY).toBeUndefined();
});

test("every generated plugin file is tracked by git, so a marketplace install gets all of it", () => {
  const tracked = new Set(execFileSync("git", ["ls-files", "plugin"], { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean));
  const walk = (dir: string): string[] => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.posix.join(dir, e.name)) : [path.posix.join(dir, e.name)]);
  expect(walk("plugin").filter((f) => !tracked.has(f))).toEqual([]);
});
