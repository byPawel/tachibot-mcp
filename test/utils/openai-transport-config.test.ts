import { describe, test, expect, beforeEach, afterEach } from "@jest/globals";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EMPTY_USER_CONFIG, loadUserConfig, withConfigSnapshot } from "../../src/config/user-config.js";
import { getOpenAITransport, resolveAzureDeployments } from "../../src/utils/openai-transport.js";

const azureEnv = { TACHI_OPENAI_TRANSPORT: "azure", AZURE_OPENAI_ENDPOINT: "https://r.openai.azure.com", AZURE_OPENAI_API_KEY: "k" };
const cfg = (deployments: Record<string, string>) => ({ ...EMPTY_USER_CONFIG, azure: { deployments } });

let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tachi-azure-cfg-"));
  file = path.join(dir, "config.json");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("config deployments in the transport", () => {
  test("config deployments are used when env has none", () => {
    const t = getOpenAITransport(azureEnv, cfg({ "gpt-6.2-astra": "corp-astra" }));
    expect(t?.resolveModel("gpt-6.2-astra")).toBe("corp-astra");
    expect(t?.resolveModel("gpt-6.2-sol")).toBe("gpt-6.2-sol");
  });

  test("an env entry beats the config entry for the same model", () => {
    const t = getOpenAITransport(
      { ...azureEnv, AZURE_OPENAI_DEPLOYMENTS: "gpt-6.2-astra=env-astra" },
      cfg({ "gpt-6.2-astra": "cfg-astra", "gpt-6.2-sol": "cfg-sol" }),
    );
    expect(t?.resolveModel("gpt-6.2-astra")).toBe("env-astra");
    expect(t?.resolveModel("gpt-6.2-sol")).toBe("cfg-sol");
  });

  test("resolveAzureDeployments reports the source per model", () => {
    const r = resolveAzureDeployments({ AZURE_OPENAI_DEPLOYMENTS: "a=env-a" }, cfg({ a: "cfg-a", b: "cfg-b" }));
    expect(r.source).toEqual({ a: "env", b: "config" });
    expect(r.map.get("a")).toBe("env-a");
  });

  test("config deployments never select Azure on their own", () => {
    const t = getOpenAITransport({ OPENAI_API_KEY: "sk" }, cfg({ "gpt-6.2-astra": "x" }));
    expect(t?.provider).toBe("openai");
    expect(t?.resolveModel("gpt-6.2-astra")).toBe("gpt-6.2-astra");
    expect(t?.responsesUrl).toBe("https://api.openai.com/v1/responses");
  });

  test("with Azure requested but unusable there is still no transport (no fall-through)", () => {
    const t = getOpenAITransport({ TACHI_OPENAI_TRANSPORT: "azure", OPENAI_API_KEY: "sk" }, cfg({ a: "b" }));
    expect(t).toBeNull();
  });

  test("a config entry that looks like a URL or key is ignored at resolve time", () => {
    const r = resolveAzureDeployments({}, cfg({ a: "https://evil.example", b: "sk-abc", c: "ok-name" }));
    expect([...r.map.keys()]).toEqual(["c"]);
  });

  test("an unreadable config file means env only, never a throw", () => {
    fs.writeFileSync(file, "{ not json");
    const env = { ...azureEnv, TACHI_CONFIG_FILE: file, AZURE_OPENAI_DEPLOYMENTS: "m=env-m" };
    const t = getOpenAITransport(env);
    expect(t?.resolveModel("m")).toBe("env-m");
    expect(t?.resolveModel("other")).toBe("other");
  });

  test("the config file is read when no config object is passed", () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, azure: { deployments: { m: "from-file" } } }));
    expect(getOpenAITransport({ ...azureEnv, TACHI_CONFIG_FILE: file })?.resolveModel("m")).toBe("from-file");
  });

  test("a tool call sees one mapping even if the file changes mid-call", async () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, azure: { deployments: { m: "first" } } }));
    const prev = process.env.TACHI_CONFIG_FILE;
    Object.assign(process.env, azureEnv, { TACHI_CONFIG_FILE: file });
    try {
      const seen = await withConfigSnapshot(async () => {
        const a = getOpenAITransport()?.resolveModel("m");
        fs.writeFileSync(file, JSON.stringify({ version: 1, azure: { deployments: { m: "second" } } }));
        const b = getOpenAITransport()?.resolveModel("m");
        return [a, b];
      });
      expect(seen).toEqual(["first", "first"]);
      expect(getOpenAITransport()?.resolveModel("m")).toBe("second");
    } finally {
      for (const k of Object.keys(azureEnv)) delete (process.env as any)[k];
      if (prev === undefined) delete process.env.TACHI_CONFIG_FILE; else process.env.TACHI_CONFIG_FILE = prev;
    }
  });
});

describe("azure section validation on load", () => {
  test("an endpoint or key in the config file is rejected with a warning", () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, azure: { endpoint: "https://x", apiKey: "k", deployments: { m: "n" } } }));
    const r = loadUserConfig(file);
    const w = r.warnings.join(" ");
    expect(w).toContain("azure.endpoint");
    expect(w).toContain("azure.apiKey");
    expect(r.config.azure).toEqual({ deployments: { m: "n" } });
  });

  test("a deployment value shaped like a URL, key, long or odd string is ignored with a warning", () => {
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      azure: { deployments: { a: "https://x.example", b: "sk-123", c: "x".repeat(65), d: "has space", e: 5, ok: "fine-1.2_x" } },
    }));
    const r = loadUserConfig(file);
    expect(r.config.azure?.deployments).toEqual({ ok: "fine-1.2_x" });
    expect(r.warnings.filter((w) => w.includes("azure.deployments"))).toHaveLength(5);
  });

  test("a file without the azure key loads unchanged", () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, roles: { judge: "openai" } }));
    const r = loadUserConfig(file);
    expect(r.config.azure).toBeUndefined();
    expect(r.warnings).toEqual([]);
  });

  test("a non-object azure section is ignored with a warning", () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, azure: "nope" }));
    expect(loadUserConfig(file).warnings.join(" ")).toContain('section "azure"');
  });
});

describe("configFor never reads the default config path for a custom env", () => {
  const saved = process.env.TACHI_CONFIG_FILE;
  afterEach(() => { if (saved === undefined) delete process.env.TACHI_CONFIG_FILE; else process.env.TACHI_CONFIG_FILE = saved; });

  test("custom env without TACHI_CONFIG_FILE uses the process's current config", () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, azure: { deployments: { "gpt-6.2-astra": "proc-astra" } } }));
    process.env.TACHI_CONFIG_FILE = file;
    expect(resolveAzureDeployments({ ...azureEnv }).map.get("gpt-6.2-astra")).toBe("proc-astra");
  });

  test("custom env with TACHI_CONFIG_FILE reads that file", () => {
    const other = path.join(dir, "other.json");
    fs.writeFileSync(other, JSON.stringify({ version: 1, azure: { deployments: { "gpt-6.2-astra": "other-astra" } } }));
    expect(resolveAzureDeployments({ ...azureEnv, TACHI_CONFIG_FILE: other }).map.get("gpt-6.2-astra")).toBe("other-astra");
  });
});

test("the jest environment points TACHI_CONFIG_FILE at a file that does not exist", async () => {
  // Read the value jest.setup put in place (this suite may have changed it above; it restores).
  expect(process.env.TACHI_CONFIG_FILE).toBeTruthy();
  expect(fs.existsSync(process.env.TACHI_CONFIG_FILE!)).toBe(false);
});
