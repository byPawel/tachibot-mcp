/**
 * Workflow engine: parallel batches, `tools:` groups, dependsOn, checkpoints.
 *
 * BUG HISTORY (2026-12-30): `parallel: true` only logged "Next step will run in
 * parallel", `dependsOn` never reached the engine, a step with a `tools:` list
 * failed schema validation, and "Checkpoint created" was logged by an empty stub.
 * docs/WORKFLOWS.md promised all four.
 *
 * Only callTool (the network boundary) is replaced; everything else is real.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tachi-wf-"));
process.env.WORKFLOW_OUTPUT_DIR = path.relative(process.cwd(), path.join(tmpRoot, "out"));

const { CustomWorkflowEngine, workflowEngine, WorkflowSchema } = await import("../../src/workflows/custom-workflows.js");
const { planBatches, expandToolGroups } = await import("../../src/workflows/engine/StepScheduler.js");
const { WorkflowDiscovery } = await import("../../src/workflows/engine/WorkflowDiscovery.js");
const { WorkflowValidator } = await import("../../src/validators/workflow-validator.js");

type Call = { tool: string; input: any };
let engine: InstanceType<typeof CustomWorkflowEngine>;
let calls: Call[];
let active: number;
let maxActive: number;
let respond: (tool: string, input: any) => string | Promise<string>;

beforeEach(() => {
  engine = new CustomWorkflowEngine();
  calls = [];
  active = 0;
  maxActive = 0;
  respond = (tool) => `${tool}-result`;
  engine.callTool = async (tool: string, input: any) => {
    calls.push({ tool, input });
    maxActive = Math.max(maxActive, ++active);
    try {
      await new Promise((r) => setTimeout(r, 15));
      return { result: await respond(tool, input), modelUsed: "fake" };
    } finally {
      active--;
    }
  };
});
afterEach(() => engine.destroy());
afterAll(() => {
  workflowEngine.destroy();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

const step = (name: string, extra: Record<string, unknown> = {}) => ({
  name, tool: `t_${name}`, input: { prompt: "x" }, ...extra,
});
let fileNo = 0;
function run(steps: any[], extra: Record<string, unknown> = {}, options: Record<string, unknown> = {}) {
  const file = path.join(tmpRoot, `wf-${fileNo++}.json`);
  fs.writeFileSync(file, JSON.stringify({ name: "wf", steps, ...extra }));
  return engine.loadAndExecuteWorkflowFile(file, "q", { format: "json", ...options } as any) as Promise<any>;
}
const names = (steps: any[]) => planBatches(steps).map((b) => b.map((i) => steps[i].name));

describe("planBatches", () => {
  it("batches consecutive parallel steps and makes the next plain step wait", () => {
    expect(names([step("a"), step("b", { parallel: true }), step("c", { parallel: true }), step("d")]))
      .toEqual([["a"], ["b", "c"], ["d"]]);
  });
  it("keeps unmarked steps sequential", () => {
    expect(names([step("a"), step("b")])).toEqual([["a"], ["b"]]);
  });
  it("fans out steps that share a dependency", () => {
    expect(names([step("a"), step("b", { dependsOn: ["a"] }), step("c", { dependsOn: ["a"] }), step("d", { dependsOn: ["b", "c"] })]))
      .toEqual([["a"], ["b", "c"], ["d"]]);
  });
  it.each([
    ["dependsOn", { output: { variable: "v" } }, { dependsOn: ["a"] }],
    ["an output variable", { output: { variable: "v" } }, { input: { p: "${v}" } }],
    ["a step output", {}, { input: { p: "${a.output}" } }],
    ["a nested reference", {}, { input: { p: ["${a.output}"] } }],
    ["a distilled context", { output: { distill: "d" } }, { input: { p: "${d_context}" } }],
    ["a condition", { output: { variable: "v" } }, { condition: { if: "v.score < 0.6" } }],
    ["loadFiles", {}, { loadFiles: ["a"] }],
    ["previousStep", {}, { input: { previousStep: "whatever came before" } }],
    ["the same output variable", { output: { variable: "v" } }, { output: { variable: "v" } }],
  ])("splits parallel steps linked by %s", (_label, a, b) => {
    expect(names([step("a", { parallel: true, ...a }), step("b", { parallel: true, ...b })])).toEqual([["a"], ["b"]]);
  });
  it("rejects a dependency that does not run earlier", () => {
    expect(() => planBatches([step("a", { dependsOn: ["b"] }), step("b")] as any)).toThrow(/'a' depends on 'b'/);
  });
});

describe("parallel execution", () => {
  it("really runs parallel steps at the same time, then hands their outputs on", async () => {
    await run([
      step("a", { parallel: true, output: { variable: "va" } }),
      step("b", { parallel: true, output: { variable: "vb" } }),
      step("c", { input: { prompt: "${va}+${vb}" } }),
    ]);
    expect(maxActive).toBe(2);
    expect(calls[2]).toEqual({ tool: "t_c", input: { prompt: "t_a-result+t_b-result" } });
  });
  it("runs plain steps one at a time", async () => {
    await run([step("a"), step("b")]);
    expect(maxActive).toBe(1);
  });
  it("reports steps in declared order, not finishing order", async () => {
    respond = async (tool) => {
      if (tool === "t_a") await new Promise((r) => setTimeout(r, 40));
      return tool;
    };
    const result = await run([step("a", { parallel: true }), step("b", { parallel: true })]);
    expect(result.steps.map((s: any) => s.step)).toEqual(["a", "b"]);
  });
  it("lets batch-mates finish when one step fails", async () => {
    respond = (tool) => { if (tool === "t_a") throw new Error("boom"); return "ok"; };
    const result = await run([step("a", { parallel: true }), step("b", { parallel: true }), step("c")]);
    expect(result.steps.map((s: any) => s.step)).toEqual(["a", "b", "c"]);
  });
  it("numbers saved files by batch", () => {
    const numbers = engine.calculateStepNumbers({
      name: "n", version: "1", steps: [step("a"), step("b", { parallel: true }), step("c", { parallel: true }), step("d")],
    } as any);
    expect([...numbers.values()]).toEqual(["1", "2a", "2b", "3"]);
  });
});

describe("tools: groups", () => {
  const group = (extra = {}) => ({
    name: "sense", parallel: true,
    tools: [
      { name: "t_x", input: { q: "${query}" }, output: { variable: "vx" } },
      { name: "t_x", input: { q: "2" }, output: { variable: "vx2" } },
    ],
    ...extra,
  });
  it("runs the listed tools together and exposes their variables", async () => {
    await run([group(), step("end", { input: { p: "${vx} ${vx2}" } })]);
    expect(maxActive).toBe(2);
    expect(calls.map((c) => c.tool)).toEqual(["t_x", "t_x", "t_end"]);
    // Batch-mates have no guaranteed call order
    expect(calls.slice(0, 2).map((c) => c.input.q).sort()).toEqual(["2", "q"]);
  });
  it("gives repeated tools distinct step names and resolves dependsOn on the group", () => {
    const { steps } = expandToolGroups({ steps: [group(), step("end", { dependsOn: ["sense"] })] });
    expect(steps.map((s: any) => s.name)).toEqual(["sense-t_x", "sense-t_x-2", "end"]);
    expect(steps[2].dependsOn).toEqual(["sense-t_x", "sense-t_x-2"]);
  });
  it("does not merge a group with neighbouring parallel steps", () => {
    const { steps } = expandToolGroups({ steps: [group(), { ...group(), name: "two", tools: [{ name: "t_y" }] }, step("p", { parallel: true })] });
    expect(names(steps)).toEqual([["sense-t_x", "sense-t_x-2"], ["two-t_y"], ["p"]]);
  });
  it("expands groups in workflows saved through create_workflow", async () => {
    const cwd = process.cwd();
    process.chdir(tmpRoot);
    try {
      await engine.saveWorkflow({ name: "saved", version: "1", steps: [group()] } as any);
    } finally {
      process.chdir(cwd);
    }
    expect(engine.getWorkflow("saved")!.steps.map((s) => s.tool)).toEqual(["t_x", "t_x"]);
  });
  it("passes validate_workflow", async () => {
    const result = await new WorkflowValidator().validate(
      JSON.stringify({ name: "g", steps: [group(), step("end", { tool: "t_x", input: { p: "${vx} ${vx2}" }, dependsOn: ["sense"] })] }),
      true, new Set(["t_x"]),
    );
    expect(result.errors).toEqual([]);
  });
});

describe("checkpoints", () => {
  const steps = [
    step("a", { saveToFile: true, output: { variable: "va" } }),
    step("b", { parallel: true, output: { variable: "vb" } }),
    step("c", { parallel: true, condition: { failOnError: true } }),
    step("d", { input: { prompt: "${va}|${vb}|${b.output}|${extra}" } }),
  ];
  const outDir = path.join(tmpRoot, "out", "wf");
  const checkpoints = () => fs.existsSync(outDir)
    ? fs.readdirSync(outDir).filter((id) => fs.existsSync(path.join(outDir, id, "checkpoint.json"))) : [];
  beforeEach(() => fs.rmSync(outDir, { recursive: true, force: true }));

  async function failAtC(theSteps: any[] = steps) {
    respond = (tool) => { if (tool === "t_c") throw new Error("boom"); return `${tool}-result`; };
    const error: Error = await run(theSteps, {}, { variables: { extra: "e" } }).then(() => { throw new Error("should fail"); }, (e) => e);
    calls = [];
    respond = (tool) => `${tool}-again`;
    return error;
  }

  it("resumes after a failure without repeating finished steps", async () => {
    const error = await failAtC();
    const [id] = checkpoints();
    expect(error.message).toContain("boom");
    expect(error.message).toContain(id);

    const result = await run(steps, {}, { resumeFrom: id });
    expect(calls.map((c) => c.tool)).toEqual(["t_c", "t_d"]);
    expect(calls[1].input.prompt).toBe("t_a-result|t_b-result|t_b-result|e");
    expect(result.steps.map((s: any) => s.step)).toEqual(["a", "b", "c", "d"]);
  });
  it("removes the checkpoint on success", async () => {
    await run(steps, {}, { variables: { extra: "e" } });
    expect(checkpoints()).toEqual([]);
  });
  it.each([[undefined, 1], [1_000_000, 0]])("with checkpointInterval %s has %i checkpoint(s) mid-run", async (checkpointInterval, expected) => {
    let seen = -1;
    respond = (tool) => { if (tool === "t_d") seen = checkpoints().length; return tool; };
    await run(steps, { settings: { autoSynthesis: { enabled: false, checkpointInterval } } }, { variables: { extra: "e" } });
    expect(seen).toBe(expected);
  });
  it("writes nothing for a workflow that saves no files", async () => {
    await failAtC(steps.map((s) => ({ ...s, saveToFile: false })));
    expect(fs.existsSync(outDir)).toBe(false);
  });
  it("refuses to resume a workflow whose steps changed", async () => {
    await failAtC();
    await expect(run([...steps, step("e")], {}, { resumeFrom: checkpoints()[0] })).rejects.toThrow(/changed/);
    expect(calls).toEqual([]);
  });
  it.each(["../../etc", "a/b", ".."])("rejects the unsafe id %s", async (id) => {
    await expect(run(steps, {}, { resumeFrom: id })).rejects.toThrow(/Invalid workflow ID/);
  });
  it("says so when there is no checkpoint", async () => {
    await expect(run(steps, {}, { resumeFrom: "nope" })).rejects.toThrow(/No checkpoint/);
  });
});

describe("bundled workflow files", () => {
  // Read from disk: under jest the engine's package-root lookup does not find them.
  const dir = path.join(process.cwd(), "workflows");
  const files = (fs.readdirSync(dir, { recursive: true }) as string[]).filter((f) => f.endsWith(".yaml"));
  const load = (file: string) =>
    new WorkflowDiscovery({ packageRoot: dir, workflowSchema: WorkflowSchema, preprocessVariables: (d) => d })
      .loadWorkflowFile(path.join(dir, file));

  it.each(files)("%s can be scheduled", (file) => {
    expect(planBatches(load(file).steps).flat()).toHaveLength(load(file).steps.length);
  });
  it("general-judge runs its four Phase 1 models together", () => {
    expect(names(load("general-judge.yaml").steps)[1])
      .toEqual(["grok-reason", "perplexity-ask", "qwen-analyze", "kimi-thinking"]);
  });
});
