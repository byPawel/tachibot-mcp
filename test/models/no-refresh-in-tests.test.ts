import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { jest } from "@jest/globals";
import { getEmittedTools } from "../golden/emit-schema.js";
import { backgroundRefreshCatalog } from "../../src/models/catalog-cache.js";

const bigListing = { data: Array.from({ length: 60 }, (_, i) => ({ id: `x/m${i}`, created: i })) };
const okFetch = () => jest.fn(async () => ({ ok: true, status: 200, json: async () => bigListing })) as any;

// The user's cache dir cannot be redirected on macOS (env-paths ignores XDG there), so the
// server-path test asserts on the mocked global fetch only; the other tests use a temp file.
test("the jest environment turns the model-listing refresh off", () => {
  expect(process.env.TACHI_MODEL_UPDATES).toBe("off");
});

test("starting the server path under the harness makes no listing request", async () => {
  await getEmittedTools();
  await new Promise((r) => setTimeout(r, 100));
  const urls = (global.fetch as jest.Mock).mock.calls.map((c) => String(c[0]));
  expect(urls.filter((u) => u.includes("/api/v1/models"))).toEqual([]);
});

describe("backgroundRefreshCatalog with a missing cache", () => {
  let dir: string;
  const saved = process.env.TACHI_MODEL_UPDATES;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "bg-")); });
  afterEach(() => {
    if (saved === undefined) delete process.env.TACHI_MODEL_UPDATES; else process.env.TACHI_MODEL_UPDATES = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("zero fetches with the env off", async () => {
    const f = okFetch();
    await backgroundRefreshCatalog({ file: path.join(dir, "m.json"), fetchImpl: f });
    expect(f).not.toHaveBeenCalled();
  });

  test("control: one fetch once the variable is removed", async () => {
    delete process.env.TACHI_MODEL_UPDATES;
    const f = okFetch();
    await backgroundRefreshCatalog({ file: path.join(dir, "m.json"), fetchImpl: f });
    expect(f).toHaveBeenCalledTimes(1);
  });
});
