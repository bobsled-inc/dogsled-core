import { createHash } from 'node:crypto';

import type { ListedFile } from '../framework/core/index.js';
import type { IntegrationSpec } from '../types/index.js';
import { globToRegExp } from './clients/path-glob.js';
import { ExtractorDataError } from './errors.js';
import type { StreamBookmark } from './state.js';

/**
 * Which files a file Resource has read, kept small as its path grows.
 *
 * A file's position is its time and key. On S3 and GCS, where the server sets file times, one
 * `settled` position sums up the older files: every listed file before it was read, or waits in
 * `retry`. Files at or after it that were read keep an 11-character token each in `seen`. The
 * settled point advances only when needed to limit `seen` to `limits.max_tracked_files` tokens.
 * It stays behind the lookback and any unread file without a retry token. It never moves back.
 * S3 and GCS copies use compaction; structured and document Resources opt in.
 * Without a settled point, `seen` holds a token for each read file still listed.
 */

/** The `file_state` of the saved state this module writes. Older versions of Dogsled refuse it. */
export const FILE_STATE_VERSION = 2;

const TOKEN_LENGTH = 11;

/** A file's place in time order. S3 lists whole seconds, so the key breaks ties. */
export interface FilePosition {
  /** Milliseconds; infinite when the store gives no usable time, so the file is never settled. */
  readonly ms: number;
  readonly key: string;
}

/** When this version of a file was written, if the store says (GCS); else its modified time. */
export const fileTime = (file: ListedFile): string | Date | undefined =>
  file.created ?? file.last_modified;

export function positionOf(file: ListedFile): FilePosition {
  const stamp = fileTime(file);
  const ms = stamp === undefined ? Number.NaN : new Date(stamp).getTime();
  return { ms: Number.isNaN(ms) ? Number.POSITIVE_INFINITY : ms, key: file.path };
}

export function comparePositions(a: FilePosition, b: FilePosition): number {
  if (a.ms !== b.ms) return a.ms < b.ms ? -1 : 1;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

const isoTime = (time: string | Date | undefined): string | undefined =>
  time instanceof Date ? time.toISOString() : time;

/**
 * A file's version: the GCS generation, else its ETag, modified time and size, which is the rule
 * for a changed file. A GCS storage class change keeps the generation. Undefined when the listing
 * gives none of them, as for Vercel Blob: such a file is read on every run.
 */
export function versionOf(file: ListedFile): string | undefined {
  if (file.generation !== undefined) return file.generation;
  const modified = isoTime(file.last_modified);
  if (file.etag === undefined && modified === undefined && file.size === undefined) {
    return undefined;
  }
  return `${file.etag ?? ''}|${modified ?? ''}|${file.size ?? ''}`;
}

/** The first 8 bytes of SHA-256 of the key and version, as 11 base64url characters. */
export function fileToken(key: string, version: string): string {
  return createHash('sha256')
    .update(`${key}\0${version}`)
    .digest()
    .subarray(0, 8)
    .toString('base64url');
}

/** The token of a listed file, or undefined when its listing gives no version. */
export function tokenOf(file: ListedFile): string | undefined {
  const version = versionOf(file);
  return version === undefined ? undefined : fileToken(file.path, version);
}

export function parseTokens(value: string | undefined): Set<string> {
  const tokens = new Set<string>();
  for (let start = 0; start + TOKEN_LENGTH <= (value?.length ?? 0); start += TOKEN_LENGTH) {
    tokens.add(value!.slice(start, start + TOKEN_LENGTH));
  }
  return tokens;
}

/** Sorted, so the same files always give the same text. */
export const formatTokens = (tokens: Iterable<string>): string => [...tokens].sort().join('');

/**
 * Where a file Resource reads from: the source type, endpoint, bucket, host, port and base
 * folder. A change starts its state over. A copy adds its path, since it names each file by it.
 */
export function fileScope(sourceType: string, integration: IntegrationSpec, path?: string): string {
  const connection = (integration as { connection?: Record<string, unknown> }).connection;
  return JSON.stringify([
    sourceType,
    ...['endpoint', 'bucket', 'host', 'port', 'base_directory'].map((name) =>
      String(connection?.[name] ?? '')
    ),
    ...(path === undefined ? [] : [path]),
  ]);
}

/** Today's rule for a changed file, kept to read state written before version 2. */
export function shouldProcessFile(
  file: ListedFile,
  existing: { last_modified?: string; etag?: string; size?: number } | undefined
): boolean {
  if (!existing) return true;
  return (
    existing.last_modified !== isoTime(file.last_modified) ||
    existing.etag !== file.etag ||
    existing.size !== file.size
  );
}

export type FileStreamState = Pick<
  StreamBookmark,
  'file_state' | 'scope' | 'path' | 'settled' | 'settled_count' | 'seen' | 'retry'
>;

export interface FileStateOptions {
  resourceName: string;
  /** The saved state of the stream, or undefined to start over. */
  previous: StreamBookmark | undefined;
  /** Whether this Resource may compact old state into a settled point. */
  timeBased: boolean;
  sourceType: string;
  scope: string;
  path: string;
  /**
   * `rows` for structured and document Resources: after a `source.path` edit, a file before the
   * settled point counts as read only if it matched the stored path. A copy keeps its path in its
   * scope and starts over instead.
   */
  kind: 'rows' | 'copy';
  /** Files a run may try to read. */
  maxFiles: number;
  /** Tokens to keep before the settled point moves (`limits.max_tracked_files`). */
  maxTrackedFiles: number;
  /** How far behind the run's start the settled point stays at least. */
  lookbackMs: number;
  /** The run's clock when it starts listing. */
  runStartMs: number;
}

/** A listed file this run may read. */
export interface FileEntry {
  readonly file: ListedFile;
  readonly position: FilePosition;
  /** Undefined when the listing gives no version: the file is read on every run. */
  readonly token: string | undefined;
  /**
   * Waits in `retry` if this run does not read it, instead of holding the settled point back:
   * it failed before, or a widened path matches it before the settled point.
   */
  readonly keepInRetry: boolean;
}

interface Tracked {
  readonly position: FilePosition;
  readonly token: string;
}

const sortTracked = <T extends { position: FilePosition }>(items: T[]): T[] =>
  items.sort((a, b) => comparePositions(a.position, b.position));

const minPosition = (a: FilePosition | undefined, b: FilePosition): FilePosition =>
  a === undefined || comparePositions(b, a) < 0 ? b : a;

/**
 * Tracks one run of a file Resource: sorts each listed file into done or candidate, takes the
 * candidates oldest first up to the cap, and works out the state to save.
 */
export class FileStateTracker {
  private readonly seen: Set<string> = new Set();
  private readonly retry: Set<string> = new Set();
  private readonly settled: FilePosition | undefined;
  private readonly settledCount: number | undefined;
  private readonly bound: FilePosition | undefined;
  /** State written before version 2: the rule that says a file was read. */
  private readonly readBefore: ((file: ListedFile, position: FilePosition) => boolean) | undefined;
  /** Old copy state on S3 and GCS: every candidate sits at or after this. */
  private readonly lowFloor: FilePosition | undefined;
  /** False after a `source.path` edit: a file before `settled` must have matched the old path. */
  private readonly matchedBefore: (file: ListedFile) => boolean;
  private readonly samePath: boolean;

  /** Listed files before the old settled point. */
  private countBefore = 0;
  /** Read files at or after the old settled point. */
  private readonly kept: Tracked[] = [];
  /** Read files before `lowFloor`, newest `maxTrackedFiles` only, and a count of the rest. */
  private low: Tracked[] = [];
  private lowDropped = 0;
  private candidates: FileEntry[] = [];
  /** Required exceptions before the old cutoff and provisional ones it could advance past. */
  private readonly requiredRetries: Tracked[] = [];
  private readonly pendingRetries: Tracked[] = [];
  private hasNewRequiredRetries = false;
  /** The oldest candidate this run did not read that holds the settled point back. */
  private oldestUnread: FilePosition | undefined;
  private unreadCount = 0;
  private selected: FileEntry[] = [];
  private readonly outcomes = new Map<FileEntry, 'read' | 'failed'>();

  constructor(private readonly options: FileStateOptions) {
    const { previous, timeBased, sourceType, scope, kind, lookbackMs, runStartMs } = options;
    this.bound = timeBased ? { ms: runStartMs - lookbackMs, key: '' } : undefined;
    let storedPath = options.path;
    if (previous?.file_state === FILE_STATE_VERSION) {
      if (previous.scope === scope) {
        this.seen = parseTokens(previous.seen);
        if (timeBased) this.retry = parseTokens(previous.retry);
        storedPath = previous.path ?? options.path;
        if (timeBased && previous.settled !== undefined) {
          this.settled = { ms: Date.parse(previous.settled[0]), key: previous.settled[1] };
          this.settledCount = previous.settled_count;
        }
      }
    } else if (previous !== undefined) {
      // The first run on older state keeps its meaning: a file it does not list is unread.
      if (kind === 'rows' || previous.scope === scope) {
        const files = new Map(Object.entries(previous.files ?? {}));
        if (kind === 'copy' && timeBased && previous.watermark !== undefined) {
          const cutoff = Date.parse(previous.watermark) - lookbackMs;
          const recent = new Map(Object.entries(previous.recent ?? {}));
          this.readBefore = (file, position) =>
            position.ms < cutoff || recent.get(file.path) === (file.generation ?? file.etag ?? '');
          this.lowFloor = minPosition(this.bound, { ms: cutoff, key: '' });
        } else if (files.size > 0) {
          this.readBefore = (file) => !shouldProcessFile(file, files.get(file.uri));
        }
      }
    }
    this.samePath = kind === 'copy' || storedPath === options.path;
    this.matchedBefore =
      this.samePath || this.settled === undefined
        ? () => true
        : pathMatcher(storedPath, sourceType);
  }

  /** Sorts a listed file: undefined when it was read, else an entry for the run to offer. */
  classify(file: ListedFile): FileEntry | undefined {
    const position = positionOf(file);
    const token = tokenOf(file);
    const beforeSettled =
      this.settled !== undefined && comparePositions(position, this.settled) < 0;
    if (beforeSettled) this.countBefore += 1;
    // `retry` comes first: a file that failed may sit before the settled point.
    if (token !== undefined && this.retry.has(token)) {
      return { file, position, token, keepInRetry: true };
    }
    if (
      token !== undefined &&
      (this.seen.has(token) || this.readBefore?.(file, position) === true)
    ) {
      this.keep({ position, token });
      return undefined;
    }
    if (beforeSettled && token !== undefined) {
      if (this.matchedBefore(file)) return undefined;
      return { file, position, token, keepInRetry: true };
    }
    return { file, position, token, keepInRetry: false };
  }

  /** Adds a candidate. At most twice the cap stay in memory, oldest first. */
  offer(entry: FileEntry): void {
    this.candidates.push(entry);
    if (this.candidates.length >= 2 * this.options.maxFiles) this.trim(this.options.maxFiles);
  }

  /** A candidate over the size limit stays eligible without counting toward the file cap. */
  tooBig(entry: FileEntry): void {
    this.deferUnread(entry);
  }

  /** The candidates to try, oldest first, at most the cap. */
  select(): readonly FileEntry[] {
    this.trim(this.options.maxFiles);
    this.selected = this.candidates;
    this.candidates = [];
    return this.selected;
  }

  /** Candidates left for a later run by the cap. */
  get leftUnread(): number {
    return this.unreadCount;
  }

  read(entry: FileEntry): void {
    this.outcomes.set(entry, 'read');
  }

  /** A file that failed to read remains eligible for a later run. */
  failed(entry: FileEntry): void {
    this.outcomes.set(entry, 'failed');
  }

  /** The state to save, and any warnings for the run to log. */
  next(): { state: FileStreamState; warnings: string[] } {
    for (const entry of this.selected) {
      const outcome = this.outcomes.get(entry);
      if (outcome === undefined) this.leaveUnread(entry);
      else if (outcome === 'failed') this.deferUnread(entry);
      else if (entry.token !== undefined) {
        this.keep({ position: entry.position, token: entry.token });
      }
    }
    this.selected = [];

    const retries = this.retriesToKeep();
    const read = sortTracked([...this.low, ...this.kept]);
    const settled = this.nextSettled(read);
    const seen =
      settled === undefined ? read : read.filter((item) => this.atOrAfter(item, settled));
    const state: FileStreamState = {
      file_state: FILE_STATE_VERSION,
      scope: this.options.scope,
      path: this.options.path,
    };
    if (settled !== undefined) {
      state.settled = [new Date(settled.ms).toISOString(), settled.key];
      state.settled_count = this.countSettled(read, retries, settled);
      const retry = new Set(
        retries.filter((item) => !this.atOrAfter(item, settled)).map((item) => item.token)
      );
      if (retry.size > 0) state.retry = formatTokens(retry);
    }
    state.seen = formatTokens(new Set(seen.map((item) => item.token)));
    return { state, warnings: this.warnings(seen.length) };
  }

  private keep(item: Tracked): void {
    // Covered by the settled point, which never moves back.
    if (this.settled !== undefined && comparePositions(item.position, this.settled) < 0) return;
    if (this.lowFloor === undefined || comparePositions(item.position, this.lowFloor) >= 0) {
      this.kept.push(item);
      return;
    }
    // Older than every candidate, so only the newest `maxTrackedFiles` can stay after `settled`.
    this.low.push(item);
    const limit = this.options.maxTrackedFiles;
    if (this.low.length >= 2 * limit) {
      sortTracked(this.low);
      this.lowDropped += this.low.length - limit;
      this.low = this.low.slice(-limit);
    }
  }

  private trim(size: number): void {
    sortTracked(this.candidates);
    for (const entry of this.candidates.splice(size)) this.leaveUnread(entry);
  }

  private leaveUnread(entry: FileEntry): void {
    this.unreadCount += 1;
    if (entry.keepInRetry) this.deferUnread(entry);
    else this.oldestUnread = minPosition(this.oldestUnread, entry.position);
  }

  /** Keep exceptions only where a cutoff could hide the file. */
  private deferUnread({ position, token }: FileEntry): void {
    if (this.bound === undefined || token === undefined) return;
    const alreadySettled =
      this.settled !== undefined && comparePositions(position, this.settled) < 0;
    if (alreadySettled) {
      // A widened path can expose unread files behind a cutoff that cannot move back.
      // Preserve existing exceptions even if the configured budget was lowered.
      this.hasNewRequiredRetries ||= !this.retry.has(token);
      if (
        this.hasNewRequiredRetries &&
        this.requiredRetries.length >= this.options.maxTrackedFiles
      ) {
        throw new ExtractorDataError(
          `Resource ${this.options.resourceName} needs more retry tokens for files before its settled point. ` +
            'Raise limits.max_tracked_files or disable replication.cursor.compact_state.'
        );
      }
      this.requiredRetries.push({ position, token });
      return;
    }
    if (comparePositions(position, this.bound) >= 0) return;
    if (this.pendingRetries.length >= this.options.maxTrackedFiles) {
      this.oldestUnread = minPosition(this.oldestUnread, position);
      return;
    }
    this.pendingRetries.push({ position, token });
  }

  private retriesToKeep(): Tracked[] {
    const available = Math.max(0, this.options.maxTrackedFiles - this.requiredRetries.length);
    if (this.pendingRetries.length > available) {
      sortTracked(this.pendingRetries);
      this.oldestUnread = minPosition(this.oldestUnread, this.pendingRetries[available]!.position);
      this.pendingRetries.length = available;
    }
    return this.requiredRetries.concat(this.pendingRetries);
  }

  private nextSettled(read: Tracked[]): FilePosition | undefined {
    const { maxTrackedFiles } = this.options;
    if (this.bound === undefined || read.length + this.lowDropped <= maxTrackedFiles) {
      return this.settled;
    }
    // Keep the newest `maxTrackedFiles` tokens, but stay behind the lookback and every candidate
    // this run left unread, and never move back.
    let next = read[read.length - maxTrackedFiles]!.position;
    next = comparePositions(this.bound, next) < 0 ? this.bound : next;
    if (this.oldestUnread !== undefined && comparePositions(this.oldestUnread, next) < 0) {
      next = this.oldestUnread;
    }
    return this.settled !== undefined && comparePositions(next, this.settled) <= 0
      ? this.settled
      : next;
  }

  private atOrAfter(item: { position: FilePosition }, settled: FilePosition): boolean {
    return comparePositions(item.position, settled) >= 0;
  }

  /** Listed files before the new settled point: those before the old one, and the ones it passed. */
  private countSettled(read: Tracked[], retries: Tracked[], settled: FilePosition): number {
    const passed = (item: Tracked): boolean =>
      !this.atOrAfter(item, settled) &&
      (this.settled === undefined || this.atOrAfter(item, this.settled));
    return (
      this.countBefore +
      this.lowDropped +
      read.filter(passed).length +
      retries.filter(passed).length
    );
  }

  private warnings(tokens: number): string[] {
    const { resourceName, maxTrackedFiles } = this.options;
    const warnings: string[] = [];
    if (
      this.settled !== undefined &&
      this.settledCount !== undefined &&
      this.samePath &&
      this.countBefore > this.settledCount
    ) {
      warnings.push(
        `Resource ${resourceName}: at least ${this.countBefore - this.settledCount} more files sit ` +
          `before the settled point (${new Date(this.settled.ms).toISOString()}) than at the last ` +
          'run. A full refresh can recover files that arrived behind the cutoff. Raising ' +
          'limits.max_tracked_files only slows future compaction.'
      );
    }
    if (this.bound === undefined && tokens > maxTrackedFiles) {
      warnings.push(
        `Resource ${resourceName} remembers ${tokens} files, more than limits.max_tracked_files ` +
          `(${maxTrackedFiles}). This resource tracks each file it has read that is still in ` +
          'source.path. Move processed files out of the path to reduce saved state.'
      );
    }
    return warnings;
  }
}

/** Whether a file matched the path a state was written for. Unknown patterns match nothing. */
function pathMatcher(storedPath: string, sourceType: string): (file: ListedFile) => boolean {
  try {
    const dialect = sourceType === 'gcs' ? 'gcs' : 'dogsled';
    const matcher = globToRegExp(storedPath, 'stored source.path', dialect);
    return (file) => matcher.test(file.path);
  } catch {
    return () => false;
  }
}
