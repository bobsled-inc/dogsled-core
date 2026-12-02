import * as fs from 'node:fs';
import * as path from 'node:path';

import { CommandError } from '@bobsled-inc/protocol';

import { PipelineExecutionStateSchema, type PipelineExecutionState } from './contracts.js';

/** Write a run's given state into a private folder the extractor uses as its state backend. */
export function prepareInvocationState(
  projectRoot: string,
  state: PipelineExecutionState | undefined
): { directory?: string; state?: PipelineExecutionState } {
  if (state === undefined) {
    return {};
  }
  const parsed = PipelineExecutionStateSchema.safeParse(state);
  if (!parsed.success) {
    throw new CommandError(
      `Invalid pipeline state: ${parsed.error.issues.map((issue) => issue.message).join(', ')}`,
      2
    );
  }
  const directory = fs.mkdtempSync(path.join(projectRoot, '.dogsled-runtime-state-'));
  try {
    fs.chmodSync(directory, 0o700);
    fs.writeFileSync(
      path.join(directory, 'state.json'),
      `${JSON.stringify(parsed.data, null, 2)}\n`,
      { encoding: 'utf8', mode: 0o600 }
    );
  } catch (error) {
    fs.rmSync(directory, { force: true, recursive: true });
    throw error;
  }
  return { directory, state: parsed.data };
}

export function readInvocationState(
  directory: string,
  fallback: PipelineExecutionState
): PipelineExecutionState {
  const statePath = path.join(directory, 'state.json');
  if (!fs.existsSync(statePath)) {
    return fallback;
  }
  const parsed = PipelineExecutionStateSchema.safeParse(
    JSON.parse(fs.readFileSync(statePath, 'utf8')) as unknown
  );
  if (!parsed.success) {
    throw new Error(
      `Extractor returned invalid state: ${parsed.error.issues.map((issue) => issue.message).join(', ')}`
    );
  }
  return parsed.data;
}
