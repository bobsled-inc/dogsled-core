import { setMaxListeners } from 'node:events';
import { rmSync } from 'node:fs';
import { access, mkdtemp, rm, stat } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

import type { ListedFile } from '../framework/core/index.js';
import {
  FILE_DEFAULT_LOOKBACK_SECONDS,
  FILE_DEFAULT_MAX_TRACKED_FILES,
} from '../framework/extractor/file-resource.js';
import type { FileCopyResourceSpec } from '../framework/extractor/index.js';
import type { ExtractorState, IntegrationSpec } from '../types/index.js';
import { fixedFolder } from './clients/path-glob.js';
import type { ControlLogger } from './control.js';
import type { Emitter } from './emitter.js';
import { ExtractorConfigError, ExtractorDataError } from './errors.js';
import { createFileStorageClient } from './file-storage-client.js';
import { FileStateTracker, fileScope } from './file-state.js';
import { getFileStorageSourceType, streamKey } from './file-storage-extractor.js';
import type { StateStore, StreamBookmark } from './state.js';

/** Downloads that run at once. SFTP reads one file at a time: its downloads share one connection. */
const MAX_DOWNLOADS = 8;

/**
 * Bytes of temp files on disk at once: files being downloaded plus files the loader has not
 * deleted yet. One file is always admitted, so a file bigger than this still copies, alone.
 */
export const COPY_STAGING_BUDGET_BYTES = 1024 ** 3;

const DEFAULT_POLL_MS = 100;

/** How often a run that is only waiting writes an empty line to its reader. */
const DEFAULT_PING_MS = 1000;

/** After this long without progress, say what the run is waiting for. */
const STALL_NOTICE_MS = 5000;

export interface FileCopyOptions {
  integration: IntegrationSpec;
  resource: FileCopyResourceSpec;
  integrationName: string;
  emitter: Emitter;
  logger: ControlLogger;
  state: ExtractorState;
  stateStore: StateStore;
  advanceState?: boolean;
  fullRefresh?: boolean;
  /** Caps the files copied, like a record cap on other Resources. A capped run saves no state. */
  limit?: number;
  signal?: AbortSignal;
  stagingBudgetBytes?: number;
  /** How often to look for temp files the loader has deleted. */
  pollMs?: number;
  /** How often to write an empty line while waiting. */
  pingMs?: number;
  /** The run's clock. On S3 and GCS the settled point stays `lookback_seconds` behind it. */
  nowMs?: () => number;
}

export interface FileCopyResult {
  filesCopied: number;
  bytesCopied: number;
}

/** A name from the source, made safe to print: control and format characters become \uXXXX. */
const printable = (text: string): string =>
  text.replace(
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
    (char) => `\\u${char.codePointAt(0)!.toString(16).padStart(4, '0')}`
  );

/**
 * A time as an ISO 8601 date-time, or undefined if the source gave none, it is not a time, or FILE
 * cannot carry it. A year past 9999 is written with a sign and six digits, which the loader
 * refuses, and that must not stop a run that could copy the file.
 */
function isoTime(value: string | Date | undefined): string | undefined {
  if (value === undefined) return undefined;
  const time = new Date(value).getTime();
  if (Number.isNaN(time)) return undefined;
  const iso = new Date(time).toISOString();
  return iso.length === 24 ? iso : undefined;
}

/** Whether the file is still there. Any other failure is not a sign the loader wrote it. */
const exists = (file: string): Promise<boolean> =>
  access(file).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
      throw error;
    }
  );

/**
 * Copy each new file in a file Resource, as it is, to the loader. Each file is downloaded to a
 * temp file and sent as a FILE message. The loader deletes the temp file once it has written
 * it, which is how this run learns the file is done. State moves only after every file is.
 */
export async function extractFileCopyResource({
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
  stagingBudgetBytes = COPY_STAGING_BUDGET_BYTES,
  pollMs = DEFAULT_POLL_MS,
  pingMs = DEFAULT_PING_MS,
  nowMs = Date.now,
}: FileCopyOptions): Promise<FileCopyResult> {
  const sourceType = getFileStorageSourceType(integration);
  if (sourceType === undefined || sourceType === 'vercel_blob') {
    throw new ExtractorConfigError(
      `Resource "${resource.name}" copies files, which needs an s3, gcs, sftp or local integration.`
    );
  }
  const key = streamKey(integrationName, resource.name);
  const maxFiles = Math.min(resource.limits?.max_files_per_run ?? 10_000, limit ?? Infinity);
  // A copy names each file by its path, so a change to the path starts it over too.
  const tracker = new FileStateTracker({
    resourceName: resource.name,
    previous: fullRefresh === true ? undefined : state.streams[key],
    timeBased: sourceType === 's3' || sourceType === 'gcs',
    sourceType,
    scope: fileScope(sourceType, integration, resource.source.path),
    path: resource.source.path,
    kind: 'copy',
    maxFiles,
    maxTrackedFiles: resource.limits?.max_tracked_files ?? FILE_DEFAULT_MAX_TRACKED_FILES,
    lookbackMs:
      (resource.replication.cursor.lookback_seconds ?? FILE_DEFAULT_LOOKBACK_SECONDS) * 1000,
    runStartMs: nowMs(),
  });
  const maxFileSize = resource.limits?.max_file_size_bytes ?? 5_368_709_120;
  const maxDownloads = sourceType === 'sftp' ? 1 : MAX_DOWNLOADS;
  const folder = fixedFolder(resource.source.path);
  // Each download and each SFTP read listens to the signal.
  if (signal) setMaxListeners(0, signal);

  const client = await createFileStorageClient(integration);
  let tempDir: string | undefined;
  let removeAtExit: (() => void) | undefined;
  try {
    // List everything: a client's `maxFiles` counts files from the start of the listing,
    // including ones an earlier run already copied.
    let listed = 0;
    for await (const file of client.list({ path: resource.source.path, signal })) {
      signal?.throwIfAborted();
      listed += 1;
      if (file.path.endsWith('/')) {
        // A folder placeholder, such as the empty object the S3 console makes for a folder.
        await logger.warn(`Skipping ${printable(file.uri)}: it is a folder, not a file`);
        continue;
      }
      const entry = tracker.classify(file);
      // The tracker keeps the oldest `maxFiles` in memory: only they can be taken.
      if (entry) tracker.offer(entry);
    }
    const selected = tracker.select();

    for (const { file } of selected) {
      if (!file.path.startsWith(folder)) {
        throw new ExtractorDataError(
          `${printable(file.uri)} is not under "${folder}", the folder ${resource.source.path} ` +
            'starts in, so a copy cannot name it.'
        );
      }
      if (file.size !== undefined && file.size > maxFileSize) {
        throw new ExtractorDataError(
          `${printable(file.uri)} is ${file.size} bytes, over max_file_size_bytes ` +
            `(${maxFileSize}). Raise limits.max_file_size_bytes, or move the file out of the ` +
            'copied folder.'
        );
      }
    }

    const created = await mkdtemp(path.join(os.tmpdir(), 'dogsled-copy-'));
    tempDir = created;
    // A reader that fails can end this process on an unhandled write error, before the `finally`
    // below runs. Removing the folder at exit keeps the copied files from piling up in tmp.
    removeAtExit = () => {
      try {
        rmSync(created, { recursive: true, force: true });
      } catch {
        // Nothing more can be done as the process ends.
      }
    };
    process.once('exit', removeAtExit);
    const staged = new Map<string, number>(); // temp file -> bytes, until the loader deletes it
    let downloading = 0; // bytes reserved for downloads in flight
    const active = new Set<Promise<void>>();
    let failure: { error: unknown } | undefined;
    let filesCopied = 0;
    let bytesCopied = 0;
    let sequence = 0;

    let lastProgress = Date.now();
    let stallTold = false;
    const dropDeleted = async (): Promise<void> => {
      for (const tempFile of [...staged.keys()]) {
        if (!(await exists(tempFile))) {
          staged.delete(tempFile);
          lastProgress = Date.now();
        }
      }
      if (!stallTold && staged.size > 0 && Date.now() - lastProgress > STALL_NOTICE_MS) {
        stallTold = true;
        await logger.warn(
          `Waiting for the loader to write ${staged.size} file(s). A copy needs a loader reading ` +
            'this output; if none is, stop the run and use "dogsled pipeline".'
        );
      }
    };
    // A run that only waits writes nothing, so it would not notice that its reader has gone.
    let lastPing = Date.now();
    const keepAlive = async (): Promise<void> => {
      if (Date.now() - lastPing < pingMs) return;
      lastPing = Date.now();
      await emitter.ping();
    };
    const heldBytes = (): number => downloading + [...staged.values()].reduce((a, b) => a + b, 0);

    const admit = async (bytes: number): Promise<void> => {
      for (;;) {
        signal?.throwIfAborted();
        await dropDeleted();
        if (failure !== undefined || (active.size === 0 && staged.size === 0)) return;
        if (active.size < maxDownloads && heldBytes() + bytes <= stagingBudgetBytes) return;
        await Promise.race([...active, sleep(pollMs, undefined, { signal })]);
        await keepAlive();
      }
    };

    const copyOne = async (file: ListedFile): Promise<void> => {
      // The name is only for this run: the loader gets the key from the message, and a key can be
      // longer than a file name may be.
      const target = path.join(created, String((sequence += 1)));
      const downloaded = await client.download(file, target, { signal, asStored: true });
      const bytes = (await stat(downloaded.path)).size;
      if (bytes > maxFileSize) {
        throw new ExtractorDataError(
          `${printable(file.uri)} is ${bytes} bytes, over max_file_size_bytes (${maxFileSize}). ` +
            'Raise limits.max_file_size_bytes, or move the file out of the copied folder.'
        );
      }
      staged.set(downloaded.path, bytes);
      lastProgress = Date.now();
      await emitter.emitFile(
        resource.name,
        pathToFileURL(downloaded.path).href,
        file.path.slice(folder.length),
        bytes,
        { key: file.path, modified: isoTime(file.last_modified) }
      );
      filesCopied += 1;
      bytesCopied += bytes;
    };

    for (const { file } of selected) {
      // A file with no listed size could be as large as a file may be, so it is reserved that much.
      const bytes = file.size ?? maxFileSize;
      await admit(bytes);
      if (failure !== undefined) break;
      downloading += bytes;
      const task: Promise<void> = copyOne(file)
        .catch((error: unknown) => {
          failure ??= { error };
        })
        .finally(() => {
          downloading -= bytes;
          active.delete(task);
        });
      active.add(task);
    }
    await Promise.all(active);

    // The loader reads these files from this process's temp folder, so state must wait until
    // it has written and deleted every one. A failed run waits too, so that the loader does not
    // find its files gone and die with the files it was still writing. A loader that fails
    // ends the run before this.
    await dropDeleted();
    while (staged.size > 0) {
      await sleep(pollMs, undefined, { signal });
      await keepAlive();
      await dropDeleted();
    }
    if (failure !== undefined) throw failure.error;

    for (const entry of selected) tracker.read(entry);
    const next = tracker.next();
    for (const warning of next.warnings) await logger.warn(warning);
    const bookmark: StreamBookmark = {
      last_run_at: new Date().toISOString(),
      record_count: 0,
      ...next.state,
    };
    if (advanceState && limit == null) {
      state.streams[key] = bookmark;
      await stateStore.save(state);
    }
    // The saved state is the record. A STATE line that carried the whole of it could pass the
    // protocol's line limit on a large folder, after the state was already saved.
    await emitter.emitState(resource.name, {
      last_run_at: bookmark.last_run_at,
      record_count: 0,
    });
    await logger.metric(resource.name, {
      files_listed: listed,
      files_skipped: listed - filesCopied,
      files_processed: filesCopied,
      bytes_downloaded: bytesCopied,
      records_emitted: 0,
    } as Parameters<ControlLogger['metric']>[1]);

    return { filesCopied, bytesCopied };
  } finally {
    if (removeAtExit) process.removeListener('exit', removeAtExit);
    try {
      await client.close();
    } finally {
      if (tempDir) await rm(tempDir, { recursive: true, force: true });
    }
  }
}
