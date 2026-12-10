import * as fs from 'node:fs';
import * as path from 'node:path';

import { outputColumnName } from '@bobsled-inc/embedder/schema';
import {
  CommandError,
  VECTOR_COLUMN_FORMAT,
  VectorColumnInstructionSchema,
  VectorColumnPlanSchema,
  vectorMoveEntry,
  type VectorColumnInstruction,
  type VectorColumnPlan,
  type VectorColumnPlanEntry,
  type VectorColumnPrepared,
  type VectorColumnReport,
  type VectorColumnRequest,
  type VectorMoveMode,
} from '@bobsled-inc/protocol';

import { spawnCommand, waitForProcess } from '../runtime/process.js';
import { resolveCliInvocation } from '../runtime/workspace.js';
import { setupPipelineSignalForwarding, throwIfPipelineAborted } from './pipeline-control.js';
import { extractErrorMessage } from './pipeline-fanout.js';

import type { RunCommandDependencies } from '../runtime/process.js';
import type { PipelineOptions } from './pipeline.js';
import { getDestinations, getEmbedConfig } from './pipeline-run-helpers.js';
import type { PipelineSummary } from './pipeline-summary.js';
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

/**
 * Refuse a run shape that labels do not support: an embed block with another provider, whose
 * vectors would go into labelled columns unchecked, several destinations, or staged mode. A run
 * without an embed block embeds nothing, so it ignores the instructions.
 */
export function assertVectorColumnsRunShape(
  options: { vectorColumns?: VectorColumnsOptions; staged?: unknown },
  embed: EmbedConfig | undefined,
  destinations: readonly unknown[] | undefined
): void {
  if (options.vectorColumns !== undefined && embed !== undefined && embed.provider !== 'host') {
    throw new CommandError(
      `Vector column instructions need an embed block with provider "host", but this ` +
        `pipeline embeds with provider "${embed.provider}". Nothing was run.`,
      2
    );
  }
  if (usesVectorColumns(options, embed) && (options.staged || destinations?.length)) {
    throw new CommandError(
      'Vector column instructions support one destination and no staged mode.',
      2
    );
  }
}

/** `assertVectorColumnsRunShape` for the options of a project pipeline run. */
export function assertVectorColumnsPipeline(
  options: { vectorColumns?: VectorColumnsOptions; staged?: unknown },
  pipelineOptions: PipelineOptions
): void {
  assertVectorColumnsRunShape(
    { vectorColumns: options.vectorColumns, staged: options.staged },
    getEmbedConfig(pipelineOptions),
    getDestinations(pipelineOptions)
  );
}

/**
 * The vector columns of a run and the host's instructions, for the loader to look up. Only
 * the columns of `streams`, the streams the run loads, are planned; the embed stage refuses
 * any other embedded stream that arrives.
 */
export function buildVectorRequest(
  embed: EmbedConfig,
  options: VectorColumnsOptions,
  streams?: ReadonlySet<string>
): VectorColumnRequest {
  return {
    formatVersion: VECTOR_COLUMN_FORMAT,
    columns: Object.entries(embed.streams).flatMap(([stream, fields]) =>
      (streams && !streams.has(stream) ? [] : fields).map((field) => ({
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
  /**
   * The streams the run loads, which `prepareVectorColumns` takes from the selected Resources.
   * Without them the plan is refused rather than made for every embedded stream.
   */
  streams: ReadonlySet<string> | undefined;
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

/** The most the label step may print: a plan is far smaller. */
const MAX_PLAN_OUTPUT = 4 * 1024 * 1024;
/** The longest log line the label step may write, and the most lines it may write. */
const MAX_LOG_LINE = 64 * 1024;
const MAX_LABEL_LOG_LINES = 1_000;

/**
 * Ask the loader for each vector column's label before the embed stage starts: the embed
 * stage never connects to the warehouse. Reads only; the loader of the run writes labels.
 */
export async function planRunVectorColumns(
  input: PlanVectorColumnsInput
): Promise<VectorColumnPlan> {
  if (!input.streams) {
    throw new CommandError(
      'Vector column instructions need the streams that the run loads. Nothing was run.',
      2
    );
  }
  const requestPath = path.join(input.folder, 'vector-request.json');
  fs.writeFileSync(
    requestPath,
    JSON.stringify(buildVectorRequest(input.embed, input.options, input.streams)),
    {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    }
  );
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
  let lineCount = 0;
  let overflow: string | undefined;
  const errors: string[] = [];
  const stop = (what: string): void => {
    overflow ??= what;
    child.kill();
  };
  const noteLine = (line: string): void => {
    lineCount += 1;
    if (lineCount > MAX_LABEL_LOG_LINES) return;
    input.onLog?.(line);
    const error = extractErrorMessage(line);
    if (error) errors.push(error);
  };
  child.stdout?.on('data', (chunk: Buffer) => {
    if (overflow) return;
    stdout += chunk.toString();
    if (stdout.length > MAX_PLAN_OUTPUT) stop('printed more than a plan');
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    if (overflow) return;
    stderr += chunk.toString();
    const lines = stderr.split('\n');
    stderr = lines.pop() ?? '';
    // A finished line and the unfinished rest are both held to the same length.
    if ([...lines, stderr].some((line) => line.length > MAX_LOG_LINE)) {
      stop('wrote a log line that is too long');
      return;
    }
    for (const line of lines) if (line) noteLine(line);
  });
  let exitCode: number;
  try {
    ({ exitCode } = await done);
  } finally {
    removeSignalHandlers();
  }
  throwIfPipelineAborted(input.signal);
  if (overflow) {
    throw new CommandError(`Reading the vector column labels ${overflow}, so it was stopped.`, 1);
  }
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

/**
 * The run's vector column report, for a run that succeeded: the embed stage's reports, checked
 * against the plan, for each column whose table the load prepared. A column whose table the
 * run didn't prepare, because its stream sent no SCHEMA, isn't reported: nothing changed for
 * it. Reports that can't be trusted give an error instead.
 *
 * A moving column is checked against the decision for the mode the load confirmed, and its
 * report gains `move`: the phase from the load's confirmation, and how the target model did
 * this run, from the report of the column that took it. A working column isn't reported on its
 * own.
 */
export function finalizeVectorColumns(summary: PipelineSummary | undefined): {
  reports?: VectorColumnReport[];
  error?: string;
} {
  const plan = summary?.vectorPlan;
  if (!summary || !plan) return {};
  const fail = (why: string) => ({ error: `The vector column report can't be trusted: ${why}.` });
  if (summary.vectorProblem) return fail(summary.vectorProblem);
  const keyOf = (item: { table: string; column: string }) => `${item.table}\u0000${item.column}`;
  const reports = new Map<string, VectorColumnReport>();
  for (const report of summary.vectorColumns ?? []) {
    if (reports.has(keyOf(report))) {
      return fail(`column "${report.column}" of table "${report.table}" is reported twice`);
    }
    reports.set(keyOf(report), report);
  }
  const prepared = new Map<string, VectorColumnPrepared>();
  for (const confirmation of summary.vectorPrepared ?? []) {
    prepared.set(keyOf(confirmation), confirmation);
  }
  const planned = new Map(plan.columns.map((entry) => [keyOf(entry), entry]));
  /** The mode the load confirmed for a column that has a move or a full-refresh alternative. */
  const modeOf = (entry: VectorColumnPlanEntry): VectorMoveMode | undefined => {
    const confirmation = prepared.get(keyOf(entry));
    if (!entry.move) {
      return entry.fullRefresh && confirmation?.fullRefresh ? 'full_refresh' : undefined;
    }
    const move = confirmation?.move;
    if (!move) return undefined;
    return move.phase === 'blocked'
      ? 'blocked'
      : move.kind === 'full_refresh'
        ? 'full_refresh'
        : 'fill';
  };
  const result: VectorColumnReport[] = [];
  const targets = new Map<string, VectorColumnReport>();
  for (const planEntry of plan.columns) {
    const where = `column "${planEntry.column}" of table "${planEntry.table}"`;
    const base =
      planEntry.role === 'next'
        ? planned.get(keyOf({ table: planEntry.table, column: planEntry.baseColumn ?? '' }))
        : undefined;
    // A working column is added only by a move that keeps one.
    const skipped = base !== undefined && (modeOf(base) ?? 'fill') !== 'fill';
    const mode = planEntry.move || planEntry.fullRefresh ? modeOf(planEntry) : undefined;
    const entry = mode ? vectorMoveEntry(planEntry, mode) : planEntry;
    const report = reports.get(keyOf(entry));
    if (!report) {
      if (skipped) continue;
      return fail(`${where} has no report`);
    }
    if (skipped) return fail(`${where} was embedded although its move keeps no working column`);
    if (
      report.stream !== entry.stream ||
      report.model !== entry.model ||
      report.dimensions !== entry.dimensions ||
      report.label !== entry.label ||
      report.rebuilt !== entry.rebuilt
    ) {
      return fail(`the report of ${where} differs from its plan`);
    }
    reports.delete(keyOf(entry));
    if (entry.role === 'next') {
      targets.set(keyOf({ table: entry.table, column: entry.baseColumn ?? '' }), report);
      continue;
    }
    const confirmation = prepared.get(keyOf(entry));
    if (!confirmation) continue;
    if (!entry.move) {
      if (confirmation.move) return fail(`the load reports a move for ${where}, which has none`);
      result.push(report);
      continue;
    }
    const outcome = confirmation.move;
    if (!outcome || (outcome.phase !== entry.move.phase && outcome.phase !== 'blocked')) {
      return fail(`the load's phase of ${where} differs from its plan`);
    }
    result.push(report);
  }
  if (reports.size > 0) return fail('a report names a column that was not planned');
  return {
    reports: result.map((report) => {
      const entry = planned.get(keyOf(report));
      const outcome = prepared.get(keyOf(report))?.move;
      if (!entry?.move || !outcome) return report;
      // The column that took the target model this run: the working column, or the column
      // itself once it holds the target.
      const holdsTarget =
        report.model === entry.move.targetModel &&
        report.dimensions === entry.move.targetDimensions;
      const target = targets.get(keyOf(report)) ?? (holdsTarget ? report : undefined);
      const targetNullReason =
        target?.nullReason === 'model_unavailable' || target?.nullReason === 'dimensions_mismatch'
          ? target.nullReason
          : null;
      return {
        ...report,
        move: {
          kind: outcome.kind,
          targetModel: entry.move.targetModel,
          targetDimensions: entry.move.targetDimensions,
          phase: outcome.phase,
          reason: outcome.reason,
          needsFullRefresh: outcome.needsFullRefresh,
          charactersUsed: target?.charactersEmbedded ?? 0,
          targetNullReason,
          targetRowsRefused: target?.rowsRefused ?? 0,
          targetRowsWithoutVector: targetNullReason ? target!.rowsWithoutVector : 0,
        },
      };
    }),
  };
}
