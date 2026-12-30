/**
 * Step Scheduler
 * Decides which workflow steps run at the same time.
 *
 * Steps never move: a batch is always a run of consecutive steps, so a workflow
 * without `parallel` / `dependsOn` behaves exactly as it reads.
 */

import type { WorkflowStep } from '../workflow-types.js';

/** Set by expandToolGroups: steps only share a batch with their own group. */
type SchedulableStep = WorkflowStep & { parallelGroup?: string };

/** Every name a later step can use to read this step's output. */
function producedNames(step: SchedulableStep): string[] {
  const { variable, summary, distill } = step.output ?? {};
  return [
    step.name,
    `${step.name}_context`,
    ...(variable ? [variable, `${variable}_context`] : []),
    ...(summary ? [summary] : []),
    ...(distill ? [distill, `${distill}_context`] : []),
  ];
}

/** Does `reader` use anything `producer` creates? */
function reads(reader: SchedulableStep, producer: SchedulableStep): boolean {
  if (reader.dependsOn?.includes(producer.name) || reader.loadFiles?.includes(producer.name)) {
    return true;
  }
  const refs = [...JSON.stringify(reader).matchAll(/\$\{([^}]+)\}/g)].map((m) => m[1].trim());
  const condition = reader.condition?.if ?? '';
  // Conditions name variables without ${}; a loose match only costs parallelism.
  return producedNames(producer).some(
    (name) => condition.includes(name) || refs.some((ref) => ref === name || ref.startsWith(`${name}.`)),
  );
}

function conflicts(a: SchedulableStep, b: SchedulableStep): boolean {
  const written = new Set(producedNames(a));
  return reads(a, b) || reads(b, a) || producedNames(b).some((name) => written.has(name));
}

/** `previousStep` reads whatever ran last, so that step has to have finished. */
function readsPreviousOutput(step: SchedulableStep): boolean {
  return typeof step.input === 'object' && Boolean(step.input.previousStep);
}

/**
 * Group step indices into batches. Batches run in order; steps inside one run together.
 *
 * `parallel: true` or `dependsOn` lets a step share a batch with its neighbours. It
 * starts a new batch instead if it is linked to a step already in the current one.
 */
export function planBatches(steps: WorkflowStep[]): number[][] {
  const batches: number[][] = [];
  const earlier = new Set<string>();
  let openGroup: string | undefined;
  let open = false;

  (steps as SchedulableStep[]).forEach((step, index) => {
    for (const dependency of step.dependsOn ?? []) {
      if (!earlier.has(dependency)) {
        throw new Error(
          `Step '${step.name}' depends on '${dependency}', which is not an earlier step in this workflow`,
        );
      }
    }
    earlier.add(step.name);

    const concurrent = step.parallel ?? step.dependsOn !== undefined;
    const current = batches[batches.length - 1];
    const joins =
      open &&
      concurrent &&
      step.parallelGroup === openGroup &&
      !readsPreviousOutput(step) &&
      !current.some((i) => conflicts(steps[i], step));

    if (joins) current.push(index);
    else batches.push([index]);

    open = concurrent;
    openGroup = step.parallelGroup;
  });

  return batches;
}

/**
 * Rewrite each `tools: [...]` step into one step per listed tool, tagged to run together.
 * Works on the raw parsed YAML/JSON (before schema validation) and does not mutate it.
 */
export function expandToolGroups<T extends { steps?: any }>(workflow: T): T {
  if (!Array.isArray(workflow?.steps) || !workflow.steps.some((s: any) => Array.isArray(s?.tools))) {
    return workflow;
  }

  const members = new Map<string, string[]>();
  const steps = workflow.steps.flatMap((step: any, index: number) => {
    if (!Array.isArray(step?.tools)) return [step];

    const { tools, name: groupName = `parallel-${index + 1}`, output: _output, ...shared } = step;
    const taken = new Set<string>();
    const expanded = tools.map((entry: any) => {
      const base = `${groupName}-${entry.name}`;
      let name = base;
      for (let n = 2; taken.has(name); n++) name = `${base}-${n}`;
      taken.add(name);
      return {
        ...shared,
        ...entry,
        name,
        tool: entry.tool ?? entry.name,
        parallel: step.parallel ?? true,
        parallelGroup: groupName,
      };
    });
    members.set(groupName, [...taken]);
    return expanded;
  });

  // Later steps may refer to the group by its own name.
  const resolve = (names: unknown) =>
    Array.isArray(names) ? names.flatMap((name) => members.get(name) ?? [name]) : names;

  return {
    ...workflow,
    steps: steps.map((step: any) => ({
      ...step,
      ...(step?.dependsOn && { dependsOn: resolve(step.dependsOn) }),
      ...(step?.loadFiles && { loadFiles: resolve(step.loadFiles) }),
    })),
  };
}
