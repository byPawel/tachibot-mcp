import { describe, test, expect, beforeEach, afterEach } from "@jest/globals";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadUserConfig } from "../../src/config/user-config.js";

const { runConfigCommand, buildConfigView, renderConfigScreen } = await import("../../src/cli/config.js");

const azureEnv = { TACHI_OPENAI_TRANSPORT: "azure", AZURE_OPENAI_ENDPOINT: "https://r.openai.azure.com", AZURE_OPENAI_API_KEY: "k" };
let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tachi-config-azure-"));
  file = path.join(dir, "config.json");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const mk = (env: NodeJS.ProcessEnv = {}) => {
  const lines: string[] = [];
  return { io: { out: (s: string) => lines.push(s), file, env }, lines };
};

describe("tachibot config azure", () => {
  test("map then unmap round-trips", () => {
    const { io } = mk();
    expect(runConfigCommand(["azure", "map", "gpt-6.2-sol", "corp-sol"], io)).toBe(0);
    expect(loadUserConfig(file).config.azure?.deployments).toEqual({ "gpt-6.2-sol": "corp-sol" });
    expect(runConfigCommand(["azure", "unmap", "gpt-6.2-sol"], io)).toBe(0);
    expect(loadUserConfig(file).config.azure?.deployments).toEqual({});
  });

  test.each([
    ["a URL", "https://x.openai.azure.com"],
    ["an sk- key", "sk-abcdef"],
    ["too long", "x".repeat(65)],
    ["odd characters", "my deployment"],
    ["a path", "a/b"],
  ])("map rejects a value that is %s: exit 1, no write", (_n, value) => {
    const { io, lines } = mk();
    expect(runConfigCommand(["azure", "map", "gpt-6.2-sol", value], io)).toBe(1);
    expect(lines.join("\n")).toMatch(/^error:/);
    expect(fs.existsSync(file)).toBe(false);
  });

  test("map warns, but still writes, for a model id nothing uses", () => {
    const { io, lines } = mk();
    expect(runConfigCommand(["azure", "map", "gpt-9-imaginary", "dep"], io)).toBe(0);
    expect(lines.join("\n")).toMatch(/warning: no OpenAI role or model constant uses "gpt-9-imaginary"/);
    expect(loadUserConfig(file).config.azure?.deployments).toEqual({ "gpt-9-imaginary": "dep" });
  });

  test("map of a known id does not warn", () => {
    const { io, lines } = mk(azureEnv);
    runConfigCommand(["azure", "map", "gpt-6.2-astra", "corp-astra"], io);
    expect(lines.join("\n")).not.toMatch(/warning/);
  });

  test("map keeps other sections and unrelated keys in the file", () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, roles: { judge: "openai" }, extra: { keep: true } }));
    runConfigCommand(["azure", "map", "gpt-6.2-sol", "corp-sol"], mk().io);
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(raw.roles).toEqual({ judge: "openai" });
    expect(raw.extra).toEqual({ keep: true });
    expect(raw.azure).toEqual({ deployments: { "gpt-6.2-sol": "corp-sol" } });
  });

  test("the written file never contains an endpoint or credential", () => {
    runConfigCommand(["azure", "map", "gpt-6.2-sol", "corp-sol"], mk(azureEnv).io);
    expect(fs.readFileSync(file, "utf8")).not.toMatch(/https?:|api[_-]?key|sk-|token/i);
  });

  test("show lists the mappings and says when Azure is not selected", () => {
    const { io, lines } = mk();
    runConfigCommand(["azure", "map", "gpt-6.2-sol", "corp-sol"], io);
    lines.length = 0;
    expect(runConfigCommand(["azure"], io)).toBe(0);
    expect(lines.join("\n")).toMatch(/not selected/);
    expect(lines.join("\n")).toContain("gpt-6.2-sol -> corp-sol  (config)");
  });

  test("usage errors exit 1", () => {
    const { io } = mk();
    expect(runConfigCommand(["azure", "map", "only-one"], io)).toBe(1);
    expect(runConfigCommand(["azure", "unmap"], io)).toBe(1);
    expect(runConfigCommand(["azure", "bogus"], io)).toBe(1);
  });
});

describe("AZURE DEPLOYMENTS screen section", () => {
  test("the screen marks an unmapped model when Azure is selected", () => {
    const view = buildConfigView({ out: () => {}, file, env: azureEnv });
    expect(view.azure?.selected).toBe(true);
    expect(view.azure?.usable).toBe(true);
    expect(view.azure?.deployments.find((d) => d.model === "gpt-6.2-astra")).toMatchObject({ source: "unmapped", deployment: null });
    const screen = renderConfigScreen(view);
    expect(screen).toContain("AZURE DEPLOYMENTS");
    expect(screen).toContain("unmapped — sent as-is");
  });

  test("mapped ids show the deployment and where it came from", () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, azure: { deployments: { "gpt-6.2-astra": "cfg-astra", "gpt-6.2-sol": "cfg-sol" } } }));
    const env = { ...azureEnv, AZURE_OPENAI_DEPLOYMENTS: "gpt-6.2-sol=env-sol" };
    const rows = buildConfigView({ out: () => {}, file, env }).azure!.deployments;
    expect(rows.find((d) => d.model === "gpt-6.2-astra")).toMatchObject({ deployment: "cfg-astra", source: "config" });
    expect(rows.find((d) => d.model === "gpt-6.2-sol")).toMatchObject({ deployment: "env-sol", source: "env" });
    const screen = renderConfigScreen(buildConfigView({ out: () => {}, file, env }));
    expect(screen).toMatch(/gpt-6\.2-astra\s+cfg-astra\s+\(config\)/);
  });

  test("lists every id in use: flagship, Sol, Terra, Luna, jury model and fallbacks", () => {
    const models = buildConfigView({ out: () => {}, file, env: azureEnv }).azure!.deployments.map((d) => d.model);
    expect(models).toEqual(expect.arrayContaining(["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna", "gpt-6-astra", "gpt-6.1-sol", "gpt-5.6-terra"]));
    expect(new Set(models).size).toBe(models.length);
  });

  test("the section is absent when Azure is not selected, even with config mappings", () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, azure: { deployments: { "gpt-6.2-astra": "x" } } }));
    const view = buildConfigView({ out: () => {}, file, env: { OPENAI_API_KEY: "sk-x" } });
    expect(view.azure).toBeUndefined();
    expect(renderConfigScreen(view)).not.toContain("AZURE DEPLOYMENTS");
  });

  test("the provider lock selects Azure for the section", () => {
    const view = buildConfigView({ out: () => {}, file, env: { ...azureEnv, TACHI_OPENAI_TRANSPORT: undefined, TACHI_PROVIDER_LOCK: "azure" } });
    expect(view.azure?.selected).toBe(true);
  });

  test("selected but unusable: usable false and the screen says so", () => {
    const view = buildConfigView({ out: () => {}, file, env: { TACHI_OPENAI_TRANSPORT: "azure" } });
    expect(view.azure).toMatchObject({ selected: true, usable: false });
    expect(renderConfigScreen(view)).toMatch(/missing or unusable/);
  });

  test("list --json carries the same data", () => {
    const { io, lines } = mk(azureEnv);
    expect(runConfigCommand(["list", "--json"], io)).toBe(0);
    const json = JSON.parse(lines.join("\n"));
    expect(json.azure.deployments.find((d: any) => d.model === "gpt-6.2-astra").source).toBe("unmapped");
  });
});
