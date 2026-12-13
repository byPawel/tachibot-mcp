/** Opt-in auto: resolveRole with a listing cache and probe/hold state in a temp dir. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveRole } from "../../src/config/roles.js";
import type { UserConfig } from "../../src/config/user-config.js";
import { normalizeListing } from "../../src/models/catalog.js";
import { AUTO_LIMITS } from "../../src/models/auto-eligibility.js";
import { decideAuto, readAutoState, recordAutoFailure, recordAutoSuccess, recordProbe } from "../../src/models/auto-state.js";
import { ROLES } from "../../src/config/roles.js";

const NOW = new Date("2026-12-13T12:00:00Z");
const hours = (h: number) => new Date(NOW.getTime() + h * 3_600_000);
const row = (id: string, extra: Record<string, unknown> = {}) => ({
  id, context_length: 1_000_000, top_provider: { max_completion_tokens: 100_000 },
  pricing: { prompt: "0.0000014", completion: "0.0000044" }, supported_parameters: ["reasoning"], ...extra,
});
const listing = { data: [
  row("z-ai/glm-5.3", { canonical_slug: "z-ai/glm-5.3-20260818", created: 80 }),
  row("z-ai/glm-5.4", { canonical_slug: "z-ai/glm-5.4-20261202", created: 200 }),
  row("~z-ai/glm-latest", { alias_target: { slug: "z-ai/glm-5.4" } }),
  row("minimax/minimax-m3", { created: 50, pricing: { prompt: "0.0000003", completion: "0.0000012" } }),
  row("minimax/minimax-m4", { created: 210, pricing: { prompt: "0.0000008", completion: "0.0000031" } }),
  row("moonshotai/kimi-k3", { canonical_slug: "k3", created: 100 }),
  row("~moonshotai/kimi-latest", { alias_target: { slug: "moonshotai/kimi-k3" } }),
] };

let dir: string, cacheFile: string, stateFile: string;
const files = (now: Date = NOW) => ({ cacheFile, stateFile, now });
const cfg = (auto: Record<string, boolean>, roles: Record<string, string> = {}): UserConfig => ({ version: 1, roles, prompts: {}, auto });
const resolve = (config: UserConfig, env: NodeJS.ProcessEnv = {}, now: Date = NOW) => resolveRole("model.glm", env, config, files(now));
const GLM_ON = cfg({ "model.glm": true });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "roles-auto-"));
  cacheFile = path.join(dir, "models.json");
  stateFile = path.join(dir, "model-auto.json");
  fs.writeFileSync(cacheFile, JSON.stringify({ fetchedAt: NOW.toISOString(), models: normalizeListing(listing) }));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

test("auto off → pin even when a candidate exists", () => {
  expect(resolve(cfg({}))).toMatchObject({ value: "z-ai/glm-5.3", source: "default" });
});

test("a fresh catalog row without a probe → pin, and the decision says a probe is missing", () => {
  expect(resolve(GLM_ON).source).toBe("default");
  expect(decideAuto(ROLES.find((r) => r.id === "model.glm")!, {}, GLM_ON, files())).toMatchObject({ state: "pin", candidate: "z-ai/glm-5.4", needsProbe: true });
});

test("auto on with a successful probe → candidate with source auto", () => {
  recordProbe("z-ai/glm-5.4", true, "HTTP 200", files());
  expect(resolve(GLM_ON)).toMatchObject({ value: "z-ai/glm-5.4", source: "auto" });
});

test("a failed probe, or one older than the limit, does not qualify", () => {
  recordProbe("z-ai/glm-5.4", false, "HTTP 404", files());
  expect(resolve(GLM_ON).source).toBe("default");
  recordProbe("z-ai/glm-5.4", true, "HTTP 200", files());
  expect(resolve(GLM_ON, {}, hours(AUTO_LIMITS.probeMaxAgeHours + 1)).source).toBe("default");
});

test("an explicit config or env value beats auto", () => {
  recordProbe("z-ai/glm-5.4", true, "HTTP 200", files());
  expect(resolve(cfg({ "model.glm": true }, { "model.glm": "z-ai/glm-5.2" }))).toMatchObject({ value: "z-ai/glm-5.2", source: "config" });
  expect(resolve(GLM_ON, { TACHI_MODEL_GLM: "z-ai/glm-5.1" })).toMatchObject({ value: "z-ai/glm-5.1", source: "env" });
});

test("TACHI_MODEL_UPDATES=off and the provider lock both disable auto, even with a probed cache", () => {
  recordProbe("z-ai/glm-5.4", true, "HTTP 200", files());
  expect(resolve(GLM_ON, { TACHI_MODEL_UPDATES: "off" }).source).toBe("default");
  expect(resolve(GLM_ON, { TACHI_PROVIDER_LOCK: "azure" }).source).toBe("default");
});

test("a stale listing → pin", () => {
  recordProbe("z-ai/glm-5.4", true, "HTTP 200", files());
  expect(resolve(GLM_ON, {}, hours(AUTO_LIMITS.maxCacheAgeHours + 1)).source).toBe("default");
});

test("a dearer successor is followed unless the user set a price limit it exceeds", () => {
  recordProbe("minimax/minimax-m4", true, "HTTP 200", files());
  const on = cfg({ "model.minimax": true });
  expect(resolveRole("model.minimax", {}, on, files())).toMatchObject({ value: "minimax/minimax-m4", source: "auto" });
  expect(resolveRole("model.minimax", {}, { ...on, autoPriceCap: 1.5 }, files())).toMatchObject({ value: "minimax/minimax-m3", source: "default" });
  expect(resolveRole("model.minimax", { TACHI_AUTO_PRICE_CAP: "1.5" }, on, files())).toMatchObject({ value: "minimax/minimax-m3", source: "default" });
  expect(resolveRole("model.minimax", { TACHI_AUTO_PRICE_CAP: "3" }, { ...on, autoPriceCap: 1.5 }, files())).toMatchObject({ value: "minimax/minimax-m4", source: "auto" });
});

test("no candidate → pin", () => {
  expect(resolveRole("model.kimi", {}, cfg({ "model.kimi": true }), files())).toMatchObject({ value: "moonshotai/kimi-k3", source: "default" });
});

test("auto on a role it cannot follow is ignored", () => {
  expect(resolveRole("model.gemini_pro", {}, cfg({ "model.gemini_pro": true }), files()).source).toBe("default");
});

describe("failure hold", () => {
  beforeEach(() => recordProbe("z-ai/glm-5.4", true, "HTTP 200", files()));

  test("one failure keeps the candidate; a success in between starts the count over", () => {
    expect(recordAutoFailure("z-ai/glm-5.4", "503", files())).toBe(false);
    expect(resolve(GLM_ON).source).toBe("auto");
    recordAutoSuccess("z-ai/glm-5.4", files());
    expect(readAutoState(stateFile).failures["z-ai/glm-5.4"]).toBeUndefined();
    expect(recordAutoFailure("z-ai/glm-5.4", "503", files())).toBe(false);
  });

  test("two failures in a row hold the candidate, also after re-reading state from disk", () => {
    recordAutoFailure("z-ai/glm-5.4", "503", files());
    expect(recordAutoFailure("z-ai/glm-5.4", "404: model not available", files())).toBe(true);
    expect(resolve(GLM_ON).source).toBe("default");
    // a "restart": a second state file path has no memo, so this reads the bytes on disk
    const copy = path.join(dir, "restart.json");
    fs.copyFileSync(stateFile, copy);
    expect(resolveRole("model.glm", {}, GLM_ON, { cacheFile, stateFile: copy, now: hours(1) }).source).toBe("default");
    const d = decideAuto(ROLES.find((r) => r.id === "model.glm")!, {}, GLM_ON, files(hours(1)));
    expect(d).toMatchObject({ state: "pin", needsProbe: false });
    expect((d as { reason: string }).reason).toContain("404: model not available");
  });

  test("after the hold the old probe no longer counts; a fresh successful probe re-qualifies", () => {
    recordAutoFailure("z-ai/glm-5.4", "503", files());
    recordAutoFailure("z-ai/glm-5.4", "503", files());
    const later = hours(AUTO_LIMITS.holdHours + 1);
    expect(resolve(GLM_ON, {}, later).source).toBe("default");
    expect(decideAuto(ROLES.find((r) => r.id === "model.glm")!, {}, GLM_ON, files(later))).toMatchObject({ state: "pin", needsProbe: true });
    recordProbe("z-ai/glm-5.4", true, "HTTP 200", files(later));
    expect(resolve(GLM_ON, {}, later)).toMatchObject({ value: "z-ai/glm-5.4", source: "auto" });
    expect(readAutoState(stateFile).failures["z-ai/glm-5.4"]).toBeUndefined();
  });

  test("a probe made while the hold is running does not end it", () => {
    recordAutoFailure("z-ai/glm-5.4", "503", files());
    recordAutoFailure("z-ai/glm-5.4", "503", files());
    recordProbe("z-ai/glm-5.4", true, "HTTP 200", files(hours(1)));
    expect(resolve(GLM_ON, {}, hours(2)).source).toBe("default");
    expect(resolve(GLM_ON, {}, hours(AUTO_LIMITS.holdHours + 1)).source).toBe("default");
  });
});
