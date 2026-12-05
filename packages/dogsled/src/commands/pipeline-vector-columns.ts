import * as fs from 'node:fs';
import * as path from 'node:path';

import { outputColumnName } from '@bobsled-inc/embedder/schema';
import {
  CommandError,
  VECTOR_COLUMN_FORMAT,
  VectorColumnInstructionSchema,
  VectorColumnPlanSchema,
  type VectorColumnInstruction,
  type VectorColumnPlan,
  type VectorColumnRequest,
} from '@bobsled-inc/protocol';

import { spawnCommand, waitForProcess } from '../runtime/process.js';
import { resolveCliInvocation } from '../runtime/workspace.js';
import { setupPipelineSignalForwarding, throwIfPipelineAborted } from './pipeline-control.js';
import { extractErrorMessage } from './pipeline-fanout.js';

import type { RunCommandDependencies } from '../runtime/process.js';
import type { EmbedConfig } from '../runner/config/schema.js';

/**
 * The host's instructions for a run's vector columns: a trusted option, never read from
 * project files. Without it, a run reads and writes no label, asks the host for no model,
 * and writes the same output as before.
 */
export interface VectorColumnsOptions {
  /** One instruction per vector column the run embeds. */
  columns: VectorColumnInstruction[];
}

/** Refuse an option a caller built by hand that the run could not honour. */
export function validateVectorColumnsOptions(value: VectorColumnsOptions | undefined): void {
  if (value === undefined) return;
  if (typeof value !== 'object' || value === null || !Array.isArray(value.columns)) {
    throw new CommandError('vectorColumns.columns must be a list of instructions.', 2);
  }
  for (const key of Object.keys(value)) {
    if (key !== 'columns') throw new CommandError(`vectorColumns has no option "${key}".`, 2);
  }
  const seen = new Set<string>();
  for (const [index, instruction] of value.columns.entries()) {
    const parsed = VectorColumnInstructionSchema.safeParse(instruction);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue?.path.length ? `.${issue.path.join('.')}` : '';
      throw new CommandError(
        `vectorColumns.columns[${index}]${where} is not valid: ${issue?.message ?? 'invalid'}.`,
        2
      );
    }
    const key = `${parsed.data.table}\u0000${parsed.data.column}`;
    if (seen.has(key)) {
      throw new CommandError(
        `vectorColumns.columns names column "${parsed.data.column}" of table "${parsed.data.table}" twice.`,
        2
      );
    }
    seen.add(key);
  }
}

/** Whether a run with this embed block uses the instructions: only a host-supplied model does. */
export function usesVectorColumns(
  options: { vectorColumns?: VectorColumnsOptions },
  embed: EmbedConfig | undefined
): boolean {
  return options.vectorColumns !== undefined && embed?.provider === 'host';
}

/** Refuse a run shape that labels do not support: several destinations or staged mode. */
export function assertVectorColumnsRunShape(
  options: { vectorColumns?: VectorColumnsOptions; staged?: unknown },
  embed: EmbedConfig | undefined,
  destinations: readonly unknown[] | undefined
): void {
  if (usesVectorColumns(options, embed) && (options.staged || destinations?.length)) {
    throw new CommandError(
      'Vector column instructions support one destination and no staged mode.',
      2
    );
  }
}

/** The vector columns of a run and the host's instructions, for the loader to look up. */
export function buildVectorRequest(
  embed: EmbedConfig,
  options: VectorColumnsOptions
): VectorColumnRequest {
  return {
    formatVersion: VECTOR_COLUMN_FORMAT,
    columns: Object.entries(embed.streams).flatMap(([stream, fields]) =>
      fields.map((field) => ({
        stream,
        column: outputColumnName(field.field, field.as),
        sourceColumn: field.field,
      }))
    ),
    instructions: options.columns.map((instruction) => ({ ...instruction })),
    requestedModel: embed.model ?? null,
  };
}

export interface PlanVectorColumnsInput {
  embed: EmbedConfig;
  options: VectorColumnsOptions;
  /** The run's `load run` arguments; the lookup takes the same destination options. */
  loadArgs: readonly string[];
  loadEnv: NodeJS.ProcessEnv;
  /** A private folder of the run, for the request. */
  folder: string;
  metaUrl: string;
  cwd: string;
  dependencies: RunCommandDependencies;
  /** Cancels the run; the lookup's child is stopped as the run's other children are. */
  signal?: AbortSignal;
  /** Receives each line the loader writes to stderr. */
  onLog?: (line: string) => void;
}

/**
 * Ask the loader for each vector column's label before the embed stage starts: the embed
 * stage never connects to the warehouse. Reads only; the loader of the run writes labels.
 */
export async function planRunVectorColumns(
  input: PlanVectorColumnsInput
): Promise<VectorColumnPlan> {
  const requestPath = path.join(input.folder, 'vector-request.json');
  fs.writeFileSync(requestPath, JSON.stringify(buildVectorRequest(input.embed, input.options)), {
    encoding: 'utf8',
    flag: 'wx',
    mode: 0o600,
  });
  const child = spawnCommand(
    resolveCliInvocation('load', input.metaUrl, [
      'vector-labels',
      ...input.loadArgs.slice(1),
      '--vector-request',
      requestPath,
    ]),
    { cwd: input.cwd, stdio: ['ignore', 'pipe', 'pipe'], env: input.loadEnv },
    input.dependencies
  );
  const done = waitForProcess(child, 'load vector-labels');
  const removeSignalHandlers = setupPipelineSignalForwarding([child], input.signal);
  let stdout = '';
  let stderr = '';
  const errors: string[] = [];
  const noteLine = (line: string): void => {
    input.onLog?.(line);
    const error = extractErrorMessage(line);
    if (error) errors.push(error);
  };
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
    const lines = stderr.split('\n');
    stderr = lines.pop() ?? '';
    for (const line of lines) if (line) noteLine(line);
  });
  let exitCode: number;
  try {
    ({ exitCode } = await done);
  } finally {
    removeSignalHandlers();
  }
  throwIfPipelineAborted(input.signal);
  if (stderr) noteLine(stderr);
  if (exitCode !== 0) {
    throw new CommandError(
      `Reading the vector column labels failed${errors.length ? `: ${errors.join(' | ')}` : ` with exit code ${exitCode}`}.`,
      exitCode === 2 ? 2 : 1
    );
  }
  const line = stdout.trim().split('\n').pop() ?? '';
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new CommandError('Reading the vector column labels printed no plan.', 1);
  }
  const plan = VectorColumnPlanSchema.safeParse(parsed);
  if (!plan.success) throw new CommandError('The vector column plan is not valid.', 1);
  return plan.data;
}

/** Write the plan that the embed and load stages read, and return its path. */
export function writeVectorPlan(folder: string, plan: VectorColumnPlan): string {
  const planPath = path.join(folder, 'vector-plan.json');
  fs.writeFileSync(planPath, JSON.stringify(plan), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  return planPath;
}
