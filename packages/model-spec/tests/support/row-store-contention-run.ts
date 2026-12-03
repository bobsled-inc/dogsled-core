/**
 * One benchmark run on a shared store. Every statement is timed at the runner boundary, every
 * model call is timed at the executor, and every start command is timed from when the coordinator
 * sent it, so a run reports how long each call waited for its start to be durable.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import {
  CustomRunnerRegistry,
  type IntegrationFile,
  type RunnerFactoryContext,
  type SqlQueryRunner,
  type SqlRunnerModule,
} from '@bobsled-inc/connections';
import { executeAgenticRun } from '../../src/agentic/run.js';
import { createBigQueryCheckpointStore } from '../../src/agentic/bigquery-checkpoint-store.js';
import { isBigQueryCheckpointContention } from '../../src/agentic/bigquery-checkpoint-backend.js';
import type {
  AgenticCheckpointCommand,
  AgenticStateSession,
  AgenticStateStore,
} from '../../src/agentic/state.js';
import { createWarehouseRowStore } from '../../src/agentic/warehouse-row-state.js';
import { createWarehouseCheckpointStore } from '../../src/agentic/warehouse-state.js';
import { benchmarkWorkload } from './agentic-benchmark.js';

export interface ContentionRunOptions {
  /** The row store, or the store it replaces, for a before and after on one account. */
  store: 'rows' | 'warehouse' | 'append';
  schema: string;
  run: string;
  assignments: number;
  modelMs: number;
  /** Model calls in flight. Default 1. */
  concurrency?: number;
  /** Commit the waiting starts and finishes together. */
  groupCommit?: boolean;
}
export interface ContentionCall {
  /** Milliseconds on this process's monotonic clock, comparable only within one run. */
  issuedAt: number | null;
  calledAt: number;
  returnedAt: number;
}
export interface ContentionRunResult {
  /** Milliseconds per statement, by kind. */
  samples: Record<string, number[]>;
  /** Successful streamed commits or header updates that set a revision. */
  commits: number;
  errors: Record<string, number>;
  retries: Record<string, number>;
  streamedRows: number;
  calls: ContentionCall[];
  /** Epoch milliseconds, comparable across processes. */
  startedAt: number;
  finishedAt: number;
  failure?: string;
}

const kindOf = (sql: string): string => {
  if (/^\s*UPDATE\b[^;]*__dogsled_(?:agentic_runs|bq_checkpoint_header_)/i.test(sql)) {
    return 'header_update';
  }
  if (/^\s*INSERT\b[^;]*__dogsled_agentic_rows/i.test(sql)) return 'row_insert';
  if (/^SELECT 1 AS held\b/i.test(sql)) return 'confirm_read';
  if (/^\s*BEGIN TRANSACTION;\s*UPDATE [^;]*__dogsled_bq_checkpoint_guard_/i.test(sql)) {
    return 'header_place';
  }
  if (/^\s*BEGIN TRANSACTION;\s*DELETE FROM [^;]*__dogsled_bq_checkpoint_header_/i.test(sql)) {
    return 'retention_delete';
  }
  return /^\s*(\w+)/.exec(sql)?.[1]?.toLowerCase() ?? 'other';
};
const isCommit = (sql: string): boolean =>
  /^\s*UPDATE\b[^;]*__dogsled_agentic_runs[^;]*\bSET\s+"?revision"?\s*=/i.test(sql);

/** A registry that times every statement of runners made by `base`. */
export function timedRunners(
  sourceType: IntegrationFile['source_type'],
  authType: string,
  base: (integration: IntegrationFile, context: RunnerFactoryContext) => Promise<SqlRunnerModule>,
  result: Pick<ContentionRunResult, 'samples' | 'commits' | 'errors' | 'retries' | 'streamedRows'>
): CustomRunnerRegistry {
  const failed = new Set<string>();
  const measure = async <T>(
    key: string,
    kind: string,
    statement: () => Promise<T>,
    commit: boolean
  ): Promise<T> => {
    if (failed.delete(key)) result.retries[kind] = (result.retries[kind] ?? 0) + 1;
    const started = performance.now();
    try {
      const value = await statement();
      if (commit) result.commits++;
      return value;
    } catch (error) {
      result.errors[kind] = (result.errors[kind] ?? 0) + 1;
      if (isBigQueryCheckpointContention(error)) failed.add(key);
      throw error;
    } finally {
      (result.samples[kind] ??= []).push(performance.now() - started);
    }
  };
  const registry = new CustomRunnerRegistry();
  registry.register(sourceType, authType, async (integration, context) => {
    const runner = await base(integration, context);
    return {
      ...runner,
      run: (...args: Parameters<SqlRunnerModule['run']>) =>
        measure(args[0], kindOf(args[0]), () => runner.run(...args), isCommit(args[0])),
      query: (...args: Parameters<SqlQueryRunner>) =>
        measure(args[0], kindOf(args[0]), () => runner.query!(...args), isCommit(args[0])),
      ...(runner.appendRows && {
        appendRows: async (...args: Parameters<NonNullable<SqlRunnerModule['appendRows']>>) => {
          const commit = args[1][0]?.data.kind === 'commit';
          const kind = commit ? 'stream_commit' : 'stream_rows';
          await measure(kind, kind, () => runner.appendRows!(...args), commit);
          result.streamedRows += args[1].length;
        },
      }),
    };
  });
  return registry;
}

/** Notes when each start command leaves the coordinator, singly or in a group. */
function recordingStore(store: AgenticStateStore, issued: Map<string, number>): AgenticStateStore {
  const note = (command: AgenticCheckpointCommand) => {
    if (command.type === 'start_attempt') issued.set(command.attempt_id, performance.now());
  };
  return {
    ...store,
    async acquire(key) {
      const session = await store.acquire(key);
      const recorded: AgenticStateSession = {
        ...(session.ownershipLost ? { ownershipLost: session.ownershipLost } : {}),
        read: () => session.read(),
        create: (snapshot) => session.create(snapshot),
        checkpoint: (command) => {
          note(command);
          return session.checkpoint(command);
        },
        release: () => session.release(),
      };
      const many = session.checkpointMany;
      if (many) {
        recorded.checkpointMany = (commands) => {
          commands.forEach(note);
          return many(commands);
        };
      }
      return recorded;
    },
  };
}

export async function runContention(
  options: ContentionRunOptions,
  integration: IntegrationFile,
  base: (integration: IntegrationFile, context: RunnerFactoryContext) => Promise<SqlRunnerModule>
): Promise<ContentionRunResult> {
  if (options.store === 'append' && integration.source_type !== 'bigquery') {
    throw new Error('The append checkpoint benchmark requires BigQuery');
  }
  const result: ContentionRunResult = {
    samples: {},
    commits: 0,
    errors: {},
    retries: {},
    streamedRows: 0,
    calls: [],
    startedAt: 0,
    finishedAt: 0,
  };
  const customRunners = timedRunners(integration.source_type, integration.auth.type, base, result);
  const workload = benchmarkWorkload(options.assignments, 'map');
  workload.host.concurrency = options.concurrency ?? 1;
  const execute = workload.host.executeAgent!;
  const issued = new Map<string, number>();
  workload.host.executeAgent = async (request) => {
    const calledAt = performance.now();
    try {
      if (options.modelMs) await delay(options.modelMs, undefined, { signal: request.signal });
      return await execute(request);
    } finally {
      result.calls.push({
        issuedAt: issued.get(request.assignment.attempt_id) ?? null,
        calledAt,
        returnedAt: performance.now(),
      });
    }
  };
  const store =
    options.store === 'rows'
      ? createWarehouseRowStore(integration, {
          schema: options.schema,
          customRunners,
          ...(options.groupCommit ? { groupCommit: true } : {}),
        })
      : options.store === 'append' && integration.source_type === 'bigquery'
        ? createBigQueryCheckpointStore(integration, {
            schema: options.schema,
            customRunners,
            groupCommit: options.groupCommit === true,
          })
        : createWarehouseCheckpointStore(integration, { schema: options.schema, customRunners });
  const directory = mkdtempSync(join(tmpdir(), 'row-contention-'));
  result.startedAt = Date.now();
  try {
    await executeAgenticRun(workload.host, workload.context(), {
      projectDirectory: directory,
      stateStore: recordingStore(store, issued),
      run: { id: options.run, mode: 'start' },
    });
  } catch (error) {
    const { code, reason } = error as { code?: string; reason?: string };
    result.failure = [code ?? 'failed', reason].filter(Boolean).join(' ');
  } finally {
    result.finishedAt = Date.now();
    rmSync(directory, { recursive: true, force: true });
  }
  return result;
}
