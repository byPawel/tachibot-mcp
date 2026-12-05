import { jest } from "@jest/globals";
import { getEmittedTools, setupGoldenEnv } from "../golden/emit-schema.js";
import { backgroundRefreshCatalog } from "../../src/models/catalog-cache.js";

// The user's cache dir cannot be redirected on macOS (env-paths ignores XDG there), so these
// tests assert on the mocked fetch only; none of them points at the real cache.
test("test environment disables the model-listing refresh", () => {
  expect(process.env.TACHI_MODEL_UPDATES).toBe("off");
  setupGoldenEnv();
  expect(process.env.TACHI_MODEL_UPDATES).toBe("off");
});

test("starting the server path under the harness makes no listing request", async () => {
  await getEmittedTools();
  await new Promise((r) => setTimeout(r, 100));
  const urls = (global.fetch as jest.Mock).mock.calls.map((c) => String(c[0]));
  expect(urls.filter((u) => u.includes("/api/v1/models"))).toEqual([]);
});

test("backgroundRefreshCatalog under the test env never fetches", async () => {
  const f = jest.fn();
  await backgroundRefreshCatalog({ fetchImpl: f as any });
  expect(f).not.toHaveBeenCalled();
});
