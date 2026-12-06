import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  EMPTY_USER_CONFIG,
  currentConfig,
  getUserConfigPath,
  loadUserConfig,
  updateUserConfig,
  withConfigSnapshot,
} from "../../src/config/user-config.js";
import { saveUserConfig } from "../helpers/write-config.js";

let dir: string;
let file: string;
const savedEnv = process.env.TACHI_CONFIG_FILE;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tachi-userconfig-"));
  file = path.join(dir, "config.json");
});
afterEach(() => {
  if (savedEnv === undefined) delete process.env.TACHI_CONFIG_FILE;
  else process.env.TACHI_CONFIG_FILE = savedEnv;
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Rewrite the file and push mtime forward so the cache key always changes. */
function rewrite(f: string, body: string): void {
  fs.writeFileSync(f, body);
  const t = new Date(Date.now() + 5000 + Math.floor(Math.random() * 100000));
  fs.utimesSync(f, t, t);
}

describe("user-config store", () => {
  test("missing file → empty config, no warnings", () => {
    expect(loadUserConfig(path.join(dir, "nope.json"))).toEqual({ config: EMPTY_USER_CONFIG, warnings: [] });
  });

  test("malformed file → empty config, one warning, file untouched", () => {
    fs.writeFileSync(file, "{ not json");
    const r = loadUserConfig(file);
    expect(r.config).toEqual(EMPTY_USER_CONFIG);
    expect(r.warnings).toHaveLength(1);
    expect(fs.readFileSync(file, "utf8")).toBe("{ not json");
  });

  test("wrong-typed section is dropped with a warning, valid sections kept", () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, roles: { judge: "openai" }, prompts: 7 }));
    const r = loadUserConfig(file);
    expect(r.config.roles).toEqual({ judge: "openai" });
    expect(r.config.prompts).toEqual({});
    expect(r.warnings.join(" ")).toContain("prompts");
  });

  test("save then load round-trips and leaves no temp file", () => {
    saveUserConfig({ version: 1, roles: { judge: "openai" }, prompts: { search: "cited" }, auto: {} }, file);
    expect(loadUserConfig(file).config.prompts.search).toBe("cited");
    expect(fs.readdirSync(dir)).toEqual([path.basename(file)]);
  });

  test("an edit on disk is seen by the next load", () => {
    saveUserConfig({ ...EMPTY_USER_CONFIG, roles: { judge: "openai" } }, file);
    loadUserConfig(file);
    fs.writeFileSync(file, JSON.stringify({ version: 1, roles: { judge: "gemini" } }));
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
    expect(loadUserConfig(file).config.roles.judge).toBe("gemini");
  });

  test("getUserConfigPath honours TACHI_CONFIG_FILE, else config dir", () => {
    expect(getUserConfigPath({ TACHI_CONFIG_FILE: "/x/y.json" } as NodeJS.ProcessEnv)).toBe("/x/y.json");
    expect(path.basename(getUserConfigPath({} as NodeJS.ProcessEnv))).toBe("config.json");
  });
});

describe("updateUserConfig (D3)", () => {
  test("two concurrent updates setting different roles keep both", async () => {
    await Promise.all([
      Promise.resolve().then(() => updateUserConfig((c) => ({ ...c, roles: { ...c.roles, judge: "openai" } }), file)),
      Promise.resolve().then(() => updateUserConfig((c) => ({ ...c, roles: { ...c.roles, search: "grok" } }), file)),
    ]);
    expect(loadUserConfig(file).config.roles).toEqual({ judge: "openai", search: "grok" });
    expect(fs.readdirSync(dir)).toEqual([path.basename(file)]);
  });

  test("re-reads from disk inside the lock (does not write a stale object)", () => {
    saveUserConfig({ ...EMPTY_USER_CONFIG, roles: { judge: "openai" } }, file);
    loadUserConfig(file);
    rewrite(file, JSON.stringify({ version: 1, roles: { judge: "openai", extra: "x" } }));
    const out = updateUserConfig((c) => ({ ...c, roles: { ...c.roles, search: "grok" } }), file);
    expect(out.roles).toEqual({ judge: "openai", extra: "x", search: "grok" });
  });

  test("a stale lock (older than 10 s) is taken over", () => {
    const lock = `${file}.lock`;
    fs.writeFileSync(lock, "");
    const old = new Date(Date.now() - 20_000);
    fs.utimesSync(lock, old, old);
    updateUserConfig((c) => ({ ...c, roles: { judge: "gemini" } }), file);
    expect(loadUserConfig(file).config.roles.judge).toBe("gemini");
    expect(fs.existsSync(lock)).toBe(false);
  });

  test("a fresh lock held by someone else times out and throws, lock left alone", () => {
    const lock = `${file}.lock`;
    fs.writeFileSync(lock, "");
    expect(() => updateUserConfig((c) => c, file)).toThrow(/lock/i);
    expect(fs.existsSync(lock)).toBe(true);
  }, 10_000);

  test("preserves invalid sections, unknown keys and a newer version", () => {
    rewrite(file, JSON.stringify({ version: 1, roles: { a: "x" }, prompts: 7, future: { k: 1 } }));
    const out = updateUserConfig((c) => ({ ...c, roles: { ...c.roles, b: "y" } }), file);
    expect(out.roles).toEqual({ a: "x", b: "y" });
    const disk = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(disk).toEqual({ version: 1, roles: { a: "x", b: "y" }, prompts: 7, future: { k: 1 } });

    rewrite(file, JSON.stringify({ version: 2, roles: { a: "x" } }));
    updateUserConfig((c) => ({ ...c, roles: { ...c.roles, b: "y" } }), file);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).version).toBe(2);
  });

  test("one holder never deletes another's fresh lock", () => {
    const lock = `${file}.lock`;
    updateUserConfig((c) => {
      // simulate: our lock went stale and someone else took over with a fresh one
      fs.writeFileSync(lock, "someone-else");
      return c;
    }, file);
    expect(fs.readFileSync(lock, "utf8")).toBe("someone-else");
  });

  test("lock is released when mutate throws", () => {
    expect(() => updateUserConfig(() => { throw new Error("boom"); }, file)).toThrow("boom");
    expect(fs.existsSync(`${file}.lock`)).toBe(false);
  });

  test("refuses to overwrite a corrupt file", () => {
    fs.writeFileSync(file, "{ not json");
    expect(() => updateUserConfig((c) => c, file)).toThrow();
    expect(fs.readFileSync(file, "utf8")).toBe("{ not json");
  });
});

describe("last valid config (D3)", () => {
  test("corrupt the file after a good load → good config still returned with a warning", () => {
    saveUserConfig({ ...EMPTY_USER_CONFIG, roles: { judge: "openai" } }, file);
    expect(loadUserConfig(file).config.roles.judge).toBe("openai");
    rewrite(file, "{ not json");
    const r = loadUserConfig(file);
    expect(r.config.roles.judge).toBe("openai");
    expect(r.warnings).toHaveLength(1);
    // a later valid edit is visible
    rewrite(file, JSON.stringify({ version: 1, roles: { judge: "gemini" } }));
    expect(loadUserConfig(file)).toEqual({ config: expect.objectContaining({ roles: { judge: "gemini" } }), warnings: [] });
  });

  test("memory is keyed by path: another file's corruption does not borrow this file's config", () => {
    saveUserConfig({ ...EMPTY_USER_CONFIG, roles: { judge: "openai" } }, file);
    loadUserConfig(file);
    const other = path.join(dir, "other.json");
    fs.writeFileSync(other, "{ not json");
    const r = loadUserConfig(other);
    expect(r.config).toEqual(EMPTY_USER_CONFIG);
    expect(r.warnings).toHaveLength(1);
  });

  test("default path: currentConfig() keeps the good config after corruption", () => {
    process.env.TACHI_CONFIG_FILE = file;
    saveUserConfig({ ...EMPTY_USER_CONFIG, roles: { judge: "openai" } }, file);
    expect(currentConfig().roles.judge).toBe("openai");
    rewrite(file, "][");
    expect(currentConfig().roles.judge).toBe("openai");
    expect(loadUserConfig().warnings).toHaveLength(1);
  });

  test("never throws when the path is unreadable (a directory)", () => {
    fs.mkdirSync(file);
    const r = loadUserConfig(file);
    expect(r.config).toEqual(EMPTY_USER_CONFIG);
    expect(r.warnings.length).toBeGreaterThan(0);
  });
});

describe("withConfigSnapshot (D1)", () => {
  test("rewriting the file mid-snapshot yields the identical object; visible afterwards", async () => {
    process.env.TACHI_CONFIG_FILE = file;
    saveUserConfig({ ...EMPTY_USER_CONFIG, roles: { judge: "openai" } }, file);
    let a: unknown, b: unknown, ca: unknown;
    await withConfigSnapshot(async () => {
      a = loadUserConfig();
      rewrite(file, JSON.stringify({ version: 1, roles: { judge: "gemini" } }));
      await new Promise((r) => setTimeout(r, 5));
      b = loadUserConfig();
      ca = currentConfig();
    });
    expect(b).toBe(a);
    expect(ca).toBe((a as { config: unknown }).config);
    expect((a as { config: { roles: { judge: string } } }).config.roles.judge).toBe("openai");
    expect(currentConfig().roles.judge).toBe("gemini");
  });

  test("an explicit file argument bypasses the snapshot", async () => {
    process.env.TACHI_CONFIG_FILE = file;
    const other = path.join(dir, "other.json");
    saveUserConfig({ ...EMPTY_USER_CONFIG, roles: { judge: "x" } }, other);
    await withConfigSnapshot(async () => {
      expect(loadUserConfig(other).config.roles.judge).toBe("x");
    });
  });

  test("concurrent snapshots are isolated", async () => {
    process.env.TACHI_CONFIG_FILE = file;
    saveUserConfig({ ...EMPTY_USER_CONFIG, roles: { judge: "one" } }, file);
    const first = withConfigSnapshot(async () => {
      await new Promise((r) => setTimeout(r, 30));
      return currentConfig().roles.judge;
    });
    await new Promise((r) => setTimeout(r, 5));
    rewrite(file, JSON.stringify({ version: 1, roles: { judge: "two" } }));
    const second = withConfigSnapshot(async () => currentConfig().roles.judge);
    expect(await first).toBe("one");
    expect(await second).toBe("two");
  });
});

describe("cross-process write lock (D3)", () => {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const modUrl = pathToFileURL(path.join(repo, "src/config/user-config.ts")).href;

  function runChild(script: string, tag: string, n: number): Promise<number> {
    return new Promise((resolve) => {
      const p = spawn(path.join(repo, "node_modules/.bin/tsx"), [script, file, tag, String(n)], { cwd: repo, stdio: "inherit" });
      p.on("exit", (code) => resolve(code ?? 1));
    });
  }

  test("two processes writing different roles in parallel keep every write", async () => {
    const script = path.join(dir, "child.mts");
    fs.writeFileSync(script, `
      import { updateUserConfig } from ${JSON.stringify(modUrl)};
      const [file, tag, n] = process.argv.slice(2);
      for (let i = 0; i < Number(n); i++) {
        updateUserConfig((c) => {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15); // widen the race window
          return { ...c, roles: { ...c.roles, [tag + i]: "v" } };
        }, file);
      }
    `);
    const [a, b] = await Promise.all([runChild(script, "a", 8), runChild(script, "b", 8)]);
    expect([a, b]).toEqual([0, 0]);
    const roles = loadUserConfig(file).config.roles;
    expect(Object.keys(roles).sort()).toHaveLength(16);
    expect(fs.readdirSync(dir).sort()).toEqual(["child.mts", "config.json"]);
  }, 30_000);
});
