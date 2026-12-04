import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runDatabaseLoader, runFileLoader } from '../../../src/commands/run.js';
import { parseStagedDeadline, resolveStagedRunOptions } from '../../../src/commands/run-options.js';
import { discardStagedLoad, publishStagedLoad } from '../../../src/commands/staged-commands.js';
import {
  DEFAULT_STAGED_DISK_RESERVE_BYTES,
  readStagedManifest,
} from '../../../src/runtime/staged/manifest.js';
import {
  formatBytes,
  PUBLISH_REQUEST_TIMEOUT_MS,
  PUBLISH_WAIT_MIN_MS,
  PUBLISH_WAIT_NO_DEADLINE_MS,
  publishJobWaitMs,
  publishRequestTimeoutMs,
  STAGING_DISK_FULL,
} from '../../../src/runtime/staged/limits.js';
import { StagingWarehouse } from '../../helpers/staging-warehouse.js';
import { BufferingWritable } from '../../helpers/stream.js';

import type { FileDestination } from '../../../src/runtime/destinations/types.js';
import type { DatabaseDestConfig } from '../../../src/commands/run-database-destination.js';
import type { FileDestConfig } from '../../../src/schemas/config.js';

const at = '2026-11-30T00:00:00.000Z';
const line = (message: Record<string, unknown>) => `${JSON.stringify({ _v: 1, ...message })}\n`;
const schema = (stream: string, load_strategy = 'append', keys: string[] = []) =>
  line({
    type: 'SCHEMA',
    stream,
    schema: {
      columns: [
        { name: 'id', type: 'integer' },
        { name: 'doc', type: 'string' },
      ],
    },
    key_properties: keys,
    load_strategy,
  });
const record = (stream: string, id: number, doc = 'a') =>
  line({ type: 'RECORD', stream, record: { id, doc }, time_extracted: at });
const records = (stream: string, count: number, doc = 'a', first = 0) =>
  Array.from({ length: count }, (_, index) => record(stream, first + index, doc));
const state = (stream: string) => line({ type: 'STATE', stream, value: { record_count: 1 } });

let tempDir: string;
let stagedDir: string;

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'loader-staged-run-'));
  stagedDir = path.join(tempDir, 'staged');
  await fs.mkdir(stagedDir, { mode: 0o700 });
});
afterEach(async () => {
  await fs.rm(tempDir, { recursive: true, force: true });
});

const staged = (overrides: { attempt?: string; diskReserveBytes?: number } = {}) => ({
  dir: stagedDir,
  attempt: overrides.attempt ?? 'attempt-1',
  diskReserveBytes: overrides.diskReserveBytes ?? DEFAULT_STAGED_DISK_RESERVE_BYTES,
});
/** Plenty of free disk, so a staged file load does not depend on the disk of the machine. */
const roomyDisk = async (): Promise<number> => Number.MAX_SAFE_INTEGER;

async function tree(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await fs.readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    out[path.relative(root, file)] = createHash('sha256')
      .update(await fs.readFile(file))
      .digest('hex');
  }
  return out;
}

describe('the staged disk reserve flag', () => {
  it('takes the byte count a pipeline sends, and the default without it', () => {
    expect(
      resolveStagedRunOptions({ stagedDir: stagedDir, stagedDiskReserve: '4000000000B' })
        ?.diskReserveBytes
    ).toBe(4_000_000_000);
    expect(resolveStagedRunOptions({ stagedDir: stagedDir })?.diskReserveBytes).toBe(
      DEFAULT_STAGED_DISK_RESERVE_BYTES
    );
  });
});

describe('the request timeout of a publish', () => {
  const now = new Date('2026-12-01T12:00:00.000Z');
  const inMinutes = (minutes: number) => new Date(now.getTime() + minutes * 60_000);

  it('waits ten minutes for a reply when no deadline bounds it', () => {
    expect(PUBLISH_REQUEST_TIMEOUT_MS).toBe(600_000);
    expect(publishRequestTimeoutMs(undefined, now)).toBe(600_000);
  });

  it('keeps ten minutes of the time to the deadline for completion, and waits at least a minute', () => {
    expect(publishRequestTimeoutMs(inMinutes(120), now)).toBe(600_000);
    expect(publishRequestTimeoutMs(inMinutes(15), now)).toBe(300_000);
    expect(publishRequestTimeoutMs(inMinutes(5), now)).toBe(60_000);
    expect(publishRequestTimeoutMs(inMinutes(-5), now)).toBe(60_000);
  });

  it('reads --staged-deadline as an ISO time, or refuses it', () => {
    expect(parseStagedDeadline(undefined)).toBeUndefined();
    expect(parseStagedDeadline('2026-12-01T12:00:00.000Z')).toEqual(now);
    expect(() => parseStagedDeadline('soon')).toThrow(
      '--staged-deadline must be an ISO 8601 time.'
    );
  });
});

describe('staged file loads', () => {
  const localConfig = (outputDir: string, format: 'parquet' | 'jsonl' | 'csv') =>
    ({
      dest: 'local',
      format,
      outputDir,
      bufferSize: 3,
      logFormat: 'text',
    }) as const satisfies FileDestConfig;
  const input = () =>
    Readable.from([
      schema('orders'),
      ...records('orders', 7),
      state('orders'),
      schema('items'),
      ...records('items', 4, 'b'),
      state('items'),
    ]);

  for (const format of ['parquet', 'jsonl', 'csv'] as const) {
    it(`publishes the same files and bytes as a load without staged mode (${format})`, async () => {
      const direct = path.join(tempDir, 'direct');
      const later = path.join(tempDir, 'later');
      await runFileLoader(localConfig(direct, format), {
        input: input(),
        stdout: new BufferingWritable(),
        stderr: new BufferingWritable(),
      });
      await runFileLoader(localConfig(later, format), {
        input: input(),
        stdout: new BufferingWritable(),
        stderr: new BufferingWritable(),
        staged: staged(),
        freeDiskBytes: roomyDisk,
      });
      await expect(fs.readdir(later)).rejects.toThrow();
      expect(
        await publishStagedLoad(
          localConfig(later, format),
          { dir: stagedDir },
          {
            stdout: new BufferingWritable(),
            stderr: new BufferingWritable(),
          }
        )
      ).toBe(0);
      const published = await tree(later);
      // orders: 3 + 3 + 1 rows, items: 3 + 1 rows.
      expect(Object.keys(published).length).toBe(5);
      expect(published).toEqual(await tree(direct));
    });
  }

  it('uploads nothing before publish, and nothing after a failed run', async () => {
    const uploads: string[] = [];
    const destination: FileDestination = {
      publish: async (_local, destinationPath) => {
        uploads.push(destinationPath);
        return `s3://example-bucket/${destinationPath}`;
      },
    };
    const config = {
      dest: 's3',
      format: 'jsonl',
      outputDir: tempDir,
      s3Bucket: 'example-bucket',
      bufferSize: 2,
      logFormat: 'text',
    } as const satisfies FileDestConfig;
    await runFileLoader(config, {
      createDestination: () => destination,
      input: Readable.from([schema('orders'), ...records('orders', 5), state('orders')]),
      stdout: new BufferingWritable(),
      stderr: new BufferingWritable(),
      staged: staged(),
      freeDiskBytes: roomyDisk,
    });
    expect(uploads).toEqual([]);

    const stdout = new BufferingWritable();
    expect(
      await publishStagedLoad(
        config,
        { dir: stagedDir },
        {
          createDestination: () => destination,
          stdout,
          stderr: new BufferingWritable(),
        }
      )
    ).toBe(0);
    expect(uploads.sort()).toEqual([
      'orders/orders-0.jsonl',
      'orders/orders-1.jsonl',
      'orders/orders-2.jsonl',
    ]);
    const events = stdout
      .toString()
      .trim()
      .split('\n')
      .map((text) => JSON.parse(text) as { type: string });
    expect(events.filter((event) => event.type === 'START')).toHaveLength(3);
    expect(events.filter((event) => event.type === 'DONE')).toHaveLength(3);
    expect(events.at(-1)).toMatchObject({ type: 'END', status: 'complete', done: 3, left: 0 });

    // A second publish finds every file gone from the folder and uploads none again.
    await publishStagedLoad(
      config,
      { dir: stagedDir },
      {
        createDestination: () => destination,
        stdout: new BufferingWritable(),
        stderr: new BufferingWritable(),
      }
    );
    expect(uploads).toHaveLength(3);

    const failedDir = path.join(tempDir, 'failed');
    await fs.mkdir(failedDir, { mode: 0o700 });
    await expect(
      runFileLoader(config, {
        createDestination: () => destination,
        input: Readable.from([schema('orders'), ...records('orders', 5), record('missing', 1)]),
        stdout: new BufferingWritable(),
        stderr: new BufferingWritable(),
        staged: { ...staged(), dir: failedDir },
        freeDiskBytes: roomyDisk,
      })
    ).rejects.toThrow(/before SCHEMA/);
    expect(uploads).toHaveLength(3);
    await expect(
      publishStagedLoad(config, { dir: failedDir }, { createDestination: () => destination })
    ).rejects.toThrow(/did not finish/);
  });

  it('converts each staged file with the columns of its own records when a SCHEMA changes them', async () => {
    const columns: string[][] = [];
    await runFileLoader(localConfig(path.join(tempDir, 'output'), 'parquet'), {
      createDuckDbWriter: async () => ({
        async convertFile(options) {
          columns.push((options.columns ?? []).map((column) => column.name));
          await fs.writeFile(options.outputPath, 'converted');
        },
        async close() {},
      }),
      input: Readable.from([
        schema('orders'),
        record('orders', 1),
        line({
          type: 'SCHEMA',
          stream: 'orders',
          schema: { columns: [{ name: 'id', type: 'integer' }] },
          key_properties: [],
          load_strategy: 'append',
        }),
        record('orders', 2),
      ]),
      stdout: new BufferingWritable(),
      stderr: new BufferingWritable(),
      staged: staged(),
      freeDiskBytes: roomyDisk,
    });

    expect(columns).toEqual([['id', 'doc'], ['id']]);
  });

  it('reports the time each staged file takes to write as its load time', async () => {
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const stderr = new BufferingWritable();
    try {
      await runFileLoader(
        { ...localConfig(path.join(tempDir, 'output'), 'parquet'), logFormat: 'json' },
        {
          createDuckDbWriter: async () => ({
            async convertFile(options) {
              now += 30;
              await fs.writeFile(options.outputPath, 'converted');
            },
            async close() {},
          }),
          input: Readable.from([schema('orders'), ...records('orders', 4)]),
          stdout: new BufferingWritable(),
          stderr,
          staged: staged(),
          freeDiskBytes: roomyDisk,
        }
      );
    } finally {
      clock.mockRestore();
    }

    const loadTimes = stderr.chunks
      .join('')
      .trim()
      .split('\n')
      .map((entry) => JSON.parse(entry) as { stream?: string; loadMs?: number })
      .filter((entry) => entry.loadMs !== undefined)
      .map(({ stream, loadMs }) => ({ stream, loadMs }));
    expect(loadTimes).toEqual([
      { stream: 'orders', loadMs: 30 },
      { stream: 'orders', loadMs: 30 },
    ]);
  });

  it('preserves the completed files and manifest when a later load reuses the directory', async () => {
    const config = localConfig(path.join(tempDir, 'output'), 'jsonl');
    const run = (lines: string[]) =>
      runFileLoader(config, {
        input: Readable.from(lines),
        stdout: new BufferingWritable(),
        stderr: new BufferingWritable(),
        staged: staged(),
        freeDiskBytes: roomyDisk,
      });

    await run([schema('orders'), ...records('orders', 3)]);
    const completed = await tree(stagedDir);
    await expect(run([schema('orders'), ...records('orders', 3, 'later')])).rejects.toThrow(
      'A staged load requires a new or empty --staged-dir.'
    );
    expect(await tree(stagedDir)).toEqual(completed);
  });

  it('refuses a publish after a discard, which left nothing to publish', async () => {
    const out = path.join(tempDir, 'out');
    const config = localConfig(out, 'jsonl');
    await runFileLoader(config, {
      input: input(),
      stdout: new BufferingWritable(),
      stderr: new BufferingWritable(),
      staged: staged(),
      freeDiskBytes: roomyDisk,
    });
    expect(await discardStagedLoad(config, stagedDir, { stderr: new BufferingWritable() })).toBe(0);
    // With the manifest gone, publish used to find every file missing and report it published.
    await expect(
      publishStagedLoad(
        config,
        { dir: stagedDir },
        { stdout: new BufferingWritable(), stderr: new BufferingWritable() }
      )
    ).rejects.toThrow(/holds no manifest/);
    await expect(fs.readdir(out)).rejects.toThrow();
  });

  it('stops with staging_disk_full before the disk fills', async () => {
    let free = 1_000_000;
    const error = await runFileLoader(
      { dest: 'local', format: 'jsonl', outputDir: tempDir, bufferSize: 1, logFormat: 'text' },
      {
        input: Readable.from([schema('orders'), ...records('orders', 50)]),
        stdout: new BufferingWritable(),
        stderr: new BufferingWritable(),
        staged: staged({ diskReserveBytes: 999_000 }),
        freeDiskBytes: async () => {
          free -= 200;
          return free;
        },
      }
    ).catch((caught: unknown) => caught);
    expect((error as { payload?: unknown }).payload).toEqual({ code: STAGING_DISK_FULL });
    expect((error as Error).message).toMatch(/Staged data remains unpublished/);
  });
});

describe('staged database loads', () => {
  const config = {
    dest: 'postgres',
    host: 'localhost',
    database: 'warehouse',
    schema: 'public',
    username: 'loader',
    password: 'not-a-secret',
    bufferSize: 10,
    logFormat: 'text',
  } as unknown as DatabaseDestConfig;

  async function load(
    warehouse: StagingWarehouse,
    lines: string[],
    attempt = 'attempt-1',
    dir = stagedDir
  ): Promise<BufferingWritable> {
    const stderr = new BufferingWritable();
    await runDatabaseLoader(config, {
      createDatabaseDestination: () => warehouse,
      input: Readable.from(lines),
      stdout: new BufferingWritable(),
      stderr,
      staged: { ...staged({ attempt }), dir },
      freeDiskBytes: roomyDisk,
    });
    return stderr;
  }
  const publish = (warehouse: StagingWarehouse) =>
    publishStagedLoad(
      config,
      { dir: stagedDir },
      {
        createDatabaseDestination: () => warehouse,
        stdout: new BufferingWritable(),
        stderr: new BufferingWritable(),
      }
    );
  const discard = (warehouse: StagingWarehouse) =>
    discardStagedLoad(config, stagedDir, {
      createDatabaseDestination: () => warehouse,
      stderr: new BufferingWritable(),
    });

  it('prepares a staging table once for each SCHEMA message', async () => {
    const warehouse = new StagingWarehouse();
    const prepareStagingTable = vi.spyOn(warehouse, 'prepareStagingTable');

    await load(warehouse, [schema('orders'), record('orders', 1)]);

    expect(prepareStagingTable).toHaveBeenCalledTimes(1);
  });

  it('keeps a failed attempt out of the target, and a rerun publishes each row once', async () => {
    const warehouse = new StagingWarehouse();
    warehouse.targets.set('public.orders', [{ id: -1 }, { id: -2 }]);
    const attempt = [schema('orders'), ...records('orders', 25_000), state('orders')];

    // The extractor sent 25,000 rows and exited 1: its host discards what the loader staged.
    await load(warehouse, attempt);
    expect(warehouse.rows('public', 'orders')).toHaveLength(2);
    expect(warehouse.staging.size).toBe(1);
    expect(await discard(warehouse)).toBe(0);
    expect(warehouse.staging.size).toBe(0);
    expect(warehouse.rows('public', 'orders')).toHaveLength(2);

    await load(warehouse, attempt, 'attempt-2');
    expect(await publish(warehouse)).toBe(0);
    expect(warehouse.rows('public', 'orders')).toHaveLength(25_002);
    expect(await publish(warehouse)).toBe(0);
    expect(warehouse.rows('public', 'orders')).toHaveLength(25_002);
    expect(warehouse.staging.size).toBe(0);
    // Staged streams load in large flushes, not every 10 rows: one load per attempt here.
    expect(warehouse.calls.filter((call) => call.startsWith('stage '))).toEqual([
      expect.stringMatching(/ 25000$/),
      expect.stringMatching(/ 25000$/),
    ]);
    expect(warehouse.calls.some((call) => call.startsWith('load '))).toBe(false);
  });

  it('asks its destination for a request timeout that the deadline bounds', async () => {
    const warehouse = new StagingWarehouse();
    await load(warehouse, [schema('orders'), ...records('orders', 3), state('orders')]);
    const asked: Array<{ requestTimeoutMs?: number } | undefined> = [];
    const publishWith = (deadlineAt?: Date) =>
      publishStagedLoad(
        config,
        { dir: stagedDir, ...(deadlineAt ? { deadlineAt } : {}) },
        {
          createDatabaseDestination: (_config, options) => {
            asked.push(options);
            return warehouse;
          },
          stdout: new BufferingWritable(),
          stderr: new BufferingWritable(),
        }
      );
    expect(await publishWith(new Date(Date.now() + 15 * 60_000))).toBe(0);
    expect(await publishWith()).toBe(0);
    // Fifteen minutes to the deadline, ten of them kept for completion: about five to wait.
    expect(asked[0]?.requestTimeoutMs).toBeGreaterThan(290_000);
    expect(asked[0]?.requestTimeoutMs).toBeLessThanOrEqual(300_000);
    expect(asked[1]?.requestTimeoutMs).toBe(PUBLISH_REQUEST_TIMEOUT_MS);
  });

  it('stops with staging_disk_full when its buffers would leave too little disk', async () => {
    const warehouse = new StagingWarehouse();
    const error = await runDatabaseLoader(config, {
      createDatabaseDestination: () => warehouse,
      input: Readable.from([schema('orders'), ...records('orders', 5)]),
      stdout: new BufferingWritable(),
      stderr: new BufferingWritable(),
      staged: staged(),
      freeDiskBytes: async () => 1_000,
    }).catch((caught: unknown) => caught);
    expect((error as { payload?: unknown }).payload).toEqual({ code: STAGING_DISK_FULL });
    expect((error as Error).message).toMatch(
      /rows need more disk.*Staged data remains unpublished/
    );
    expect(warehouse.calls.some((call) => call.startsWith('stage '))).toBe(false);
    expect(warehouse.staging.size).toBe(0);
  });

  it('stops buffers at the reserve it was given, not at the default', async () => {
    const warehouse = new StagingWarehouse();
    const gib = 1024 ** 3;
    // 10 GiB free is over the default reserve of 8 GiB and under a reserve of 20 GiB.
    const error = await runDatabaseLoader(config, {
      createDatabaseDestination: () => warehouse,
      input: Readable.from([schema('orders'), ...records('orders', 5)]),
      stdout: new BufferingWritable(),
      stderr: new BufferingWritable(),
      staged: staged({ diskReserveBytes: 20 * gib }),
      freeDiskBytes: async () => 10 * gib,
    }).catch((caught: unknown) => caught);
    expect((error as { payload?: unknown }).payload).toEqual({ code: STAGING_DISK_FULL });
    expect((error as Error).message).toContain(`${formatBytes(20 * gib)} must stay free`);
    expect(warehouse.staging.size).toBe(0);
  });

  it('lets buffers grow on a disk under the default reserve when the reserve is lower', async () => {
    const warehouse = new StagingWarehouse();
    await runDatabaseLoader(config, {
      createDatabaseDestination: () => warehouse,
      input: Readable.from([schema('orders'), ...records('orders', 5)]),
      stdout: new BufferingWritable(),
      stderr: new BufferingWritable(),
      staged: staged({ diskReserveBytes: 500 }),
      freeDiskBytes: async () => 1_000,
    });
    expect(warehouse.staging.size).toBe(1);
  });

  it('lets buffers grow while the disk keeps its reserve', async () => {
    const warehouse = new StagingWarehouse();
    await runDatabaseLoader(config, {
      createDatabaseDestination: () => warehouse,
      input: Readable.from([schema('orders'), ...records('orders', 5)]),
      stdout: new BufferingWritable(),
      stderr: new BufferingWritable(),
      staged: staged(),
      freeDiskBytes: roomyDisk,
    });
    expect(warehouse.staging.size).toBe(1);
  });

  it('refuses a publish after a discard, since the staging is gone', async () => {
    const warehouse = new StagingWarehouse();
    await load(warehouse, [schema('orders'), ...records('orders', 3)]);
    expect(await discard(warehouse)).toBe(0);
    // The tables are gone, so publish used to read each as already published and exit 0.
    await expect(publish(warehouse)).rejects.toThrow(/holds no manifest/);
    expect(warehouse.rows('public', 'orders')).toHaveLength(0);
  });

  it('marks the manifest incomplete before it drops anything, and a discard that stops part way blocks a publish', async () => {
    const warehouse = new StagingWarehouse();
    await load(warehouse, [
      schema('orders'),
      ...records('orders', 3),
      schema('users'),
      ...records('users', 3),
    ]);
    const drop = warehouse.dropStagingTable.bind(warehouse);
    const seen: boolean[] = [];
    let drops = 0;
    warehouse.dropStagingTable = async (ref) => {
      drops += 1;
      seen.push((await readStagedManifest(stagedDir))!.complete);
      if (drops === 2) throw new Error('drop failed');
      await drop(ref);
    };
    await expect(discard(warehouse)).rejects.toThrow('drop failed');
    // The first table is gone and the second is not. Publish must not read the gone one as
    // published, publish the other, and report success.
    expect(seen).toEqual([false, false]);
    await expect(publish(warehouse)).rejects.toThrow(/did not finish/);
    expect(warehouse.rows('public', 'orders')).toHaveLength(0);
    expect(warehouse.rows('public', 'users')).toHaveLength(0);

    // The manifest is still there, so a second discard drops the table that is left.
    warehouse.dropStagingTable = drop;
    expect(await discard(warehouse)).toBe(0);
    await expect(publish(warehouse)).rejects.toThrow(/holds no manifest/);
  });

  it('reports the rows the run staged for a table that an earlier publish already moved', async () => {
    const warehouse = new StagingWarehouse();
    await load(warehouse, [schema('orders'), ...records('orders', 3)]);
    const events = async () => {
      const stdout = new BufferingWritable();
      await publishStagedLoad(
        config,
        { dir: stagedDir },
        {
          createDatabaseDestination: () => warehouse,
          stdout,
          stderr: new BufferingWritable(),
        }
      );
      return stdout
        .toString()
        .split('\n')
        .filter(Boolean)
        .map((entry) => JSON.parse(entry) as { type: string; rows?: number });
    };
    expect((await events()).find((event) => event.type === 'DONE')?.rows).toBe(3);
    // The second publish finds the staging table gone and moves nothing, but the table still
    // holds the rows of the run.
    expect((await events()).find((event) => event.type === 'DONE')?.rows).toBe(3);
  });

  it('never empties a fully refreshed target before publish', async () => {
    const warehouse = new StagingWarehouse();
    warehouse.targets.set('public.orders', [{ id: -1 }, { id: -2 }]);
    await load(warehouse, [schema('orders', 'full_refresh'), ...records('orders', 3)]);
    expect(warehouse.rows('public', 'orders')).toEqual([{ id: -1 }, { id: -2 }]);
    expect(warehouse.calls.some((call) => call.startsWith('truncate'))).toBe(false);
    await discard(warehouse);
    expect(warehouse.rows('public', 'orders')).toHaveLength(2);

    await load(warehouse, [schema('orders', 'full_refresh'), ...records('orders', 3)], 'attempt-2');
    await publish(warehouse);
    expect(warehouse.rows('public', 'orders').map((row) => row['id'])).toEqual([0, 1, 2]);
  });

  it('deletes REPLACE slices at publish, with the insert', async () => {
    const warehouse = new StagingWarehouse();
    warehouse.targets.set('public.orders', [
      { id: 1, doc: 'a' },
      { id: 2, doc: 'b' },
    ]);
    const replace = line({ type: 'REPLACE', stream: 'orders', key: 'doc', values: ['a'] });
    await load(warehouse, [schema('orders'), replace, ...records('orders', 2, 'a', 10)]);
    expect(warehouse.rows('public', 'orders')).toHaveLength(2);
    expect(warehouse.calls.some((call) => call.startsWith('delete'))).toBe(false);
    await publish(warehouse);
    expect(warehouse.rows('public', 'orders').map((row) => row['id'])).toEqual([2, 10, 11]);
  });

  it('drops a staging table that loaded nothing, and keeps its REPLACE deletes for publish', async () => {
    const warehouse = new StagingWarehouse();
    warehouse.targets.set('public.orders', [
      { id: 1, doc: 'a' },
      { id: 2, doc: 'b' },
    ]);
    const replace = line({ type: 'REPLACE', stream: 'orders', key: 'doc', values: ['a'] });
    await load(warehouse, [schema('orders'), replace]);
    expect(warehouse.staging.size).toBe(0);
    expect((await readStagedManifest(stagedDir))?.tables).toEqual([
      expect.objectContaining({ created: false, replace: { key: 'doc', values: ['a'] } }),
    ]);
    await publish(warehouse);
    expect(warehouse.rows('public', 'orders').map((row) => row['id'])).toEqual([2]);
  });

  it('refuses --reconcile-schema, which changes the target before publish', async () => {
    await expect(
      runDatabaseLoader(
        {
          ...config,
          dest: 'snowflake',
          reconcileSchema: ['orders'],
        } as unknown as DatabaseDestConfig,
        {
          createDatabaseDestination: () => new StagingWarehouse(),
          input: Readable.from([]),
          stdout: new BufferingWritable(),
          stderr: new BufferingWritable(),
          staged: staged(),
        }
      )
    ).rejects.toThrow(/--reconcile-schema changes the target before publish/);
  });

  it.each([
    ['full_refresh', 'merge'],
    ['merge', 'append'],
  ])('rejects a strategy change from %s to %s before it flushes rows', async (before, after) => {
    const warehouse = new StagingWarehouse();
    warehouse.targets.set('public.orders', [{ id: -1 }]);
    const input = [
      schema('orders', before, ['id']),
      record('orders', 1),
      schema('orders', after, ['id']),
      record('orders', 2),
    ];

    await expect(load(warehouse, input)).rejects.toThrow(
      `changed its load strategy from ${before} to ${after}`
    );
    expect(warehouse.rows('public', 'orders')).toEqual([{ id: -1 }]);
    expect((await readStagedManifest(stagedDir))?.complete).not.toBe(true);
  });

  it('uses distinct staging tables for separate loads with the same attempt label', async () => {
    const warehouse = new StagingWarehouse();
    const otherDir = path.join(tempDir, 'other');
    const input = [schema('orders'), record('orders', 1)];
    await load(warehouse, input);
    await load(warehouse, input, 'attempt-1', otherDir);

    const first = await readStagedManifest(stagedDir);
    const second = await readStagedManifest(otherDir);
    expect(first?.attempt).toBe(second?.attempt);
    expect(first?.tables[0]?.staging).not.toBe(second?.tables[0]?.staging);
    expect(warehouse.staging.size).toBe(2);
  });

  it('loads merge streams as before', async () => {
    const warehouse = new StagingWarehouse();
    await load(warehouse, [schema('orders', 'merge', ['id']), ...records('orders', 3)]);
    expect(warehouse.calls).toContain('load merge public.orders 3');
    expect(warehouse.staging.size).toBe(0);
  });

  it('loads straight into the target, with a warning, when the role cannot create a table', async () => {
    const warehouse = new StagingWarehouse();
    warehouse.denyStaging = true;
    const stderr = await load(warehouse, [schema('orders'), ...records('orders', 3)]);
    expect(warehouse.rows('public', 'orders')).toHaveLength(3);
    expect(stderr.toString()).toMatch(/loading straight into orders, without staging/);
  });

  it('drops its staging tables when the load fails', async () => {
    const warehouse = new StagingWarehouse();
    await expect(
      load(warehouse, [schema('orders'), ...records('orders', 3), record('missing', 1)])
    ).rejects.toThrow(/before SCHEMA/);
    expect(warehouse.staging.size).toBe(0);
    expect(warehouse.calls.some((call) => call.startsWith('drop public._dogsled_stg_'))).toBe(true);
  });

  it('drops only staged-mode tables over three days old', async () => {
    const warehouse = new StagingWarehouse();
    const old = '_dogsled_stg_20200101_0123456789ab_orders';
    const merge = '_dogsled_stg_orders';
    const today = `_dogsled_stg_${new Date().toISOString().slice(0, 10).replaceAll('-', '')}_0123456789ab_orders`;
    warehouse.listed.set('public', [old, merge, today]);
    await load(warehouse, [schema('orders'), ...records('orders', 1)]);
    expect(warehouse.listed.get('public')).toEqual([merge, today]);
  });

  it('says on its DONE line that a table was already gone, and still reports the rows the run staged', async () => {
    const warehouse = new StagingWarehouse();
    await load(warehouse, [schema('orders'), ...records('orders', 3), state('orders')]);
    const doneLines = async (): Promise<Array<Record<string, unknown>>> => {
      const stdout = new BufferingWritable();
      const exitCode = await publishStagedLoad(
        config,
        { dir: stagedDir },
        {
          createDatabaseDestination: () => warehouse,
          stdout,
          stderr: new BufferingWritable(),
        }
      );
      expect(exitCode).toBe(0);
      return stdout
        .toString()
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((event) => event['type'] === 'DONE');
    };
    const [first] = await doneLines();
    expect(first).toMatchObject({ unit: 'table:public.orders', rows: 3 });
    expect(first).not.toHaveProperty('alreadyPublished');
    // The second publish finds no staging table: an earlier publish moved it, as far as it can tell.
    const [again] = await doneLines();
    expect(again).toMatchObject({ unit: 'table:public.orders', rows: 3, alreadyPublished: true });
  });

  it('hands its destination the deadline, which works out its wait when it starts to wait', async () => {
    const warehouse = new StagingWarehouse();
    await load(warehouse, [schema('orders'), ...records('orders', 3), state('orders')]);
    const asked: Array<{ publishDeadlineAt?: Date } | undefined> = [];
    const publishWith = (deadlineAt?: Date) =>
      publishStagedLoad(
        config,
        { dir: stagedDir, ...(deadlineAt ? { deadlineAt } : {}) },
        {
          createDatabaseDestination: (_config, options) => {
            asked.push(options);
            return warehouse;
          },
          stdout: new BufferingWritable(),
          stderr: new BufferingWritable(),
        }
      );
    const deadline = new Date(Date.now() + 3 * 60 * 60_000);
    expect(await publishWith(deadline)).toBe(0);
    expect(await publishWith()).toBe(0);
    // The command hands over the deadline itself. A wait worked out here would be the time left
    // when publish starts, and a table whose job fails later would get all of it again.
    expect(asked[0]?.publishDeadlineAt).toEqual(deadline);
    expect(asked[1]?.publishDeadlineAt).toBeUndefined();
  });
});

describe('the wait of a publish for its warehouse job', () => {
  const now = new Date('2026-12-01T12:00:00.000Z');
  const inMinutes = (minutes: number) => new Date(now.getTime() + minutes * 60_000);

  it('waits thirty minutes when no deadline bounds it', () => {
    expect(PUBLISH_WAIT_NO_DEADLINE_MS).toBe(30 * 60_000);
    expect(publishJobWaitMs(undefined, now)).toBe(30 * 60_000);
  });

  it('waits for the time left before a far deadline, less ten minutes', () => {
    expect(publishJobWaitMs(inMinutes(180), now)).toBe(170 * 60_000);
    expect(publishJobWaitMs(inMinutes(40), now)).toBe(30 * 60_000);
    expect(publishJobWaitMs(inMinutes(25), now)).toBe(15 * 60_000);
  });

  it('never waits under ten minutes, however near or past the deadline is', () => {
    expect(PUBLISH_WAIT_MIN_MS).toBe(10 * 60_000);
    expect(publishJobWaitMs(inMinutes(20), now)).toBe(10 * 60_000);
    expect(publishJobWaitMs(inMinutes(5), now)).toBe(10 * 60_000);
    expect(publishJobWaitMs(inMinutes(-5), now)).toBe(10 * 60_000);
  });
});
