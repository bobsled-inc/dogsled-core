import { setMaxListeners } from 'node:events';
import { rmSync } from 'node:fs';
import { access, mkdtemp, rm, stat } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

import { DogsledRuntimeError } from '@bobsled-inc/protocol';

import type { DownloadedFile, ExpectedRemoteFile, ListedFile } from '../framework/core/index.js';
import {
  FILE_DEFAULT_LOOKBACK_SECONDS,
  FILE_DEFAULT_MAX_TRACKED_FILES,
} from '../framework/extractor/file-resource.js';
import type { FileCopyResourceSpec } from '../framework/extractor/index.js';
import type { ExtractorState, IntegrationSpec } from '../types/index.js';
import { fixedFolder } from './clients/path-glob.js';
import type { ControlLogger } from './control.js';
import type { Emitter } from './emitter.js';
import { fileChecksum } from './checksums.js';
import {
  copyReportPath,
  removeCopyReport,
  sourceVersion,
  writeCopyReport,
  type CopyCheck,
  type CopyReportEntry,
} from './copy-report.js';
import {
  ContentMismatchError,
  ExtractorConfigError,
  ExtractorDataError,
  SourceChangedError,
} from './errors.js';
import { createFileStorageClient } from './file-storage-client.js';
import { FileStateTracker, fileScope, type FileEntry } from './file-state.js';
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

/**
 * Until the loader has written a file, once the first file sent has waited this long say that a
 * copy needs a loader; longer when that file needs it at `LOADER_FLOOR_BYTES_PER_SECOND`.
 */
const STALL_NOTICE_MS = 5000;

/** The slowest a working loader is taken to write. */
const LOADER_FLOOR_BYTES_PER_SECOND = 8 * 1024 ** 2;

/** Downloads of one version of a file whose size or checksum does not match, before the run fails. */
const COPY_ATTEMPTS = 3;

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
  /**
   * Write a per-file report under `stateDir` and name it in METRIC relative to `runDir`, the
   * folder the extractor runs in. Without it the run writes no report.
   */
  report?: { runDir: string; stateDir: string };
}

export interface FileCopyResult {
  filesCopied: number;
  bytesCopied: number;
  filesChangedAtSource: number;
  /** The report's path, when the run wrote one. */
  reportPath?: string;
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

/** Why a pinned download found another version, or undefined when the failure is another one. */
function changeAtSource(error: unknown): string | undefined {
  if (error instanceof SourceChangedError) return error.reason;
  if (error instanceof DogsledRuntimeError && error.code === 'SFTP_FILE_CHANGED') {
    return 'the SFTP server gives another size or modified time for the file';
  }
  return undefined;
}

/** The size and time an SFTP download must find, from the listing, when it has both. */
function expectedOf(file: ListedFile): ExpectedRemoteFile | undefined {
  const modified =
    file.last_modified === undefined ? Number.NaN : new Date(file.last_modified).getTime();
  if (file.size === undefined || Number.isNaN(modified)) return undefined;
  return { size: file.size, mtimeSeconds: Math.round(modified / 1000) };
}

interface Verified {
  check: CopyCheck;
  sourceChecksum: string | null;
  /** What did not match, in words; undefined when the file passed. */
  mismatch?: string;
}

/**
 * Compares a downloaded file with its listing: the size first, then the source's checksum for the
 * version that was read, when the source gives one.
 */
async function verifyDownload(
  file: ListedFile,
  downloaded: DownloadedFile,
  bytes: number,
  signal: AbortSignal | undefined
): Promise<Verified> {
  const { checksum } = downloaded;
  const verified: Verified = {
    check: checksum?.check ?? (file.size === undefined ? 'none' : 'size'),
    sourceChecksum: checksum ? `${checksum.algorithm}:${checksum.value}` : null,
  };
  if (file.size !== undefined && bytes !== file.size) {
    return {
      ...verified,
      mismatch: `downloaded ${bytes} bytes where the listing gives ${file.size}`,
    };
  }
  if (checksum) {
    const actual = await fileChecksum(downloaded.path, checksum.algorithm, signal);
    if (actual !== checksum.value) {
      return {
        ...verified,
        mismatch:
          `downloaded bytes with ${checksum.algorithm} ${actual} where the source gives ` +
          checksum.value,
      };
    }
  }
  return verified;
}

type CopyOutcome =
  | { status: 'copied'; entry: FileEntry; bytes: number; verified: Verified }
  | { status: 'skipped_changed_at_source'; entry: FileEntry; reason: string };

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
  report,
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

  // A `--limit` preview writes no report and leaves the last one alone: the report describes a
  // run whose state was saved.
  const reportPath =
    report && limit == null
      ? copyReportPath(report.stateDir, integrationName, resource.name)
      : undefined;
  // A run that fails must not leave an earlier run's report where a host would look for its own.
  if (reportPath) await removeCopyReport(reportPath);

  const client = await createFileStorageClient(integration);
  let tempDir: string | undefined;
  let removeAtExit: (() => void) | undefined;
  try {
    // List everything: a client's `maxFiles` counts files from the start of the listing,
    // including ones an earlier run already copied.
    let listed = 0;
    let alreadyCopied = 0;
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
      else alreadyCopied += 1;
    }
    const selected = tracker.select();
    const deferred = tracker.leftUnread;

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
    const outcomes: CopyOutcome[] = [];
    let unpinnedTold = false;

    const stagedBytes = (): number => [...staged.values()].reduce((a, b) => a + b, 0);
    // Until the loader writes a file, the wait is timed from the first FILE sent.
    let firstSentAt: number | undefined;
    // Once the loader has written a file, a slow write is not a missing loader.
    let stallNoticeDue = true;
    const dropDeleted = async (): Promise<void> => {
      for (const tempFile of [...staged.keys()]) {
        if (!(await exists(tempFile))) {
          staged.delete(tempFile);
          stallNoticeDue = false;
        }
      }
      const oldestBytes = staged.values().next().value ?? 0;
      const noticeMs = Math.max(
        STALL_NOTICE_MS,
        (oldestBytes / LOADER_FLOOR_BYTES_PER_SECOND) * 1000
      );
      if (
        stallNoticeDue &&
        firstSentAt !== undefined &&
        staged.size > 0 &&
        Date.now() - firstSentAt > noticeMs
      ) {
        stallNoticeDue = false;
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
    const heldBytes = (): number => downloading + stagedBytes();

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

    const copyOne = async (entry: FileEntry): Promise<void> => {
      const { file } = entry;
      // The name is only for this run: the loader gets the key from the message, and a key can be
      // longer than a file name may be.
      const target = path.join(created, String((sequence += 1)));
      // Every download reads the version the listing named, or fails as a change at the source.
      const expected = sourceType === 'sftp' ? expectedOf(file) : undefined;
      for (let attempt = 1; ; attempt += 1) {
        let downloaded: DownloadedFile | undefined;
        let mismatch: string | undefined;
        try {
          downloaded = await client.download(file, target, {
            signal,
            asStored: true,
            pinVersion: true,
            ...(expected ? { expected } : {}),
          });
        } catch (error) {
          if (error instanceof ContentMismatchError) {
            mismatch = error.reason;
          } else {
            const reason = changeAtSource(error);
            if (reason === undefined) throw error;
            // Never marked copied, so the next run lists the file again and copies what it finds.
            await rm(target, { force: true });
            outcomes.push({ status: 'skipped_changed_at_source', entry, reason });
            await logger.warn(
              `Skipping ${printable(file.uri)}: it changed at the source after it was listed ` +
                `(${reason}). The next run copies the version that it lists.`
            );
            return;
          }
        }
        let bytes = 0;
        let verified: Verified | undefined;
        if (downloaded) {
          bytes = (await stat(downloaded.path)).size;
          if (bytes > maxFileSize) {
            throw new ExtractorDataError(
              `${printable(file.uri)} is ${bytes} bytes, over max_file_size_bytes (${maxFileSize}). ` +
                'Raise limits.max_file_size_bytes, or move the file out of the copied folder.'
            );
          }
          verified = await verifyDownload(file, downloaded, bytes, signal);
          mismatch = verified.mismatch;
        }
        if (mismatch !== undefined || !downloaded || !verified) {
          await rm(target, { force: true });
          if (attempt >= COPY_ATTEMPTS) {
            throw new ExtractorDataError(
              `${printable(file.uri)}: ${mismatch}, in ${COPY_ATTEMPTS} downloads of the ` +
                'same version. The run stops before it sends the file.'
            );
          }
          await logger.warn(
            `${printable(file.uri)}: ${mismatch}. Downloading it again ` +
              `(${attempt + 1} of ${COPY_ATTEMPTS}).`
          );
          continue;
        }
        if (downloaded.pinned === false && !unpinnedTold) {
          unpinnedTold = true;
          await logger.warn(
            `The source gives no size or modified time for an open file, so ${resource.name} ` +
              'cannot pin its downloads to the listed version. It checks their size only.'
          );
        }
        staged.set(downloaded.path, bytes);
        firstSentAt ??= Date.now();
        await emitter.emitFile(
          resource.name,
          pathToFileURL(downloaded.path).href,
          file.path.slice(folder.length),
          bytes,
          { key: file.path, modified: isoTime(file.last_modified) }
        );
        outcomes.push({ status: 'copied', entry, bytes, verified });
        filesCopied += 1;
        bytesCopied += bytes;
        return;
      }
    };

    for (const entry of selected) {
      // A file with no listed size could be as large as a file may be, so it is reserved that much.
      const bytes = entry.file.size ?? maxFileSize;
      await admit(bytes);
      if (failure !== undefined) break;
      downloading += bytes;
      const task: Promise<void> = copyOne(entry)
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
    const changedAtSource = outcomes.length - filesCopied;
    // When every file changed at the source, the pins are more likely wrong than the files.
    if (selected.length > 0 && changedAtSource === selected.length) {
      throw new ExtractorDataError(
        `Every file that ${resource.name} chose to copy (${selected.length}) changed at the ` +
          'source after it was listed, so the run copied nothing. If the files are still being ' +
          'written, run again later. If they are not, the source answers reads in a way that ' +
          'Dogsled cannot pin to the listing; the warnings name each file and the reason.'
      );
    }

    // A file that changed at the source stays unread: the cutoff keeps a retry token for it, or
    // stays behind it, as for any file a run could not read.
    for (const outcome of outcomes) {
      if (outcome.status === 'copied') tracker.read(outcome.entry);
      else tracker.failed(outcome.entry);
    }

    let reportShown: { path: string; omitted: number } | undefined;
    if (report && reportPath) {
      const entries = outcomes.map((outcome): CopyReportEntry => {
        const { file } = outcome.entry;
        const copied = outcome.status === 'copied';
        return {
          source_key: file.path,
          relative_key: file.path.slice(folder.length),
          size: copied ? outcome.bytes : (file.size ?? null),
          source_version: sourceVersion(sourceType, file),
          check: copied ? outcome.verified.check : null,
          source_checksum: copied ? outcome.verified.sourceChecksum : null,
          destination_checksum: null,
          status: outcome.status,
          reason: copied ? null : outcome.reason,
        };
      });
      const { omitted } = await writeCopyReport(reportPath, entries);
      if (omitted > 0) {
        await logger.warn(
          `The copy report of ${resource.name} lists the first ${entries.length - omitted} files ` +
            `by source key and leaves out ${omitted}.`
        );
      }
      reportShown = {
        path: path.relative(report.runDir, reportPath).split(path.sep).join('/'),
        omitted,
      };
    }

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
      // Kept as it was: every listed file this run did not copy, whatever the reason.
      files_skipped: listed - filesCopied,
      files_processed: filesCopied,
      bytes_downloaded: bytesCopied,
      files_selected: selected.length,
      files_deferred: deferred,
      files_already_copied: alreadyCopied,
      files_changed_at_source: changedAtSource,
      ...(reportShown
        ? { copy_report: reportShown.path, copy_report_omitted: reportShown.omitted }
        : {}),
      records_emitted: 0,
    });

    return {
      filesCopied,
      bytesCopied,
      filesChangedAtSource: changedAtSource,
      ...(reportPath && reportShown ? { reportPath } : {}),
    };
  } finally {
    if (removeAtExit) process.removeListener('exit', removeAtExit);
    try {
      await client.close();
    } finally {
      if (tempDir) await rm(tempDir, { recursive: true, force: true });
    }
  }
}
