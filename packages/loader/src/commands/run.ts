import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import type { Readable, Writable } from 'node:stream';
import type { Command } from 'commander';

import type { DuckDbWriter } from '../runtime/duckdb-writer.js';
import { readProtocol } from '../runtime/protocol-reader.js';
import { PendingReplacements } from '../runtime/replace-scope.js';
import { RecordBuffer, MemoryTracker } from '../runtime/record-buffer.js';
import { CheckpointManager } from '../runtime/checkpoint.js';
import {
  type LoaderConfig,
  type FileDestConfig,
  type BigQueryDestConfig,
} from '../schemas/config.js';
import {
  CommandError,
  destinationLoadStrategy,
  effectiveLoadStrategy,
  loadStrategyForKeys,
} from '@bobsled-inc/protocol';
import {
  createDefaultDatabaseDestination,
  isDatabaseDestConfig,
  type DatabaseDestConfig,
} from './run-database-destination.js';
import { createLogger } from '../runtime/logger.js';
import { handleRunError } from './run-errors.js';
import { addLoadOptions, addStagedRunOptions, resolveStagedRunOptions } from './run-options.js';
import {
  resolveStreamDestinationOverrides,
  validateDistinctStreamTables,
} from './stream-overrides.js';
import { runDryRun } from './run-dry-run.js';
import {
  assertReconcileSchemaDestination,
  assertReconcileSchemaStreamsFound,
  buildEnsureTableOptions,
  prepareReconcileSchemaMessage,
  requestedReconcileSchema,
  resolveReconcileSchemaStreams,
  resolveRunConfig,
  resolveRunOptions,
  resolveDryRunOptions,
} from './run-reconciliation.js';

import type { FileDestination } from '../runtime/destinations/types.js';
import {
  isStagingDestination,
  sanitizeSchemaName,
  sanitizeTableName,
} from '../runtime/destinations/database.js';
import type { DatabaseDestination, LoadResult } from '../runtime/destinations/database.js';
import { DiskBufferPool } from '../runtime/staged/disk-buffer.js';
import {
  createBufferDiskGuard,
  isStagingLimitError,
  type FreeDiskBytes,
} from '../runtime/staged/limits.js';
import {
  assertStagedDestination,
  openStagedFolder,
  type StagedRunOptions,
} from '../runtime/staged/manifest.js';
import { StagedTables } from './run-staged-database.js';
import type {
  BatchEncoding,
  SchemaMessage,
  LoadStrategy,
  SchemaBehavior,
  VectorColumnPlan,
} from '@bobsled-inc/protocol';
import {
  guardFailure,
  VectorColumnGuard,
  VectorColumnGuardError,
} from '../runtime/vector-columns/guard.js';
import {
  readVectorPlanFile,
  VECTOR_LABEL_DESTINATION_LIST,
  vectorLabelStore,
  writeVectorColumnPrepared,
} from './vector-labels.js';
import {
  buildTempFileName,
  createLimiter,
  formatDatabaseError,
  parseMemorySize,
  supportsNativeParquetLoad,
} from './run-helpers.js';
export { parseMemorySize } from './run-helpers.js';
import {
  DEFAULT_JSONL_ENCODING,
  fileUriToPath,
  runFileLoader,
  writeLine,
} from './run-file-loader.js';
export { runFileLoader } from './run-file-loader.js';

export interface RunLoaderDependencies {
  createDestination?: (config: FileDestConfig) => FileDestination;
  createDuckDbWriter?: () => Promise<DuckDbWriter>;
  createDatabaseDestination?: (config: DatabaseDestConfig) => DatabaseDestination;
  input?: Readable;
  stderr?: Writable;
  stdout?: Writable;
  tempRootDir?: string;
  /** Trusted per-run Snowflake query metadata supplied by a programmatic host. */
  queryTag?: string;
  /** Write only to staging, for a later `load publish` (`--staged-dir`). */
  staged?: StagedRunOptions;
  /** Free disk in a folder; tests replace it. */
  freeDiskBytes?: FreeDiskBytes;
  /**
   * The run's vector column plan (`--vector-plan`). Each vector column must then carry its
   * planned model, and each column that takes vectors gets its label before any row loads.
   */
  vectorPlan?: VectorColumnPlan;
}

export interface PublishedFile {
  destinationPath: string;
  stream: string;
  uri: string;
}

export interface RunLoaderResult {
  publishedFiles: PublishedFile[];
  statesForwarded: number;
}

export interface RunDatabaseLoaderResult {
  streamsLoaded: Map<string, number>;
  statesForwarded: number;
}

type RunHandler = (config: LoaderConfig, dependencies?: RunLoaderDependencies) => Promise<unknown>;

function getTargetSchema(rawConfig: DatabaseDestConfig): string {
  switch (rawConfig.dest) {
    case 'duckdb':
    case 'ducklake':
    case 'sqlite':
      return rawConfig.targetSchema;
    case 'bigquery':
      return rawConfig.datasetId;
    case 'snowflake':
      return rawConfig.targetSchema;
    case 'postgres':
    case 'databricks':
    case 'mssql':
    case 'pgvector':
      return rawConfig.schema;
    case 'mysql':
    case 'clickhouse':
      return rawConfig.database;
    case 'elasticsearch':
    case 'turbopuffer':
      return 'default';
    case 'chroma':
      return rawConfig.tenant ?? 'default';
    default: {
      const _exhaustive: never = rawConfig;
      throw new Error(`Unsupported database destination: ${_exhaustive}`);
    }
  }
}

export async function runDatabaseLoader(
  rawConfig: DatabaseDestConfig,
  dependencies: RunLoaderDependencies = {}
): Promise<RunDatabaseLoaderResult> {
  const reconcileSchemaStreams = resolveReconcileSchemaStreams(rawConfig);
  const input = dependencies.input ?? process.stdin;
  const stdout = dependencies.stdout ?? process.stdout;
  const stderr = dependencies.stderr ?? process.stderr;
  const logger = createLogger(stderr, rawConfig.logFormat);
  if (dependencies.vectorPlan && dependencies.staged) {
    throw new CommandError('Vector column labels do not support staged mode.', 2);
  }
  let staged = dependencies.staged;
  if (staged) {
    assertStagedDestination(rawConfig.dest);
    if (reconcileSchemaStreams.size > 0) {
      throw new CommandError(
        '--reconcile-schema changes the target before publish, so staged mode cannot run it.',
        2
      );
    }
    staged = { ...staged, dir: await openStagedFolder(staged.dir) };
  }
  const providedTempRoot = dependencies.tempRootDir ? path.resolve(dependencies.tempRootDir) : null;

  if (providedTempRoot) {
    await fs.mkdir(providedTempRoot, { recursive: true });
  }

  const ownedTempDir = await fs.mkdtemp(
    path.join(providedTempRoot ?? os.tmpdir(), 'dogsled-loader-')
  );

  const destination =
    dependencies.createDatabaseDestination?.(rawConfig) ??
    (await createDefaultDatabaseDestination(rawConfig, {
      tempDir: ownedTempDir,
      logger,
      queryTag: dependencies.queryTag,
    }));

  const vectorGuard = dependencies.vectorPlan
    ? new VectorColumnGuard(
        dependencies.vectorPlan,
        vectorLabelStore(rawConfig, destination),
        (entry, move, fullRefresh) => writeVectorColumnPrepared(stderr, entry, move, fullRefresh),
        (schema, table) => destination.getTruncatedTables().has(`${schema}.${table}`)
      )
    : undefined;

  const bufferRootDir = path.join(ownedTempDir, 'buffer');
  const normalizedBatchRootDir = path.join(ownedTempDir, 'normalized-batch');
  await fs.mkdir(bufferRootDir, { recursive: true });
  await fs.mkdir(normalizedBatchRootDir, { recursive: true });

  let stagedTables: StagedTables | undefined;
  if (staged) {
    if (!isStagingDestination(destination)) {
      throw new CommandError(`Staged mode does not support ${rawConfig.dest}.`, 2);
    }
    stagedTables = new StagedTables(staged, destination, rawConfig.dest, logger);
  }
  // Staged streams buffer on disk and load in large flushes: nothing reads staging before publish.
  const stagedBuffers = new DiskBufferPool(
    path.join(ownedTempDir, 'staged-buffer'),
    undefined,
    undefined,
    staged
      ? createBufferDiskGuard(ownedTempDir, staged.diskReserveBytes, dependencies.freeDiskBytes)
      : undefined
  );

  const schemas = new Map<string, SchemaMessage['schema']>();
  const keyProperties = new Map<string, string[]>();
  const streamStrategies = new Map<string, LoadStrategy>();
  // Final destination table -> original protocol stream. Load execution is
  // keyed by table, but structured progress must retain the source identity so
  // Dogsled can attribute rows when `table:` replaces the normal prefix.
  const sourceStreams = new Map<string, string>();
  const seenReconcileSchemaStreams = new Set<string>();
  const buffers = new Map<string, RecordBuffer>();
  const streamsWithData = new Set<string>();
  const streamsLoaded = new Map<string, number>();
  const loadJobCounts = new Map<string, number>();
  let normalizedBatchIndex = 0;
  let statesForwarded = 0;

  let maxConcurrentLoads = rawConfig.maxConcurrentLoads ?? 1;
  if (
    rawConfig.dest === 'snowflake' &&
    (rawConfig.authenticator === 'OAUTH' ||
      rawConfig.accessToken !== undefined ||
      rawConfig.tokenCommand !== undefined) &&
    maxConcurrentLoads > 1
  ) {
    logger.warn(
      `Snowflake OAUTH forces maxConcurrentLoads=1 (was ${maxConcurrentLoads}) to avoid closing an in-flight connection during mid-run token refresh.`
    );
    maxConcurrentLoads = 1;
  }
  const limiter = createLimiter(maxConcurrentLoads);
  const pendingLoads = new Map<string, Promise<void>[]>();

  // Checkpointing support
  const checkpointManager = rawConfig.checkpointDir
    ? new CheckpointManager(rawConfig.checkpointDir)
    : null;

  // Memory tracking support
  const memoryTracker = rawConfig.maxBufferMemory
    ? new MemoryTracker(parseMemorySize(rawConfig.maxBufferMemory))
    : undefined;

  // Metrics collection
  const metricsFile =
    rawConfig.dest === 'bigquery' ? (rawConfig as BigQueryDestConfig).metricsFile : undefined;
  const metricsData: Record<string, unknown>[] = [];

  // Load job quota backpressure (BigQuery)
  const maxLoadJobs =
    rawConfig.dest === 'bigquery' ? (rawConfig as BigQueryDestConfig).maxLoadJobs : undefined;
  let totalLoadJobs = 0;
  let backpressureMultiplier = 1;

  // Progress reporting
  let totalRowsLoaded = 0;
  const loadStartTime = performance.now();
  let lastProgressLog = loadStartTime;

  // Target file size for BigQuery (targetFileSizeMb defaults to 256 in schema)
  const targetFileSizeBytes =
    rawConfig.dest === 'bigquery'
      ? (rawConfig as BigQueryDestConfig).targetFileSizeMb * 1_000_000
      : undefined;

  const targetSchema = sanitizeSchemaName(getTargetSchema(rawConfig));
  const cliLoadStrategy = rawConfig.loadStrategy;
  const cliSchemaBehavior: SchemaBehavior | undefined = rawConfig.schemaBehavior;
  const tablePrefix = rawConfig.tablePrefix ?? '';
  const streamTableOverrides = new Map<string, string>(
    Object.entries(rawConfig.streamTables ?? {})
  );
  let duckDbWriterPromise: Promise<DuckDbWriter> | undefined;

  const getDuckDbWriter = async (): Promise<DuckDbWriter> => {
    if (!duckDbWriterPromise) {
      if (dependencies.createDuckDbWriter) {
        duckDbWriterPromise = dependencies.createDuckDbWriter();
      } else {
        duckDbWriterPromise = import('../runtime/duckdb-writer.js').then(({ createDuckDbWriter }) =>
          createDuckDbWriter()
        );
      }
    }
    return duckDbWriterPromise;
  };

  /**
   * Resolve a raw stream name to its destination table name.
   *
   * A per-stream `table:` override REPLACES the whole computed name — the
   * `tablePrefix` is deliberately NOT re-applied on top of it (documented
   * `dogsled.yml` semantics: `table: raw_stripe__subs_v2` is the final table).
   * Everything else in the database loader (schemas, buffers, strategies,
   * pending loads, checkpoints) is keyed by this return value, so overriding
   * here keeps that keying consistent everywhere.
   */
  const prefixedTableName = (stream: string): string => {
    const override = streamTableOverrides.get(stream);
    return sanitizeTableName(override ?? tablePrefix + stream);
  };
  validateDistinctStreamTables(rawConfig.streamTables, prefixedTableName);
  const {
    streamStrategyOverrides,
    streamSchemaBehaviorOverrides,
    streamTableOwnershipMarkerOverrides,
  } = resolveStreamDestinationOverrides(
    rawConfig.streamLoadStrategies,
    rawConfig.streamSchemaBehaviors,
    'streamTableOwnershipMarkers' in rawConfig ? rawConfig.streamTableOwnershipMarkers : undefined,
    prefixedTableName
  );

  /**
   * Per-stream override wins over the pipeline-level `--load-strategy`, which
   * wins over the extractor's SCHEMA `load_strategy`, which falls back to
   * `append`.
   */
  const resolveEffectiveStrategy = (stream: string): LoadStrategy =>
    effectiveLoadStrategy(
      destinationLoadStrategy(streamStrategyOverrides.get(stream), cliLoadStrategy),
      streamStrategies.get(stream)
    );

  const resolveLoadStrategy = (stream: string): LoadStrategy =>
    loadStrategyForKeys(resolveEffectiveStrategy(stream), keyProperties.get(stream) ?? []);

  /** Whether a stream's rows wait in a staging table until publish. */
  const isStagedStream = (stream: string): boolean =>
    stagedTables?.stages(stream, resolveLoadStrategy(stream)) ?? false;

  const getOrCreateBuffer = (stream: string): RecordBuffer => {
    let buffer = buffers.get(stream);
    if (!buffer) {
      buffer = new RecordBuffer({
        stream,
        flushThreshold: rawConfig.bufferSize * backpressureMultiplier,
        tempDir: bufferRootDir,
        targetFileSizeBytes: targetFileSizeBytes
          ? targetFileSizeBytes * backpressureMultiplier
          : undefined,
        memoryTracker,
      });
      buffers.set(stream, buffer);
    }
    return buffer;
  };

  const loadFile = async (
    filePath: string,
    stream: string,
    cleanupSource: boolean,
    batchId: number = 0,
    sourceEncoding: BatchEncoding = DEFAULT_JSONL_ENCODING
  ): Promise<void> => {
    const schema = schemas.get(stream);
    if (!schema) {
      throw new CommandError(`Received data for stream "${stream}" before SCHEMA message`);
    }

    const keys = keyProperties.get(stream) ?? [];
    let effectiveStrategy: LoadStrategy = resolveEffectiveStrategy(stream);
    if (effectiveStrategy === 'merge' && keys.length === 0) {
      logger.warn(`${stream}: merge requested but no key_properties — falling back to append`);
      effectiveStrategy = 'append';
    }

    let loadPath = filePath;
    let loadEncoding = sourceEncoding;
    let cleanupNormalizedPath: string | undefined;
    if (loadEncoding.format === 'parquet' && !supportsNativeParquetLoad(rawConfig.dest)) {
      const duckdb = await getDuckDbWriter();
      const normalizedPath = path.join(
        normalizedBatchRootDir,
        buildTempFileName(stream, normalizedBatchIndex++, '.jsonl')
      );
      await duckdb.convertFile({
        sourcePath: filePath,
        outputPath: normalizedPath,
        format: 'jsonl',
        sourceEncoding: loadEncoding,
        columns: schema.columns,
      });
      loadPath = normalizedPath;
      loadEncoding = DEFAULT_JSONL_ENCODING;
      cleanupNormalizedPath = normalizedPath;
    }

    const loadStart = performance.now();
    const stagedLoad = stagedTables !== undefined && isStagedStream(stream);
    let result: LoadResult;
    try {
      result = stagedLoad
        ? await stagedTables!.load(stream, loadPath, schema.columns, loadEncoding)
        : await destination.loadAndFinalize(
            targetSchema,
            stream,
            loadPath,
            schema.columns,
            effectiveStrategy,
            keys,
            loadEncoding
          );
    } catch (error) {
      if (isStagingLimitError(error)) throw error;
      const destType = rawConfig.dest;
      throw formatDatabaseError(error, destType, stream, schema.columns);
    }

    // Persist truncated tables immediately after full_refresh load to prevent
    // data loss if the process crashes before the next STATE message.
    if (!stagedLoad && effectiveStrategy === 'full_refresh' && checkpointManager) {
      const truncated = destination.getTruncatedTables();
      if (truncated.size > 0) {
        await checkpointManager.saveTruncatedTables(truncated);
      }
    }

    const loadMs = performance.now() - loadStart;
    metricsData.push({ stream, batchId, rowsAffected: result.rowsAffected, loadMs });

    const prev = streamsLoaded.get(stream) ?? 0;
    streamsLoaded.set(stream, prev + result.rowsAffected);
    totalRowsLoaded += result.rowsAffected;
    logger.info(`${stream}: loaded ${result.rowsAffected} rows`, {
      stream: sourceStreams.get(stream) ?? stream,
      batchId,
      rowsAffected: result.rowsAffected,
      loadMs: Math.round(loadMs),
    });

    // Periodic progress report (every 30 seconds)
    const now = performance.now();
    if (now - lastProgressLog >= 30_000) {
      const elapsedSec = (now - loadStartTime) / 1_000;
      const rowsPerSec = Math.round(totalRowsLoaded / elapsedSec);
      const completedStreams = streamsLoaded.size;
      logger.info(
        `Progress: ${completedStreams} streams | ${totalRowsLoaded.toLocaleString()} rows loaded | ${rowsPerSec.toLocaleString()} rows/sec`
      );
      lastProgressLog = now;
    }

    // Track load job count for quota warning and backpressure
    const prevJobCount = loadJobCounts.get(stream) ?? 0;
    const newJobCount = prevJobCount + 1;
    loadJobCounts.set(stream, newJobCount);
    totalLoadJobs++;

    if (newJobCount === 1_000) {
      logger.warn(
        `${stream}: reached 1,000 load jobs — approaching BigQuery daily quota. ` +
          `Consider increasing --buffer-size or --target-file-size to reduce job count.`
      );
    }

    // Apply backpressure by increasing buffer flush threshold when approaching quota
    if (maxLoadJobs !== undefined) {
      const usage = totalLoadJobs / maxLoadJobs;
      const prevMultiplier = backpressureMultiplier;
      if (usage >= 0.95 && backpressureMultiplier < 4) {
        backpressureMultiplier = 4;
        logger.warn(
          `Load job backpressure: ${totalLoadJobs}/${maxLoadJobs} jobs used (95%) — ` +
            `quadrupling buffer size to reduce job count`
        );
      } else if (usage >= 0.8 && backpressureMultiplier < 2) {
        backpressureMultiplier = 2;
        logger.warn(
          `Load job backpressure: ${totalLoadJobs}/${maxLoadJobs} jobs used (80%) — ` +
            `doubling buffer size to reduce job count`
        );
      }
      // Update thresholds on all existing buffers when multiplier increases
      if (backpressureMultiplier > prevMultiplier) {
        for (const buf of buffers.values()) {
          buf.updateThresholds(
            rawConfig.bufferSize * backpressureMultiplier,
            targetFileSizeBytes ? targetFileSizeBytes * backpressureMultiplier : undefined
          );
        }
      }
    }

    if (cleanupSource) {
      await fs.rm(filePath, { force: true });
    }
    if (cleanupNormalizedPath) {
      await fs.rm(cleanupNormalizedPath, { force: true });
    }
  };

  // Track the first load error so we can fail fast
  let firstLoadError: Error | null = null;
  /** Set when the run fails: loads that haven't started yet don't start. */
  let stopping = false;

  // Per-stream serial chain for full_refresh and merge loads. Full refresh
  // truncates once before appending, while merge destinations snapshot and
  // publish winners in separate operations; both sequences must be exclusive
  // for a stream's destination table.
  const streamChains = new Map<string, Promise<void>>();
  const replacements = new PendingReplacements();

  /**
   * Schedule a load with the concurrency limiter. The returned promise
   * is tracked per-stream so STATE can await pending loads.
   *
   * For full_refresh and merge streams, loads are chained sequentially
   * per-stream to avoid concurrent writes to the same destination table.
   */
  const scheduleLoad = (
    filePath: string | null,
    stream: string,
    cleanupSource: boolean,
    batchId: number = 0,
    sourceEncoding: BatchEncoding = DEFAULT_JSONL_ENCODING
  ): void => {
    if (firstLoadError) {
      throw firstLoadError;
    }

    const effectiveStrategy = resolveEffectiveStrategy(stream);
    // A REPLACE delete must finish before this load and after the previous one. A staged
    // stream's loads share its staging table, so they run one at a time as well.
    const needsSerialPerStream =
      effectiveStrategy === 'full_refresh' ||
      effectiveStrategy === 'merge' ||
      replacements.replaces(stream) ||
      isStagedStream(stream);
    const replacement = replacements.take(stream);
    const run = async (): Promise<void> => {
      // A failed run starts no more loads. One already running finishes, so a delete and its
      // load stay together.
      if (firstLoadError) throw firstLoadError;
      if (stopping) return;
      // Before the first row of the table changes, deletes included.
      try {
        await vectorGuard?.checkBeforeLoad(targetSchema, stream);
      } catch (error) {
        throw guardFailure(error, stream, rawConfig.dest);
      }
      if (replacement) {
        await destination.deleteRows(targetSchema, stream, replacement.key, replacement.values);
      }
      if (filePath !== null) {
        await loadFile(filePath, stream, cleanupSource, batchId, sourceEncoding);
      }
    };

    let promise: Promise<void>;
    if (needsSerialPerStream) {
      // Chain: wait for previous load on this stream to finish before starting
      const prev = streamChains.get(stream) ?? Promise.resolve();
      promise = prev
        .then(() => limiter(run))
        .catch((err: Error) => {
          if (!firstLoadError) {
            firstLoadError = err;
          }
          throw err;
        });
      streamChains.set(
        stream,
        promise.catch(() => {})
      );
    } else {
      promise = limiter(run).catch((err: Error) => {
        if (!firstLoadError) {
          firstLoadError = err;
        }
        throw err;
      });
    }

    let streamPending = pendingLoads.get(stream);
    if (!streamPending) {
      streamPending = [];
      pendingLoads.set(stream, streamPending);
    }
    streamPending.push(promise);
  };

  /** Read back the labels this run wrote into every table that still waits for it. */
  const checkLabelsBeforeState = async (): Promise<void> => {
    if (!vectorGuard) return;
    for (const table of vectorGuard.tablesToCheck()) {
      try {
        await vectorGuard.checkBeforeState(targetSchema, table);
      } catch (error) {
        throw guardFailure(error, table, rawConfig.dest);
      }
    }
  };

  /**
   * Await and clear all pending loads for a given stream.
   * Uses Promise.allSettled to ensure all promises are consumed, then
   * throws the first error if any failed.
   */
  const drainStreamLoads = async (stream: string): Promise<void> => {
    const pending = pendingLoads.get(stream);
    if (pending && pending.length > 0) {
      const results = await Promise.allSettled(pending);
      pendingLoads.set(stream, []);
      const failed = results.find((r) => r.status === 'rejected') as
        PromiseRejectedResult | undefined;
      if (failed) {
        throw failed.reason instanceof Error ? failed.reason : new Error(String(failed.reason));
      }
    }
  };

  /** Flush a staged stream's disk buffer and schedule the load. */
  const flushStagedBuffer = async (stream: string): Promise<boolean> => {
    const flushed = await stagedBuffers.get(stream)?.flush();
    if (!flushed) return false;
    scheduleLoad(flushed.path, stream, true, flushed.batchId, DEFAULT_JSONL_ENCODING);
    return true;
  };

  try {
    await destination.initialize();
    // A stream's table is made when its SCHEMA arrives, so a database that cannot hold the plan's
    // vector columns is found out before the first table of the run, not after.
    if (dependencies.vectorPlan && dependencies.vectorPlan.columns.length > 0) {
      await destination.ensureVectorSupport?.();
    }
    await stagedTables?.sweep([targetSchema]);

    // Restore truncated tables from checkpoint for full_refresh idempotency on restart
    if (checkpointManager) {
      const savedTruncated = await checkpointManager.loadTruncatedTables();
      if (savedTruncated.size > 0) {
        destination.setTruncatedTables(savedTruncated);
        logger.info(`Restored ${savedTruncated.size} truncated table(s) from checkpoint`);
      }
    }

    for await (const message of readProtocol(input)) {
      switch (message.type) {
        case 'SCHEMA': {
          let safeStream: string;
          try {
            safeStream = prefixedTableName(message.stream);
          } catch {
            const override = streamTableOverrides.get(message.stream);
            throw new CommandError(
              override === undefined
                ? `Stream name '${message.stream}' is not a valid SQL identifier. ` +
                    `Rename the stream in the extractor config to use only letters, numbers, and underscores.`
                : `Table override '${override}' for stream '${message.stream}' is not a valid SQL ` +
                    `identifier. Use only letters, numbers, and underscores.`,
              2
            );
          }
          const existingSource = sourceStreams.get(safeStream);
          if (existingSource !== undefined && existingSource !== message.stream) {
            throw new CommandError(
              `Streams "${existingSource}" and "${message.stream}" both resolve to destination ` +
                `table "${safeStream}". Give each stream a distinct --stream-table value.`,
              2
            );
          }
          const destinationStrategy = destinationLoadStrategy(
            streamStrategyOverrides.get(safeStream),
            cliLoadStrategy
          );
          const effectiveStrategy = effectiveLoadStrategy(
            destinationStrategy,
            message.load_strategy
          );
          const loadStrategy = loadStrategyForKeys(effectiveStrategy, message.key_properties);
          stagedTables?.recordStrategy(safeStream, message.stream, loadStrategy);
          const effectiveSchemaBehavior =
            streamSchemaBehaviorOverrides.get(safeStream) ??
            cliSchemaBehavior ??
            message.schema_behavior;
          if (
            rawConfig.dest === 'snowflake' &&
            effectiveStrategy === 'full_refresh' &&
            effectiveSchemaBehavior !== 'strict' &&
            effectiveSchemaBehavior !== 'freeze' &&
            schemas.has(safeStream) &&
            streamsWithData.has(safeStream)
          ) {
            throw new CommandError(
              `Stream "${message.stream}" emitted another SCHEMA after data during a Snowflake full_refresh run. ` +
                'Split schema versions into separate runs so replacing the table cannot discard rows loaded earlier in this run.',
              2
            );
          }
          const shouldReconcile = prepareReconcileSchemaMessage(
            message,
            effectiveStrategy,
            reconcileSchemaStreams,
            seenReconcileSchemaStreams
          );
          // Loads already scheduled read the stream's settings when they start, so they finish
          // under the previous schema before anything below changes or refuses those settings.
          await drainStreamLoads(safeStream);
          // Flush any records buffered under the previous schema before updating
          const existingBuffer = buffers.get(safeStream);
          if (existingBuffer) {
            const flushedPath = await existingBuffer.flush();
            if (flushedPath) {
              scheduleLoad(
                flushedPath,
                safeStream,
                true,
                existingBuffer.lastBatchId,
                DEFAULT_JSONL_ENCODING
              );
              await drainStreamLoads(safeStream);
            }
          }
          if (await flushStagedBuffer(safeStream)) {
            await drainStreamLoads(safeStream);
          }
          schemas.set(safeStream, message.schema);
          keyProperties.set(safeStream, message.key_properties);
          streamStrategies.set(safeStream, message.load_strategy);
          sourceStreams.set(safeStream, message.stream);
          try {
            const ensureOptions = {
              ...buildEnsureTableOptions(
                message,
                cliSchemaBehavior,
                shouldReconcile,
                effectiveStrategy,
                streamSchemaBehaviorOverrides.get(safeStream),
                streamTableOwnershipMarkerOverrides.get(safeStream)
              ),
              ...(isStagedStream(safeStream) ? { staged: true } : {}),
            };
            vectorGuard?.checkSchema(safeStream, message.schema.columns, {
              stream: message.stream,
              key_properties: message.key_properties,
              load_strategy: message.load_strategy,
              destinationStrategy,
              fullRefresh: loadStrategy === 'full_refresh',
              ownershipMarker: streamTableOwnershipMarkerOverrides.has(safeStream),
            });
            await vectorGuard?.applyMoves(targetSchema, safeStream);
            await vectorGuard?.checkBeforeTableChange(targetSchema, safeStream, ensureOptions);
            await destination.ensureTable(
              targetSchema,
              safeStream,
              message.schema.columns,
              ensureOptions
            );
            await vectorGuard?.labelColumns(targetSchema, safeStream);
            await stagedTables?.prepare(
              targetSchema,
              safeStream,
              message.stream,
              loadStrategy,
              message.schema.columns,
              streamTableOwnershipMarkerOverrides.get(safeStream)
            );
          } catch (error) {
            if (error instanceof VectorColumnGuardError) {
              throw guardFailure(error, safeStream, rawConfig.dest);
            }
            throw formatDatabaseError(error, rawConfig.dest, safeStream, message.schema.columns);
          }
          logger.info(
            `${safeStream}: strategy=${resolveEffectiveStrategy(safeStream)}` +
              (isStagedStream(safeStream) ? ' (staged until publish)' : '')
          );
          break;
        }
        case 'BATCH': {
          const safeStream = prefixedTableName(message.stream);
          streamsWithData.add(safeStream);
          for (const uri of message.manifest) {
            scheduleLoad(fileUriToPath(uri), safeStream, false, 0, message.encoding);
          }
          break;
        }
        case 'RECORD': {
          const safeStream = prefixedTableName(message.stream);
          if (!schemas.has(safeStream)) {
            throw new CommandError(
              `Received data for stream "${message.stream}" before SCHEMA message`
            );
          }
          streamsWithData.add(safeStream);
          const record = {
            ...message.record,
            _time_extracted: message.time_extracted,
          };
          if (isStagedStream(safeStream)) {
            for (const flushed of await stagedBuffers.add(safeStream, record)) {
              scheduleLoad(
                flushed.path,
                flushed.stream,
                true,
                flushed.batchId,
                DEFAULT_JSONL_ENCODING
              );
            }
            break;
          }
          const buffer = getOrCreateBuffer(safeStream);
          const flushedPath = await buffer.addRecord(record);
          if (flushedPath) {
            scheduleLoad(flushedPath, safeStream, true, buffer.lastBatchId, DEFAULT_JSONL_ENCODING);
          }
          break;
        }
        case 'FILE':
          throw new CommandError(
            `Failed to load stream "${message.stream}" to ${rawConfig.dest}: it copies files, which ` +
              `needs a local, s3 or gcs destination, and ${rawConfig.dest} loads rows.`,
            2
          );
        case 'REPLACE': {
          const safeStream = prefixedTableName(message.stream);
          // A staged stream deletes the old rows of its slices at publish, with the insert.
          if (isStagedStream(safeStream)) {
            stagedTables!.replace(safeStream, message, schemas.get(safeStream)?.columns);
          } else {
            replacements.add(safeStream, message, schemas.get(safeStream)?.columns);
          }
          break;
        }
        case 'STATE': {
          // A STATE does not flush a staged stream: nothing in staging is visible before
          // publish, and the run's state is saved only after publish.
          const safeStream = prefixedTableName(message.stream);
          const buffer = buffers.get(safeStream);
          const flushedPath = (await buffer?.flush()) ?? null;
          if (flushedPath || replacements.streamsWithPending().includes(safeStream)) {
            scheduleLoad(
              flushedPath,
              safeStream,
              true,
              buffer?.lastBatchId ?? 0,
              DEFAULT_JSONL_ENCODING
            );
          }

          // Wait for all pending loads for this stream before forwarding STATE
          await drainStreamLoads(safeStream);
          await checkLabelsBeforeState();

          // Save checkpoint if configured
          if (checkpointManager) {
            await checkpointManager.save(safeStream, message.value);
            // Persist truncated tables so full_refresh is idempotent on restart
            const truncated = destination.getTruncatedTables();
            if (truncated.size > 0) {
              await checkpointManager.saveTruncatedTables(truncated);
            }
          }

          await writeLine(stdout, `${JSON.stringify(message)}\n`);
          statesForwarded += 1;
          break;
        }
      }
    }

    for (const [stream, buffer] of buffers) {
      const flushedPath = await buffer.flush();
      if (flushedPath) {
        scheduleLoad(flushedPath, stream, true, buffer.lastBatchId, DEFAULT_JSONL_ENCODING);
      }
    }
    for (const [stream] of stagedBuffers.entries()) {
      await flushStagedBuffer(stream);
    }
    // Slices replaced by an empty set of rows still need their old rows deleted.
    for (const stream of replacements.streamsWithPending()) {
      scheduleLoad(null, stream, false);
    }

    for (const stream of pendingLoads.keys()) {
      await drainStreamLoads(stream);
    }
    // Streams without a STATE of their own still get their labels read back.
    await checkLabelsBeforeState();

    assertReconcileSchemaStreamsFound(reconcileSchemaStreams, seenReconcileSchemaStreams);
    await stagedTables?.finish();

    if (metricsFile && metricsData.length > 0) {
      const resolvedMetricsPath = path.resolve(metricsFile);
      await fs.writeFile(resolvedMetricsPath, JSON.stringify(metricsData, null, 2), 'utf-8');
      logger.info(`Wrote metrics to ${resolvedMetricsPath}`);
    }

    return {
      streamsLoaded,
      statesForwarded,
    };
  } catch (error) {
    // Loads of other streams can still be running, for example when a label check fails at
    // a STATE; let them settle before the destination closes, and start no queued one. The
    // run keeps its own error.
    stopping = true;
    await Promise.allSettled([...pendingLoads.values()].flat());
    // A failed staged load publishes nothing, so its staging tables go now.
    await stagedTables?.dropAll();
    throw error;
  } finally {
    for (const buffer of buffers.values()) {
      await buffer.cleanup();
    }
    await stagedBuffers.cleanup();

    try {
      await destination.close();
    } catch {
      // Preserve the original error if the pipeline already failed
    }
    try {
      const duckDbWriter = await duckDbWriterPromise;
      await duckDbWriter?.close();
    } catch {
      // Preserve the original error if the pipeline already failed
    }
    await fs.rm(ownedTempDir, { recursive: true, force: true });
  }
}

export async function runLoader(
  rawConfig: LoaderConfig,
  dependencies: RunLoaderDependencies = {}
): Promise<RunLoaderResult | RunDatabaseLoaderResult> {
  if (isDatabaseDestConfig(rawConfig)) {
    return runDatabaseLoader(rawConfig, dependencies);
  }

  return runFileLoader(rawConfig, dependencies);
}

export function registerRunCommand(program: Command, runHandler: RunHandler = runLoader): void {
  addStagedRunOptions(
    addLoadOptions(
      program
        .command('run')
        .description('Read protocol messages from stdin and load them into a destination')
    )
  )
    .option('--dry-run', 'Read protocol and print strategy table without loading')
    .option(
      '--vector-plan <path>',
      'Internal step of a pipeline run with vector column instructions: the plan from `load vector-labels` to check and label vector columns against (' +
        VECTOR_LABEL_DESTINATION_LIST +
        ')'
    )
    .action(async (options, command: Command) => {
      try {
        const namedTarget = options.loadFile || options.loadIntegration;
        const runOptions = resolveRunOptions(options, command);
        const targetConfig = namedTarget ? await resolveRunConfig(runOptions) : undefined;
        if (options.dryRun) {
          const dryRunOptions = resolveDryRunOptions(runOptions, targetConfig);
          assertReconcileSchemaDestination(
            dryRunOptions.dest,
            requestedReconcileSchema(dryRunOptions)
          );
          await runDryRun(dryRunOptions);
          return;
        }

        const config = targetConfig ?? (await resolveRunConfig(runOptions));
        const staged = resolveStagedRunOptions(options);
        const vectorPlan =
          options.vectorPlan === undefined
            ? undefined
            : await readVectorPlanFile(String(options.vectorPlan));
        await runHandler(config, {
          queryTag: options.queryTag,
          ...(staged ? { staged } : {}),
          ...(vectorPlan ? { vectorPlan } : {}),
        });
      } catch (error) {
        handleRunError(error, options.logFormat === 'json' ? 'json' : 'text');
      }
    });
}

export { runDryRun, handleRunError };
