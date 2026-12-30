/**
 * Workflow Checkpoint
 * Saves a run's progress to {outputDir}/checkpoint.json so it can be resumed.
 */

import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';
import type { ExecutionRecord, FileReference, Workflow } from '../workflow-types.js';

const VERSION = 1;
const FILENAME = 'checkpoint.json';

/** Everything the engine needs to carry on from the last finished batch. */
export interface WorkflowProgress {
  input: string;
  previousOutput: string;
  completedSteps: number[];
  variables: Record<string, any>;
  stepOutputs: Record<string, FileReference>;
  outputs: ExecutionRecord['outputs'];
}

type SavedReference = Omit<FileReference, 'getContent' | '_inMemoryContent'> & { content: string };

interface SavedCheckpoint extends Omit<WorkflowProgress, 'variables' | 'stepOutputs'> {
  version: number;
  stepsHash: string;
  variables: Record<string, any>;
  /** Variable name → step whose output it points at. */
  variableRefs: Record<string, string>;
  stepOutputs: Record<string, SavedReference>;
}

const hashSteps = (workflow: Workflow) =>
  createHash('sha256').update(JSON.stringify(workflow.steps)).digest('hex');

const isReference = (value: any): value is FileReference => typeof value?.getContent === 'function';

/** Workflow IDs become a path segment, so only accept what generateWorkflowId can produce. */
export function assertWorkflowId(id: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`Invalid workflow ID: '${id}'`);
}

export async function saveCheckpoint(
  outputDir: string,
  workflow: Workflow,
  progress: WorkflowProgress,
): Promise<void> {
  const variables: Record<string, any> = {};
  const variableRefs: Record<string, string> = {};
  for (const [name, value] of Object.entries(progress.variables)) {
    if (isReference(value)) variableRefs[name] = value.stepName;
    else variables[name] = value;
  }

  const stepOutputs: Record<string, SavedReference> = {};
  for (const [name, ref] of Object.entries(progress.stepOutputs)) {
    const { getContent, _inMemoryContent, ...rest } = ref;
    stepOutputs[name] = { ...rest, content: await getContent() };
  }

  const saved: SavedCheckpoint = {
    ...progress, version: VERSION, stepsHash: hashSteps(workflow), variables, variableRefs, stepOutputs,
  };

  // Write then rename, so a crash mid-write can't leave a truncated checkpoint.
  await fs.mkdir(outputDir, { recursive: true });
  const target = path.join(outputDir, FILENAME);
  await fs.writeFile(`${target}.tmp`, JSON.stringify(saved), { mode: 0o600 });
  await fs.rename(`${target}.tmp`, target);
}

export async function loadCheckpoint(outputDir: string, workflow: Workflow): Promise<WorkflowProgress> {
  const file = path.join(outputDir, FILENAME);
  const raw = await fs.readFile(file, 'utf-8').catch((error) => {
    if (error.code === 'ENOENT') throw new Error(`No checkpoint found at ${file}`);
    throw error;
  });
  const { version, stepsHash, variableRefs, ...saved } = JSON.parse(raw) as SavedCheckpoint;

  if (version !== VERSION) {
    throw new Error(`Checkpoint ${file} was written by an incompatible version`);
  }
  if (stepsHash !== hashSteps(workflow)) {
    throw new Error(`Workflow '${workflow.name}' has changed since this checkpoint; start a new run`);
  }

  const stepOutputs: Record<string, FileReference> = {};
  for (const [name, { content, ...ref }] of Object.entries(saved.stepOutputs)) {
    stepOutputs[name] = { ...ref, _inMemoryContent: content, getContent: async () => content };
  }
  const variables = { ...saved.variables };
  for (const [name, stepName] of Object.entries(variableRefs)) variables[name] = stepOutputs[stepName];

  return { ...saved, variables, stepOutputs };
}

export async function deleteCheckpoint(outputDir: string): Promise<void> {
  await fs.rm(path.join(outputDir, FILENAME), { force: true });
}
