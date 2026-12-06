/**
 * A tool registered through server-main's safeAddTool runs inside one config snapshot: a config
 * file rewritten in the middle of the call is not seen until the next call. Fails if the
 * wrapToolExecute call is removed from safeAddTool.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { jest } from "@jest/globals";
import { z } from "zod";

const reads: string[][] = [];
let file = "";
const write = (judge: string) => fs.writeFileSync(file, JSON.stringify({ version: 1, roles: { judge } }));

const DOCTOR_MODULE = new URL("../../src/tools/doctor-tool.ts", import.meta.url).pathname;
jest.unstable_mockModule(DOCTOR_MODULE, () => {
  const probe = {
    name: "doctor",
    description: "probe",
    parameters: z.object({}),
    execute: async () => {
      const { currentConfig } = await import("../../src/config/user-config.js");
      const seen = [currentConfig().roles.judge];
      write("gemini-rewritten-mid-call-with-a-longer-value");
      seen.push(currentConfig().roles.judge);
      reads.push(seen);
      return "ok";
    },
  };
  return { doctorTool: probe, getDoctorTools: () => [probe] };
});

const { getEmittedTools, getCapturedTools } = await import("../golden/emit-schema.js");

test("one config for the whole call; the next call sees the rewrite", async () => {
  await getEmittedTools();
  const tool = getCapturedTools().find((t) => t.name === "doctor") as unknown as { execute: (a: unknown, c: unknown) => Promise<unknown> };
  expect(tool).toBeDefined();

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "snapshot-wrapper-"));
  const saved = process.env.TACHI_CONFIG_FILE;
  file = path.join(dir, "config.json");
  process.env.TACHI_CONFIG_FILE = file;
  try {
    write("openai");
    const ctx = { log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }, reportProgress: async () => {} };
    await tool.execute({}, ctx);
    expect(reads[0]).toEqual(["openai", "openai"]);
    write("openai-second-call");
    await tool.execute({}, ctx);
    expect(reads[1][0]).toBe("openai-second-call");
  } finally {
    if (saved === undefined) delete process.env.TACHI_CONFIG_FILE; else process.env.TACHI_CONFIG_FILE = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
