import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { DogsledRuntimeError } from '@bobsled-inc/protocol';

import {
  FILE_DEFAULT_LOOKBACK_SECONDS,
  FILE_DEFAULT_MAX_TRACKED_FILES,
  type FileResourceSpec,
} from '../framework/extractor/index.js';
import { FileStorageSourceTypeValues } from '../framework/core/index.js';
import type { ListedFile } from '../framework/core/index.js';
import type { ExtractorState, IntegrationSpec } from '../types/index.js';
import type { ControlLogger } from './control.js';
import { DuckDbEngine } from './duckdb-engine.js';
import type { Emitter } from './emitter.js';
import { ExtractorConfigError, ExtractorDataError } from './errors.js';
import { createFileStorageClient } from './file-storage-client.js';
import { readFileRecords } from './file-format-reader.js';
import { FileStateTracker, fileScope } from './file-state.js';
import { stagingDiskStopMessage, type StagingDisk } from './staging-disk.js';
import type { StateStore, StreamBookmark } from './state.js';

export interface FileStorageExtractOptions {
  integration: IntegrationSpec;
  resource: FileResourceSpec;
  integrationName: string;
  emitter: Emitter;
  logger: ControlLogger;
  state: ExtractorState;
  stateStore: StateStore;
  advanceState?: boolean;
  fullRefresh?: boolean;
  limit?: number;
  signal?: AbortSignal;
  /** The run's clock. On S3 and GCS the settled point stays `lookback_seconds` behind it. */
  nowMs?: () => number;
  /** A staged run's disk: the run stops taking files before its staged data would fill it. */
  stagingDisk?: StagingDisk;
}

export interface FileStorageExtractResult {
  recordCount: number;
  bookmark: StreamBookmark;
  durableBookmark?: StreamBookmark;
}

interface FileStorageResources {
  engine: DuckDbEngine;
  tempDir: string;
}

async function acquireFileStorageResources(): Promise<FileStorageResources> {
  const engine = await DuckDbEngine.create();
  try {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'dogsled-file-source-'));
    return { engine, tempDir };
  } catch (error) {
    await engine.close();
    throw error;
  }
}

export function isFileStorageSource(integration: IntegrationSpec): boolean {
  return (
    'source_type' in integration &&
    (FileStorageSourceTypeValues as readonly string[]).includes(String(integration.source_type))
  );
}

/**
 * Type-safe `source_type` accessor for any IntegrationSpec. Returns the file-storage
 * provider key (s3 / gcs / sftp / local) when the integration is a file-storage variant,
 * undefined otherwise. Lets callers stop reaching into the integration union with
 * `(integration as { source_type?: string }).source_type` casts.
 */
export function getFileStorageSourceType(integration: IntegrationSpec): string | undefined {
  if (!('source_type' in integration)) return undefined;
  const raw = (integration as { source_type?: unknown }).source_type;
  if (typeof raw !== 'string') return undefined;
  return (FileStorageSourceTypeValues as readonly string[]).includes(raw) ? raw : undefined;
}

export function streamKey(integrationName: string, resourceName: string): string {
  return `${integrationName}/${resourceName}`;
}

/**
 * Which files a structured or document run reads, oldest first. A `full_refresh` run starts over:
 * its load replaces the table, so skipping unchanged files would empty it.
 */
export function rowsFileState(args: {
  integration: IntegrationSpec;
  resource: FileResourceSpec;
  integrationName: string;
  state: ExtractorState;
  readAll: boolean;
  nowMs: () => number;
}): FileStateTracker {
  const { integration, resource } = args;
  const sourceType = getFileStorageSourceType(integration) ?? String(integration.source_type);
  return new FileStateTracker({
    resourceName: resource.name,
    previous: args.readAll
      ? undefined
      : args.state.streams[streamKey(args.integrationName, resource.name)],
    timeBased:
      (sourceType === 's3' || sourceType === 'gcs') &&
      resource.replication.method === 'incremental_append' &&
      resource.replication.cursor?.compact_state === true,
    sourceType,
    scope: fileScope(sourceType, integration),
    path: resource.source.path,
    kind: 'rows',
    maxFiles: resource.limits?.max_files_per_run ?? 10_000,
    maxTrackedFiles: resource.limits?.max_tracked_files ?? FILE_DEFAULT_MAX_TRACKED_FILES,
    lookbackMs:
      (resource.replication.cursor?.lookback_seconds ?? FILE_DEFAULT_LOOKBACK_SECONDS) * 1000,
    runStartMs: args.nowMs(),
  });
}

export function maxFilesReachedMessage(
  resourceName: string,
  maxFiles: number,
  alwaysStartsOver: boolean
): string {
  const advice = alwaysStartsOver
    ? 'Every run of this resource reads the oldest files again, so the rest are never read. Raise limits.max_files_per_run or narrow source.path.'
    : 'The next run continues with them, unless files that fail to read use up the limit again. Raise limits.max_files_per_run to read more files in one run.';
  return `Resource ${resourceName} stopped at limits.max_files_per_run (${maxFiles}) with more files to read. ${advice}`;
}

export function safeStagePath(tempDir: string, file: ListedFile): string {
  // Strip traversal segments before joining; provider controls file.path
  const sanitized = file.path
    .split(/[/\\]/)
    .filter((segment) => segment !== '..' && segment !== '.')
    .join('_')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+/, '');
  const hash = createHash('sha1').update(file.path).digest('hex').slice(0, 10);
  const parsed = path.parse(sanitized || 'file');
  const filename = `${parsed.name || 'file'}-${hash}${parsed.ext}`;
  const staged = path.join(tempDir, filename);
  if (!staged.startsWith(tempDir + path.sep)) {
    throw new ExtractorConfigError(`Internal error: staged path escaped temp directory: ${staged}`);
  }
  return staged;
}

export async function extractFileStorageResource({
  integration,
  resource,
  integrationName,
  emitter,
  logger,
  state,
  stateStore,
  advanceState,
  fullRefresh,
  limit,
  signal,
  nowMs = Date.now,
  stagingDisk,
}: FileStorageExtractOptions): Promise<FileStorageExtractResult> {
  const client = await createFileStorageClient(integration);
  let resources: FileStorageResources;
  try {
    resources = await acquireFileStorageResources();
  } catch (error) {
    await client.close();
    throw error;
  }
  const { engine, tempDir } = resources;
  const alwaysStartsOver = resource.replication.method === 'full_refresh';
  const readAllFiles = fullRefresh === true || alwaysStartsOver;
  const tracker = rowsFileState({
    integration,
    resource,
    integrationName,
    state,
    readAll: readAllFiles,
    nowMs,
  });
  // A run that replaces its table must load every file it selects, so it never stops for the disk.
  const replacesTable = readAllFiles || resource.extract?.table?.load_strategy === 'full_refresh';
  const disk = replacesTable ? undefined : stagingDisk;
  const maxFiles = resource.limits?.max_files_per_run ?? 10_000;
  const maxFileSize = resource.limits?.max_file_size_bytes ?? 5_368_709_120;

  let filesListed = 0;
  let filesSkipped = 0;
  let filesProcessed = 0;
  let filesDeferred = 0;
  let bytesDownloaded = 0;
  let recordCount = 0;
  let schemaEmitted = false;

  try {
    // The listing has no cap. max_files_per_run counts the files this run reads, so a
    // capped listing would stop among files already read and never reach newer ones.
    for await (const file of client.list({ path: resource.source.path, signal })) {
      signal?.throwIfAborted();
      filesListed += 1;
      const entry = tracker.classify(file);
      const oversize = file.size !== undefined && file.size > maxFileSize;
      if (entry === undefined || oversize) {
        filesSkipped += 1;
        // An oversize file is reported on every run. Unread, it waits until the limit is
        // raised, and does not count toward the cap.
        if (oversize) {
          if (entry !== undefined) tracker.tooBig(entry);
          await logger.warn(`Skipping ${file.uri}: file size exceeds max_file_size_bytes`);
        }
        continue;
      }
      tracker.offer(entry);
    }
    // Oldest first, so a capped run leaves only newer files for the next. Failed reads count
    // too, so a path full of unreadable files cannot make one run download without bound.
    const selected = tracker.select();
    filesDeferred = tracker.leftUnread;
    if (filesDeferred > 0) {
      await logger.warn(maxFilesReachedMessage(resource.name, maxFiles, alwaysStartsOver));
    }

    for (const [index, entry] of selected.entries()) {
      const { file } = entry;
      signal?.throwIfAborted();
      // Files this run does not try stay unread, so the next run starts with them.
      if (disk && !(await disk.fits(file))) {
        filesDeferred += selected.length - index;
        await logger.warn(stagingDiskStopMessage(resource.name, filesDeferred));
        break;
      }
      const stagedPath = safeStagePath(tempDir, file);
      let downloadedBytes = 0;
      let read: Awaited<ReturnType<typeof readFileRecords>>;
      try {
        signal?.throwIfAborted();
        const downloaded = await client.download(
          file,
          stagedPath,
          signal === undefined ? undefined : { signal }
        );
        downloadedBytes = downloaded.bytes_downloaded;
        if (downloadedBytes > maxFileSize) {
          throw new ExtractorDataError(
            `File ${file.uri} exceeds max_file_size_bytes (${maxFileSize}) after download`
          );
        }
        read = await readFileRecords(engine, file, downloaded.path, resource, signal);
      } catch (error) {
        // Connection-level failures (lost SFTP session, timeout, cancel) affect every
        // later file too. Skipping them would report success with partial data.
        // Checked before the signal so a cancel keeps its structured code.
        if (error instanceof DogsledRuntimeError) throw error;
        if (signal?.aborted) signal.throwIfAborted();
        // A private Blob resource selects one known object. Skipping a failed
        // download or parse would turn a missing/revoked attachment into a
        // successful empty load, so fail the entire extraction attempt.
        if (integration.source_type === 'vercel_blob') throw error;
        filesSkipped += 1;
        tracker.failed(entry);
        await logger.warn(
          `Skipping ${file.uri}: ${error instanceof Error ? error.message : String(error)}`
        );
        continue;
      }
      bytesDownloaded += downloadedBytes;
      let limitHitMidFile = false;
      try {
        signal?.throwIfAborted();
        if (!schemaEmitted) {
          await emitter.emitSchema({ ...resource, output: read.columns }, { fullRefresh });
          schemaEmitted = true;
        }
        const pageTime = new Date().toISOString();
        for await (const record of read.records) {
          signal?.throwIfAborted();
          if (limit !== undefined && recordCount >= limit) {
            limitHitMidFile = true;
            break;
          }
          await emitter.emitRecord(resource.name, record, pageTime);
          recordCount += 1;
        }
      } finally {
        await read.close();
      }
      // Only mark files we fully consumed; a mid-file limit stop would permanently skip the tail
      if (!limitHitMidFile) {
        tracker.read(entry);
        await disk?.fileRead(file, downloadedBytes);
        filesProcessed += 1;
      }
      if (limit !== undefined && recordCount >= limit) break;
    }

    signal?.throwIfAborted();
    if (!schemaEmitted) {
      await emitter.emitSchema(resource, { fullRefresh });
    }

    await logger.metric(resource.name, {
      files_listed: filesListed,
      files_skipped: filesSkipped,
      files_processed: filesProcessed,
      files_deferred: filesDeferred,
      bytes_downloaded: bytesDownloaded,
      records_emitted: recordCount,
    } as Parameters<ControlLogger['metric']>[1]);

    const runAt = new Date().toISOString();
    const bookmark: StreamBookmark = { last_run_at: runAt, record_count: recordCount };
    // A full_refresh Resource reads every file on each run, so it keeps no state per file.
    if (!alwaysStartsOver) {
      const next = tracker.next();
      for (const warning of next.warnings) await logger.warn(warning);
      Object.assign(bookmark, next.state);
    }
    // Persist durable state before emitting the STATE protocol message so a save failure
    // does not leave the consumer with a bookmark that the on-disk state doesn't reflect.
    let durableBookmark: StreamBookmark | undefined;
    if (advanceState && limit == null) {
      durableBookmark = bookmark;
      state.streams[streamKey(integrationName, resource.name)] = bookmark;
      await stateStore.save(state);
    }

    // The STATE message leaves out which files were read. The loader ignores it, and the state
    // file keeps it.
    await emitter.emitState(resource.name, {
      last_run_at: bookmark.last_run_at,
      record_count: bookmark.record_count,
    });

    return { recordCount, bookmark, durableBookmark };
  } finally {
    await client.close();
    await engine.close();
    await rm(tempDir, { recursive: true, force: true });
  }
}
