import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { CursorTypeSchema } from '../../src/framework/core/index.js';
import {
  FILE_STATE_VERSION,
  FileStateTracker,
  comparePositions,
  fileToken,
  parseTokens,
  tokenOf,
  type FileStateOptions,
} from '../../src/runtime/file-state.js';
import { ExtractorStateSchema } from '../../src/schemas/state.js';

import type { ListedFile } from '../../src/framework/core/index.js';
import type { StreamBookmark } from '../../src/runtime/state.js';

// These tests drive the tracker the way the extractors do (classify, offer, select, read or
// fail, next) over listings of up to 105,000 files. The extractor tests cover the wiring.

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 10, 1);
const SCOPE = JSON.stringify(['s3', '', 'landing', '', '', '']);

interface Listing {
  key: string;
  ms: number;
  etag?: string;
  size?: number;
}

const s3File = ({ key, ms, etag, size }: Listing): ListedFile => ({
  path: key,
  uri: `s3://landing/${key}`,
  last_modified: new Date(ms).toISOString(),
  etag: etag ?? `etag-${key}`,
  size: size ?? 10,
});

interface RunOptions {
  previous: StreamBookmark | undefined;
  nowMs: number;
  maxFiles?: number;
  maxTrackedFiles?: number;
  lookbackMs?: number;
  timeBased?: boolean;
  path?: string;
  kind?: FileStateOptions['kind'];
  /** Keys whose read fails this run. */
  failing?: (key: string) => boolean;
  /** Keys over the size limit. */
  tooBig?: (key: string) => boolean;
}

/** One run: what it read, in order, and the state it saves. */
function run(files: ListedFile[], options: RunOptions) {
  const tracker = new FileStateTracker({
    resourceName: 'orders',
    previous: options.previous,
    timeBased: options.timeBased ?? true,
    sourceType: 's3',
    scope: SCOPE,
    path: options.path ?? '**/*.csv',
    kind: options.kind ?? 'rows',
    maxFiles: options.maxFiles ?? 10_000,
    maxTrackedFiles: options.maxTrackedFiles ?? 50_000,
    lookbackMs: options.lookbackMs ?? HOUR,
    runStartMs: options.nowMs,
  });
  for (const file of files) {
    const entry = tracker.classify(file);
    if (entry === undefined) continue;
    if (options.tooBig?.(file.path)) tracker.tooBig(entry);
    else tracker.offer(entry);
  }
  const read: string[] = [];
  for (const entry of tracker.select()) {
    if (options.failing?.(entry.file.path)) {
      tracker.failed(entry);
    } else {
      tracker.read(entry);
      read.push(entry.file.path);
    }
  }
  const leftUnread = tracker.leftUnread;
  const { state, warnings } = tracker.next();
  const saved: StreamBookmark = {
    last_run_at: new Date(options.nowMs).toISOString(),
    record_count: 0,
    ...state,
  };
  return { read, saved, warnings, leftUnread };
}

const tokens = (state: StreamBookmark | undefined): number => (state?.seen?.length ?? 0) / 11;
const retried = (state: StreamBookmark | undefined): number => (state?.retry?.length ?? 0) / 11;
const bytes = (state: StreamBookmark): number => Buffer.byteLength(JSON.stringify(state));

describe('file state: tokens', () => {
  it('gives each version of a file its own 11-character token', () => {
    const file = s3File({ key: 'in/a.csv', ms: T0 });
    const token = tokenOf(file)!;
    expect(token).toMatch(/^[A-Za-z0-9_-]{11}$/);
    expect(token).toBe(fileToken('in/a.csv', `etag-in/a.csv|${new Date(T0).toISOString()}|10`));
    expect(tokenOf({ ...file, etag: 'other' })).not.toBe(token);
    expect(tokenOf({ ...file, path: 'in/b.csv' })).not.toBe(token);
    // GCS: the generation alone, so a metadata change keeps the token.
    const gcs = { ...file, generation: '7', created: file.last_modified as string };
    expect(
      tokenOf({ ...gcs, etag: 'moved', last_modified: new Date(T0 + HOUR).toISOString() })
    ).toBe(tokenOf(gcs));
    // A listing with no version at all, as for Vercel Blob, gives no token: read every run.
    expect(tokenOf({ path: 'blob', uri: 'vercel-blob://blob' })).toBeUndefined();
  });

  it('saves tokens sorted, so the same files give the same text', () => {
    const files = ['c', 'a', 'b'].map((name, index) =>
      s3File({ key: `${name}.csv`, ms: T0 + index })
    );
    const forward = run(files, { previous: undefined, nowMs: T0 + 2 * HOUR });
    const backward = run([...files].reverse(), { previous: undefined, nowMs: T0 + 2 * HOUR });
    expect(forward.saved.seen).toBe(backward.saved.seen);
    expect([...parseTokens(forward.saved.seen)].sort()).toEqual([
      ...parseTokens(forward.saved.seen),
    ]);
  });

  it('accepts only whole base64url tokens in seen and retry', () => {
    const stream = (seen: string) => ({
      streams: {
        'files/orders': {
          last_run_at: '2026-11-01T00:00:00Z',
          record_count: 0,
          file_state: 2,
          seen,
        },
      },
    });
    expect(ExtractorStateSchema.safeParse(stream('AAAAAAAAAAA_-_-_-_-_-_')).success).toBe(true);
    expect(ExtractorStateSchema.safeParse(stream('AAAAAAAAAA')).success).toBe(false);
    expect(ExtractorStateSchema.safeParse(stream('AAAAAAAAAA=')).success).toBe(false);
  });
});

describe('file state: the settled point on S3 and GCS', () => {
  // Test 2.
  it('past the budget, does not read a file dated before the settled point, and warns with the count', () => {
    const files = [1, 2, 3, 4, 5].map((hours) =>
      s3File({ key: `f${hours}.csv`, ms: T0 - hours * HOUR })
    );
    const first = run(files, { previous: undefined, nowMs: T0, maxTrackedFiles: 3 });
    expect(first.read).toHaveLength(5);
    // The third newest file: the three newest keep a token each.
    expect(first.saved.settled).toEqual([new Date(T0 - 3 * HOUR).toISOString(), 'f3.csv']);
    expect(tokens(first.saved)).toBe(3);
    expect(first.saved.settled_count).toBe(2);

    const late = s3File({ key: 'late.csv', ms: T0 - 4.5 * HOUR });
    const second = run([...files, late], {
      previous: first.saved,
      nowMs: T0 + HOUR,
      maxTrackedFiles: 3,
    });
    expect(second.read).toEqual([]);
    expect(second.warnings).toEqual([
      expect.stringMatching(/^Resource orders: at least 1 more files sit before the settled point/),
    ]);
    // A file dated after the settled point is read, however late it arrives.
    const after = s3File({ key: 'after.csv', ms: T0 - 2.5 * HOUR });
    const third = run([...files, late, after], {
      previous: second.saved,
      nowMs: T0 + 2 * HOUR,
      maxTrackedFiles: 3,
    });
    expect(third.read).toEqual(['after.csv']);
    expect(third.warnings).toEqual([]);
  });

  it('does not move the settled point while every token fits', () => {
    const files = Array.from({ length: 20 }, (_, index) =>
      s3File({ key: `f${index}.csv`, ms: T0 - index * HOUR })
    );
    const result = run(files, { previous: undefined, nowMs: T0 + HOUR, maxTrackedFiles: 20 });
    expect(result.saved).not.toHaveProperty('settled');
    expect(tokens(result.saved)).toBe(20);
  });

  // Test 3.
  it('reads a burst of 100,000 files in one second once each, and stays under the budget plus an hour of files', () => {
    const files = Array.from({ length: 100_000 }, (_, index) =>
      s3File({ key: `burst/${String(index).padStart(6, '0')}.csv`, ms: T0 })
    );
    const readCount = new Map<string, number>();
    let previous: StreamBookmark | undefined;
    for (let hour = 0; hour < 12; hour += 1) {
      const nowMs = T0 + 5 * 60_000 + hour * HOUR;
      const result = run(files, { previous, nowMs });
      for (const key of result.read) readCount.set(key, (readCount.get(key) ?? 0) + 1);
      previous = result.saved;
      const inLastHour = T0 >= nowMs - HOUR ? files.length : 0;
      expect(tokens(previous)).toBeLessThanOrEqual(50_000 + inLastHour);
      expect(bytes(previous)).toBeLessThan(600_000);
    }
    expect(readCount.size).toBe(100_000);
    expect([...readCount.values()].every((count) => count === 1)).toBe(true);
    expect(tokens(previous)).toBe(50_000);
    expect(previous?.settled).toEqual([new Date(T0).toISOString(), 'burst/050000.csv']);
  });

  // Test 4.
  it('reads a capped backlog of old files once each, oldest first, with none skipped', () => {
    const times = Array.from(
      { length: 25 },
      (_, index) => T0 - 400 * 24 * HOUR + ((index * 7919) % 25) * HOUR
    );
    const files = times.map((ms, index) => s3File({ key: `old/${index}.csv`, ms }));
    const order: string[] = [];
    let previous: StreamBookmark | undefined;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const result = run(files, {
        previous,
        nowMs: T0 + attempt * HOUR,
        maxFiles: 4,
        maxTrackedFiles: 5,
      });
      order.push(...result.read);
      previous = result.saved;
    }
    const oldestFirst = [...files]
      .sort((a, b) => Date.parse(a.last_modified as string) - Date.parse(b.last_modified as string))
      .map((file) => file.path);
    expect(order).toEqual(oldestFirst);
    expect(tokens(previous)).toBeLessThanOrEqual(5);
  });

  // Test 6a.
  it('past the budget, moves the settled point past a file that always fails and one too big', () => {
    const failing = s3File({ key: 'a-fails.csv', ms: T0 - 30 * HOUR });
    const big = s3File({ key: 'b-big.csv', ms: T0 - 29 * HOUR });
    const files = [failing, big];
    let previous: StreamBookmark | undefined;
    for (let hour = 0; hour < 20; hour += 1) {
      files.push(s3File({ key: `new/${hour}.csv`, ms: T0 + hour * HOUR }));
      const result = run(files, {
        previous,
        nowMs: T0 + (hour + 2) * HOUR,
        maxTrackedFiles: 3,
        failing: (key) => key === failing.path,
        tooBig: (key) => key === big.path,
      });
      previous = result.saved;
      expect(tokens(previous)).toBeLessThanOrEqual(3);
      expect(retried(previous)).toBe(previous.settled === undefined ? 0 : 2);
    }
    expect(Date.parse(previous!.settled![0])).toBeGreaterThan(T0);
    expect(parseTokens(previous!.retry)).toEqual(new Set([tokenOf(failing), tokenOf(big)]));
    expect(bytes(previous!)).toBeLessThan(400);

    // Both are read once they can be, though they sit far before the settled point.
    const fixed = run(files, { previous, nowMs: T0 + 30 * HOUR, maxTrackedFiles: 3 });
    expect(fixed.read.sort()).toEqual([failing.path, big.path]);
    expect(fixed.saved).not.toHaveProperty('retry');
    expect(
      run(files, { previous: fixed.saved, nowMs: T0 + 31 * HOUR, maxTrackedFiles: 3 }).read
    ).toEqual([]);
  });

  it.each([false, true])(
    'saves no retries without a settled point (compaction %s)',
    (timeBased) => {
      const files = Array.from({ length: 10 }, (_, index) =>
        s3File({ key: `big/${index}.csv`, ms: T0 - 20 * HOUR + index })
      );
      const result = run(files, {
        previous: undefined,
        nowMs: T0,
        maxFiles: 2,
        maxTrackedFiles: 2,
        timeBased,
        tooBig: () => true,
      });
      expect(result.read).toEqual([]);
      expect(result.saved.seen).toBe('');
      expect(result.saved).not.toHaveProperty('settled');
      expect(result.saved).not.toHaveProperty('retry');
    }
  );

  it('keeps excess oversized files eligible without growing the retry budget', () => {
    const big = [5, 4, 3].map((hours) =>
      s3File({ key: `big/${hours}.csv`, ms: T0 - hours * HOUR })
    );
    const small = [2, 1].map((hours) =>
      s3File({ key: `small/${hours}.csv`, ms: T0 - hours * HOUR })
    );
    const files = [...big, ...small];
    const options = { nowMs: T0, maxTrackedFiles: 1 };
    const first = run(files, {
      ...options,
      previous: undefined,
      tooBig: (key) => key.startsWith('big/'),
    });
    expect(first.read).toEqual(small.map((file) => file.path));
    expect(parseTokens(first.saved.retry)).toEqual(new Set([tokenOf(big[0]!)!]));
    expect(first.saved.settled).toEqual([big[1]!.last_modified, big[1]!.path]);

    const raised = run(files, { ...options, previous: first.saved });
    expect(raised.read).toEqual(big.map((file) => file.path));
    expect(raised.saved).not.toHaveProperty('retry');
    expect(tokens(raised.saved)).toBe(1);
  });

  it('counts required retries together when a widened path adds older unread files', () => {
    const big = [5, 4].map((hours) =>
      s3File({ key: `in/old/big-${hours}.csv`, ms: T0 - hours * HOUR })
    );
    const small = [3, 2, 1].map((hours) =>
      s3File({ key: `in/old/small-${hours}.csv`, ms: T0 - hours * HOUR })
    );
    const options = {
      nowMs: T0,
      maxTrackedFiles: 2,
      tooBig: (key: string) => key.includes('/big-'),
    };
    const first = run([...big, ...small], {
      ...options,
      previous: undefined,
      path: 'in/old/*.csv',
    });
    expect(retried(first.saved)).toBe(2);

    const newlyMatched = s3File({ key: 'in/new/big-6.csv', ms: T0 - 6 * HOUR });
    const widened = { ...options, previous: first.saved, path: 'in/*/*.csv' };
    expect(() => run([newlyMatched, ...big, ...small], widened)).toThrow(
      'needs more retry tokens for files before its settled point'
    );

    // Only the files still listed consume the retry budget.
    const pruned = run([newlyMatched, big[1]!, ...small], widened);
    expect(parseTokens(pruned.saved.retry)).toEqual(
      new Set([tokenOf(newlyMatched)!, tokenOf(big[1]!)!])
    );
  });

  // Test 11.
  it('with more than twice the cap in candidates, keeps the settled point at or before the first unread one', () => {
    // Five recent files already read, then fourteen late ones dated older, listed in an order
    // that makes the in-memory trim drop the fourth oldest.
    const recent = Array.from({ length: 5 }, (_, index) =>
      s3File({ key: `new/${index}.csv`, ms: T0 - (10 + index) * HOUR })
    );
    let previous = run(recent, { previous: undefined, nowMs: T0, maxTrackedFiles: 50 }).saved;
    const lateTimes = [3, 20, 19, 18, 17, 16, 15, 4, 14, 13, 12, 2, 11, 1];
    const late = lateTimes.map((day) =>
      s3File({ key: `late/${day}.csv`, ms: T0 - day * 24 * HOUR })
    );
    const files = [...late, ...recent];
    const reads: string[] = [];
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const result = run(files, {
        previous,
        nowMs: T0 + attempt * HOUR,
        maxFiles: 3,
        maxTrackedFiles: 2,
      });
      reads.push(...result.read);
      previous = result.saved;
      const unread = late.filter((file) => !reads.includes(file.path));
      if (unread.length > 0 && previous.settled) {
        const firstUnread = Math.min(
          ...unread.map((file) => Date.parse(file.last_modified as string))
        );
        expect(Date.parse(previous.settled[0])).toBeLessThanOrEqual(firstUnread);
      }
    }
    expect(reads.sort()).toEqual(late.map((file) => file.path).sort());
    expect(new Set(reads).size).toBe(reads.length);
  });

  // Test 14.
  it('keeps the settled point lookback_seconds behind the run, when the store clock runs ahead', () => {
    const ahead = Array.from({ length: 5 }, (_, index) =>
      s3File({ key: `ahead/${index}.csv`, ms: T0 + 24 * HOUR + index })
    );
    const first = run(ahead, { previous: undefined, nowMs: T0, maxTrackedFiles: 1 });
    expect(first.saved.settled).toEqual([new Date(T0 - HOUR).toISOString(), '']);
    // A file the runner's clock calls recent is read on the next run.
    const arrived = s3File({ key: 'now.csv', ms: T0 - HOUR / 2 });
    expect(
      run([...ahead, arrived], { previous: first.saved, nowMs: T0 + HOUR, maxTrackedFiles: 1 }).read
    ).toEqual(['now.csv']);
  });

  it('never moves the settled point back', () => {
    const files = [1, 2, 3].map((hours) =>
      s3File({ key: `f${hours}.csv`, ms: T0 - hours * 24 * HOUR })
    );
    const first = run(files, { previous: undefined, nowMs: T0, maxTrackedFiles: 1 });
    const settled = first.saved.settled;
    expect(settled).toEqual([new Date(T0 - 24 * HOUR).toISOString(), 'f1.csv']);
    // A longer lookback puts the bound before the old settled point, over the budget.
    const newer = s3File({ key: 'f0.csv', ms: T0 - 2 * HOUR });
    const second = run([...files, newer], {
      previous: first.saved,
      nowMs: T0,
      maxTrackedFiles: 1,
      lookbackMs: 1000 * HOUR,
    });
    expect(second.read).toEqual(['f0.csv']);
    expect(second.saved.settled).toEqual(settled);
  });
});

describe('file state: upgrade from an old copy watermark', () => {
  it('sums up the old files it keeps no token for, so none is read again', () => {
    // Exactly twice the budget, all before the old cut-off: the run drops the older half from
    // memory as it lists.
    const files = Array.from({ length: 8 }, (_, index) =>
      s3File({ key: `in/${index}.csv`, ms: T0 - (20 - index) * HOUR })
    );
    const previous: StreamBookmark = {
      last_run_at: new Date(T0 - HOUR).toISOString(),
      record_count: 0,
      scope: SCOPE,
      watermark: new Date(T0 - 2 * HOUR).toISOString(),
      recent: {},
    };
    const options = { nowMs: T0, maxTrackedFiles: 4, kind: 'copy' as const };
    const first = run(files, { previous, ...options });
    expect(first.read).toEqual([]);
    expect(tokens(first.saved)).toBe(4);
    expect(first.saved.settled).toEqual([new Date(T0 - 16 * HOUR).toISOString(), 'in/4.csv']);
    expect(first.saved.settled_count).toBe(4);
    expect(run(files, { previous: first.saved, ...options }).read).toEqual([]);
  });
});

describe('file state: upgrade from the per-file map', () => {
  // Test 7.
  it('reads every file missing from an old map of 30,000, none of the 30,000 again, and saves under 400 KB', () => {
    const mapped = Array.from({ length: 30_000 }, (_, index) =>
      s3File({ key: `in/mapped-${index}.csv`, ms: T0 - 30 * 24 * HOUR + index * 60_000 })
    );
    // Old files the old listing never reached, so the map does not have them.
    const missing = Array.from({ length: 5_000 }, (_, index) =>
      s3File({ key: `in/missing-${index}.csv`, ms: T0 - 400 * 24 * HOUR + index * 60_000 })
    );
    const files = [...mapped, ...missing];
    const previous: StreamBookmark = {
      last_run_at: new Date(T0 - HOUR).toISOString(),
      record_count: 0,
      files: Object.fromEntries(
        mapped.map((file) => [
          file.uri,
          { last_modified: file.last_modified as string, etag: file.etag, size: file.size },
        ])
      ),
    };
    const reads: string[] = [];
    let state = previous;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const result = run(files, { previous: state, nowMs: T0 + attempt * HOUR, maxFiles: 1_000 });
      reads.push(...result.read);
      if (attempt === 0) {
        expect(result.saved.file_state).toBe(FILE_STATE_VERSION);
        expect(result.saved).not.toHaveProperty('files');
        expect(bytes(result.saved)).toBeLessThan(400_000);
        expect(ExtractorStateSchema.safeParse({ streams: { s: result.saved } }).success).toBe(true);
      }
      state = result.saved;
    }
    expect(reads.sort()).toEqual(missing.map((file) => file.path).sort());
    expect(bytes(state)).toBeLessThan(400_000);
  });

  it('treats a changed file in the old map as unread', () => {
    const file = s3File({ key: 'in/a.csv', ms: T0 - HOUR });
    const previous: StreamBookmark = {
      last_run_at: new Date(T0 - HOUR).toISOString(),
      record_count: 0,
      files: {
        [file.uri]: { last_modified: file.last_modified as string, etag: 'older', size: file.size },
      },
    };
    expect(run([file], { previous, nowMs: T0 }).read).toEqual(['in/a.csv']);
  });
});

describe('file state: invariants over many runs', () => {
  it('reads each file version once and skips none, with arrivals, failures, the cap, the trim and deletes', () => {
    // mulberry32, so every run of the test sees the same history.
    let seed = 7;
    const random = (): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
      return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
    };
    const store = new Map<string, Listing>();
    const readVersions = new Map<string, number>();
    const permanent = new Set<string>();
    let previous: StreamBookmark | undefined;
    let next = 0;
    const ACTIVE_RUNS = 120;
    // Runs every 20 minutes. After the active runs, quiet runs read the backlog until one reads
    // nothing.
    for (let index = 0, quiet = false; index < 1_000 && !quiet; index += 1) {
      const nowMs = T0 + index * 20 * 60_000;
      if (index < ACTIVE_RUNS) {
        // New files are dated up to half a lookback before they appear, in any key order.
        for (let count = Math.floor(random() * 9); count > 0; count -= 1) {
          const key = `in/${Math.floor(random() * 1e6)}-${(next += 1)}.csv`;
          store.set(key, { key, ms: nowMs - Math.floor((random() * HOUR) / 2) });
          // Files that always fail count toward the cap on every run, so keep fewer than it.
          if (permanent.size < 3 && random() < 0.03) permanent.add(key);
        }
        // Overwrites get a new version and time; some files are deleted.
        for (const listing of [...store.values()]) {
          const roll = random();
          if (roll < 0.01) {
            store.delete(listing.key);
          } else if (roll < 0.02) {
            store.set(listing.key, { ...listing, ms: nowMs, etag: `v${index}` });
          }
        }
      }
      const files = [...store.values()].map(s3File);
      const result = run(files, {
        previous,
        nowMs,
        maxFiles: 5,
        maxTrackedFiles: 8,
        failing: (key) => permanent.has(key) || (index < ACTIVE_RUNS && random() < 0.1),
      });
      for (const key of result.read) {
        const version = tokenOf(s3File(store.get(key)!))!;
        readVersions.set(version, (readVersions.get(version) ?? 0) + 1);
      }
      previous = result.saved;
      expect(ExtractorStateSchema.safeParse({ streams: { s: previous } }).success).toBe(true);
      // After every run, a version not yet read sits at or after the settled point, or waits
      // in retry: no run can skip it.
      const settled = previous.settled;
      const waiting = parseTokens(previous.retry);
      for (const listing of store.values()) {
        const token = tokenOf(s3File(listing))!;
        if (readVersions.has(token) || waiting.has(token) || settled === undefined) continue;
        const position = { ms: listing.ms, key: listing.key };
        expect(
          comparePositions(position, { ms: Date.parse(settled[0]), key: settled[1] })
        ).toBeGreaterThanOrEqual(0);
      }
      quiet = index >= ACTIVE_RUNS && result.read.length === 0;
    }
    // Never read twice.
    expect([...readVersions.values()].every((count) => count === 1)).toBe(true);
    // Never skipped: every listed version was read, or waits in retry because it always fails.
    const retry = parseTokens(previous?.retry);
    for (const listing of store.values()) {
      const token = tokenOf(s3File(listing))!;
      if (permanent.has(listing.key)) expect(retry.has(token)).toBe(true);
      else expect(readVersions.has(token)).toBe(true);
    }
    // Bounded once the backlog is gone: the budget, plus files from the last lookback.
    expect(tokens(previous)).toBeLessThanOrEqual(8);
    expect(previous?.settled).toBeDefined();
  });
});

describe('file state: SFTP and local folders', () => {
  it('keeps no settled point and reads a file of any age', () => {
    const files = [s3File({ key: 'a.csv', ms: T0 - 2 * 365 * 24 * HOUR })];
    const result = run(files, {
      previous: undefined,
      nowMs: T0,
      timeBased: false,
      maxTrackedFiles: 1,
    });
    expect(result.read).toEqual(['a.csv']);
    expect(result.saved).not.toHaveProperty('settled');
  });
});

describe('file state: rollback', () => {
  // Test 15. The stream schema of the release before version 2, as it was.
  const OldStreamStateSchema = z
    .object({
      cursor_field: z.string().optional(),
      cursor_type: CursorTypeSchema.optional(),
      cursor_value: z.string().optional(),
      last_run_at: z.string(),
      record_count: z.number(),
      scope: z.string().optional(),
      watermark: z.string().optional(),
      recent: z.record(z.string(), z.string()).optional(),
      files: z
        .record(
          z.string(),
          z
            .object({
              last_modified: z.string().optional(),
              etag: z.string().optional(),
              size: z.number().optional(),
              document_version_id: z.string().optional(),
            })
            .strict()
        )
        .optional(),
    })
    .strict();

  it('is refused by the schema of the release before, so an older Dogsled fails instead of reading every file again', () => {
    const saved = run([s3File({ key: 'a.csv', ms: T0 - 2 * HOUR })], {
      previous: undefined,
      nowMs: T0,
    }).saved;
    expect(saved.file_state).toBe(2);
    const old = OldStreamStateSchema.safeParse(saved);
    expect(old.success).toBe(false);
    expect(JSON.stringify(old.error?.issues)).toContain('file_state');
  });
});
