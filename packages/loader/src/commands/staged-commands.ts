import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import type { Readable, Writable } from 'node:stream';
import type { Command } from 'commander';

import { CommandError } from '@bobsled-inc/protocol';

import { createDestination } from '../runtime/destinations/index.js';
import { isStagingDestination } from '../runtime/destinations/database.js';
import { createLogger, type LoaderLogger } from '../runtime/logger.js';
import { formatBytes, publishRequestTimeoutMs } from '../runtime/staged/limits.js';
import { readStagedManifest, type StagedManifest } from '../runtime/staged/manifest.js';
import {
  discardStaged,
  publishStagedFiles,
  publishStagedTables,
  StagedPublishOutcomeUnknownError,
  type PublishGate,
  type PublishOutcome,
  type PublishedUnit,
  type PublishUnitRef,
} from '../runtime/staged/publish.js';
import { type LoaderConfig } from '../schemas/config.js';
import {
  createDefaultDatabaseDestination,
  isDatabaseDestConfig,
  type DatabaseDestConfig,
} from './run-database-destination.js';
import { handleRunError } from './run-errors.js';
import { addLoadOptions, addStagedRunOptions, parseStagedDeadline } from './run-options.js';
import { resolveRunConfig, resolveRunOptions } from './run-reconciliation.js';
import { createStdinFence } from './staged-gate.js';

import type { DatabaseDestination, StagingDestination } from '../runtime/destinations/database.js';
import type { FileDestination } from '../runtime/destinations/types.js';
import type { FileDestConfig } from '../schemas/config.js';

export interface StagedCommandDependencies {
  createDestination?: (config: FileDestConfig) => FileDestination;
  createDatabaseDestination?: (
    config: DatabaseDestConfig,
    options?: { requestTimeoutMs?: number; publishDeadlineAt?: Date }
  ) => DatabaseDestination;
  stdin?: Readable;
  stdout?: Writable;
  stderr?: Writable;
  queryTag?: string;
}

export interface PublishStagedLoadOptions {
  dir: string;
  /** Asked before each file or table starts; omitted, everything publishes. */
  gate?: PublishGate;
  /** Why the gate closed, for the END line. */
  stopReason?: () => string | undefined;
  /** The publish deadline, used to bound request and job waits. */
  deadlineAt?: Date;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function openManifest(dir: string, dest: string): Promise<StagedManifest | undefined> {
  const manifest = await readStagedManifest(dir);
  if (manifest && manifest.dest !== dest) {
    throw new CommandError(
      `The staged load was for ${manifest.dest}, not ${dest}. Publish it with its own arguments.`,
      2
    );
  }
  return manifest;
}

/** Log one line per stream, with its file or row count, rather than one line per file. */
function logPublishedStreams(logger: LoaderLogger, published: readonly PublishedUnit[]): void {
  const streams = new Map<string, { units: number; bytes: number; rows: number; ms: number }>();
  for (const unit of published) {
    const entry = streams.get(unit.stream) ?? { units: 0, bytes: 0, rows: 0, ms: 0 };
    entry.units += 1;
    entry.bytes += unit.bytes;
    entry.rows += unit.rows ?? 0;
    entry.ms = Math.max(entry.ms, unit.ms);
    streams.set(unit.stream, entry);
  }
  for (const [stream, entry] of streams) {
    const what =
      entry.rows > 0
        ? `${entry.units} table(s), ${entry.rows} rows`
        : `${entry.units} file(s), ${formatBytes(entry.bytes)}`;
    logger.info(`${stream}: published ${what}`, {
      stream,
      publishedUnits: entry.units,
      publishedBytes: entry.bytes,
      publishedRows: entry.rows,
    });
    logger.metric('publish_ms', entry.ms, { stream });
  }
}

/**
 * Publish a staged load: upload its files to their final keys, or move each staging table's rows
 * into its target in one transaction. Returns 0 when everything was published. Units already
 * published by an earlier try are skipped, so a publish can run again after it stopped.
 *
 * Stdout carries one JSON line per event, for the host: `START` and then `DONE` or `FAIL` for
 * each unit, and `END` last, with `status` complete, stopped or failed.
 */
export async function publishStagedLoad(
  config: LoaderConfig,
  options: PublishStagedLoadOptions,
  dependencies: StagedCommandDependencies = {}
): Promise<number> {
  const stdout = dependencies.stdout ?? process.stdout;
  const logger = createLogger(dependencies.stderr ?? process.stderr, config.logFormat);
  const manifest = await openManifest(options.dir, config.dest);
  if (!manifest) {
    throw new CommandError('The staged folder holds no manifest: its load did not finish.', 2);
  }
  if (!manifest.complete) {
    throw new CommandError('The staged load did not finish, so it cannot be published.', 2);
  }
  const emit = (event: Record<string, unknown>): void => {
    if (!stdout.writableEnded && !stdout.destroyed) stdout.write(`${JSON.stringify(event)}\n`);
  };
  const hooks = {
    ...(options.gate ? { gate: options.gate } : {}),
    onStart: (unit: PublishUnitRef) => emit({ type: 'START', ...unit }),
    onPublished: (unit: PublishedUnit) => emit({ type: 'DONE', ...unit }),
    onFailed: (unit: PublishUnitRef, error: unknown) =>
      emit({
        type: 'FAIL',
        ...unit,
        error: describe(error).slice(0, 500),
        ...(error instanceof StagedPublishOutcomeUnknownError
          ? { outcome: 'unknown', jobId: error.jobId, location: error.location }
          : {}),
      }),
  };
  let outcome: PublishOutcome;
  if (isDatabaseDestConfig(config)) {
    // The ClickHouse client takes its request timeout when it is created, so that is set once,
    // from the time left when publish starts. The BigQuery destination works its wait for a job
    // out from the deadline when it starts to wait.
    outcome = await withDatabaseDestination(
      config,
      dependencies,
      logger,
      async (destination) => publishStagedTables(manifest, destination, hooks),
      {
        requestTimeoutMs: publishRequestTimeoutMs(options.deadlineAt),
        publishDeadlineAt: options.deadlineAt,
      }
    );
  } else {
    const destination = dependencies.createDestination?.(config) ?? createDestination(config);
    outcome = await publishStagedFiles(options.dir, manifest, destination, hooks);
  }
  logPublishedStreams(logger, outcome.published);
  const status =
    outcome.failed.length > 0 ? 'failed' : outcome.left.length > 0 ? 'stopped' : 'complete';
  const reason =
    status === 'failed' ? 'unit_failed' : status === 'stopped' ? options.stopReason?.() : undefined;
  emit({
    type: 'END',
    status,
    ...(reason ? { reason } : {}),
    done: outcome.published.length,
    failed: outcome.failed.length,
    left: outcome.left.length,
  });
  if (status === 'complete') return 0;
  const why =
    outcome.failure !== undefined
      ? `${outcome.failure.unit} failed: ${describe(outcome.failure.error)}`
      : `its host stopped it (${reason ?? 'stop'})`;
  logger.error(
    `Publish stopped after ${outcome.published.length} of ${manifest.files.length + manifest.tables.length} ` +
      `parts, because ${why}. What was published stays.`,
    {
      published: outcome.published.length,
      failed: outcome.failed.length,
      left: outcome.left.length,
    }
  );
  return 1;
}

/** Drop a staged load's staging tables and files. Safe to run more than once. */
export async function discardStagedLoad(
  config: LoaderConfig,
  dir: string,
  dependencies: StagedCommandDependencies = {}
): Promise<number> {
  const logger = createLogger(dependencies.stderr ?? process.stderr, config.logFormat);
  const manifest = await openManifest(dir, config.dest);
  if (isDatabaseDestConfig(config) && manifest && manifest.tables.length > 0) {
    const { droppedTables } = await withDatabaseDestination(
      config,
      dependencies,
      logger,
      (destination) => discardStaged(dir, manifest, destination)
    );
    logger.info(`Discarded ${droppedTables} staging tables`, { droppedTables });
    return 0;
  }
  await discardStaged(dir, manifest, undefined);
  logger.info(`Discarded ${manifest?.files.length ?? 0} staged files`);
  return 0;
}

async function withDatabaseDestination<T>(
  config: DatabaseDestConfig,
  dependencies: StagedCommandDependencies,
  logger: LoaderLogger,
  run: (destination: DatabaseDestination & StagingDestination) => Promise<T>,
  destinationOptions: { requestTimeoutMs?: number; publishDeadlineAt?: Date } = {}
): Promise<T> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dogsled-publish-'));
  try {
    const destination =
      dependencies.createDatabaseDestination?.(config, destinationOptions) ??
      (await createDefaultDatabaseDestination(config, {
        tempDir,
        logger,
        queryTag: dependencies.queryTag,
        ...destinationOptions,
      }));
    if (!isStagingDestination(destination)) {
      throw new CommandError(`Staged mode does not support ${config.dest}.`, 2);
    }
    try {
      await destination.initialize();
      return await run(destination);
    } finally {
      await destination.close().catch(() => undefined);
    }
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

interface StagedCommandOptions {
  stagedDir: string;
  stagedDeadline?: string;
  fence?: string;
  logFormat?: string;
  queryTag?: string;
}

export function registerStagedCommands(
  program: Command,
  dependencies: StagedCommandDependencies = {}
): void {
  addStagedRunOptions(
    addLoadOptions(
      program
        .command('publish')
        .description(
          'Make a staged load visible: upload its files, or move its staged rows one table per transaction'
        )
    )
  )
    .option(
      '--fence <source>',
      'Start each file or table only under a lease the host grants; "stdin" reads LEASE and STOP lines from stdin'
    )
    .action(async (options: StagedCommandOptions, command: Command) => {
      try {
        if (options.stagedDir === undefined) throw new CommandError('Missing --staged-dir.', 2);
        if (options.fence !== undefined && options.fence !== 'stdin') {
          throw new CommandError('--fence takes "stdin".', 2);
        }
        const config = await resolveRunConfig(resolveRunOptions({ ...options }, command));
        process.exitCode = await runFencedPublish(config, options, dependencies);
      } catch (error) {
        handleRunError(error, options.logFormat === 'json' ? 'json' : 'text');
      }
    });

  addStagedRunOptions(
    addLoadOptions(
      program
        .command('discard')
        .description('Drop what a staged load left: its staging tables and staged files')
    )
  ).action(async (options: StagedCommandOptions, command: Command) => {
    try {
      if (options.stagedDir === undefined) throw new CommandError('Missing --staged-dir.', 2);
      const config = await resolveRunConfig(resolveRunOptions({ ...options }, command));
      process.exitCode = await discardStagedLoad(config, options.stagedDir, {
        ...dependencies,
        queryTag: options.queryTag,
      });
    } catch (error) {
      handleRunError(error, options.logFormat === 'json' ? 'json' : 'text');
    }
  });
}

/**
 * A fenced publish stops starting units on a signal, a closed stdout or the host's word, and
 * lets the units already started finish, so a table transaction is never cut off by a stop.
 */
async function runFencedPublish(
  config: LoaderConfig,
  options: StagedCommandOptions,
  dependencies: StagedCommandDependencies
): Promise<number> {
  const commandDependencies = { ...dependencies, queryTag: options.queryTag };
  const deadlineAt = parseStagedDeadline(options.stagedDeadline);
  const base = { dir: options.stagedDir, ...(deadlineAt ? { deadlineAt } : {}) };
  if (options.fence === undefined) {
    return publishStagedLoad(config, base, commandDependencies);
  }
  const fence = createStdinFence(dependencies.stdin ?? process.stdin);
  const stdout = dependencies.stdout ?? process.stdout;
  const onSignal = (): void => fence.stop('signal');
  const onStdoutError = (): void => fence.stop('stdin_closed');
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
  stdout.on('error', onStdoutError);
  try {
    return await publishStagedLoad(
      config,
      { ...base, gate: fence.gate, stopReason: () => fence.stopReason },
      commandDependencies
    );
  } finally {
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('SIGINT', onSignal);
    stdout.removeListener('error', onStdoutError);
    fence.close();
  }
}
