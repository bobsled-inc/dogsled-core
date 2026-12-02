import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';

import { CommandError } from '@bobsled-inc/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createStdinFence } from '../../../src/commands/staged-gate.js';
import { DiskBufferPool } from '../../../src/runtime/staged/disk-buffer.js';
import {
  assertPublishFits,
  isStagingLimitError,
  publishRates,
  publishReserveMs,
  STAGING_DEADLINE,
  STAGING_DISK_FULL,
  StagedTotals,
  StagingDiskGuard,
} from '../../../src/runtime/staged/limits.js';
import {
  assertStagedDestination,
  isExpiredStagingTable,
  openStagedFolder,
  readStagedManifest,
  stagingTableName,
  writeStagedManifest,
} from '../../../src/runtime/staged/manifest.js';
import { runPublishLanes } from '../../../src/runtime/staged/publish.js';

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'loader-staged-'));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('staging table names', () => {
  const at = new Date('2026-11-30T23:59:00Z');

  it('carry the date and a hash of the attempt, and stay within the warehouse limit', () => {
    const name = stagingTableName('orders', 'attempt-1', at, 63);
    expect(name).toMatch(/^_dogsled_stg_20261130_[0-9a-f]{12}_orders$/);
    expect(stagingTableName('orders', 'attempt-2', at, 63)).not.toBe(name);

    const long = 'a'.repeat(80);
    const cut = stagingTableName(long, 'attempt-1', at, 63);
    expect(cut.length).toBeLessThanOrEqual(63);
    expect(cut).not.toBe(stagingTableName(`${'a'.repeat(79)}b`, 'attempt-1', at, 63));
  });

  it('expire only staged-mode tables more than three days old', () => {
    const now = new Date('2026-11-30T08:00:00Z');
    expect(isExpiredStagingTable('_dogsled_stg_20261126_0123456789ab_orders', now)).toBe(true);
    expect(isExpiredStagingTable('_dogsled_stg_20261127_0123456789ab_orders', now)).toBe(false);
    expect(isExpiredStagingTable('_DOGSLED_STG_20261101_0123456789AB_ORDERS', now)).toBe(true);
    // A merge staging table names only its target, which never starts with a digit.
    expect(isExpiredStagingTable('_dogsled_stg_orders', now)).toBe(false);
    expect(isExpiredStagingTable('orders_20261101', now)).toBe(false);
  });
});

describe('staged folder and manifest', () => {
  it('refuses a folder others can open, and round-trips a manifest', async () => {
    const open = path.join(dir, 'open');
    await fs.mkdir(open, { mode: 0o755 });
    await fs.chmod(open, 0o755);
    if (process.getuid) {
      await expect(openStagedFolder(open)).rejects.toThrow(/only this user/);
    }

    const folder = await openStagedFolder(path.join(dir, 'private'));
    await writeStagedManifest(folder, {
      version: 1,
      attempt: 'attempt-1',
      dest: 's3',
      complete: true,
      files: [
        {
          stream: 'orders',
          file: '00000000.parquet',
          destinationPath: 'orders/orders-0.parquet',
          bytes: 3,
        },
      ],
      tables: [],
    });
    const manifest = await readStagedManifest(folder);
    expect(manifest?.files[0]?.destinationPath).toBe('orders/orders-0.parquet');
    expect(
      await readStagedManifest(await openStagedFolder(path.join(dir, 'empty')))
    ).toBeUndefined();
    expect(await readStagedManifest(path.join(dir, 'never-opened'))).toBeUndefined();
  });

  it('lets only one fresh load claim the same empty directory', async () => {
    const folder = path.join(dir, 'shared');
    const results = await Promise.allSettled([openStagedFolder(folder), openStagedFolder(folder)]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results).toContainEqual({
      status: 'rejected',
      reason: expect.objectContaining({
        message: 'A staged load requires a new or empty --staged-dir.',
      }),
    });
  });

  it('refuses destinations staged mode does not support', () => {
    expect(() => assertStagedDestination('s3')).not.toThrow();
    expect(() => assertStagedDestination('postgres')).not.toThrow();
    expect(() => assertStagedDestination('mysql')).toThrow(/does not support mysql/);
  });
});

describe('disk guard', () => {
  it('stops before the reserve is used, with a plain message and a code', async () => {
    let free = 10_000;
    const guard = new StagingDiskGuard(dir, 4_000, async () => free);
    const totals = new StagedTotals();
    await guard.assertRoom(5_000, totals);
    totals.addFile('orders', 5_000);
    free = 5_000;
    const error = await guard.assertRoom(2_000, totals).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CommandError);
    expect(isStagingLimitError(error)).toBe(true);
    expect((error as CommandError).payload).toEqual({ code: STAGING_DISK_FULL });
    expect((error as Error).message).toMatch(
      /^Stopped before publishing: .*Staged data remains unpublished/
    );
  });
});

describe('publish reserve', () => {
  it('adds files at 20 MB/s and 50 ms each over 16 lanes, and tables over their lanes', () => {
    const totals = new StagedTotals();
    for (let index = 0; index < 160; index += 1) totals.addFile('orders', 1_000_000);
    totals.addTableLoad('orders', 'stg_orders', 100_000_000, 10);
    const reserve = publishReserveMs(totals, publishRates('postgres'));
    // 10 min + 160 MB / 20 MB/s + 160 * 50 ms / 16 + max(30 s, 100 MB / 20 MB/s) / 4
    expect(reserve).toBe(600_000 + 8_000 + 500 + 30_000 / 4);
  });

  it('stops a load once publish could not finish before the deadline', () => {
    const totals = new StagedTotals();
    totals.addFile('orders', 48_000_000_000);
    const now = new Date('2026-11-30T21:05:00Z');
    expect(() => assertPublishFits(undefined, totals, publishRates('s3'), now)).not.toThrow();
    expect(() =>
      assertPublishFits(new Date('2026-12-01T03:00:00Z'), totals, publishRates('s3'), now)
    ).not.toThrow();
    const error = (() => {
      try {
        assertPublishFits(new Date('2026-11-30T22:00:00Z'), totals, publishRates('s3'), now);
      } catch (caught) {
        return caught;
      }
    })();
    expect((error as CommandError).payload).toEqual({ code: STAGING_DEADLINE });
    expect((error as Error).message).toMatch(
      /staged 48\.0 GB in 1 files.*Staged data remains unpublished/
    );
  });
});

describe('disk buffers', () => {
  it('flush a stream at the flush size and never hold more than the cap', async () => {
    const record = { id: 1, text: 'x'.repeat(80) };
    const lineBytes = Buffer.byteLength(`${JSON.stringify(record)}\n`);
    const pool = new DiskBufferPool(dir, lineBytes * 100, lineBytes * 1_000);
    const flushed: string[] = [];
    let peak = 0;
    for (let round = 0; round < 20; round += 1) {
      for (let stream = 0; stream < 300; stream += 1) {
        for (const done of await pool.add(`s${stream}`, record)) flushed.push(done.stream);
        peak = Math.max(peak, pool.totalBytes);
      }
    }
    expect(peak).toBeLessThanOrEqual(lineBytes * 1_000);
    expect(flushed.length).toBeGreaterThan(0);

    const single = new DiskBufferPool(path.join(dir, 'single'), lineBytes * 100, lineBytes * 1_000);
    const own: string[] = [];
    for (let index = 0; index < 250; index += 1) {
      for (const done of await single.add('orders', record)) own.push(done.path);
    }
    expect(own).toHaveLength(2);
    const lines = (await fs.readFile(own[0]!, 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(100);
    await pool.cleanup();
    await single.cleanup();
  });
});

describe('publish lanes', () => {
  const units = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      unit: `table:t${index}`,
      stream: `t${index}`,
      bytes: index,
    }));

  it('never runs more units than lanes, and starts the largest first', async () => {
    let active = 0;
    let peak = 0;
    const order: string[] = [];
    await runPublishLanes(
      units(20),
      4,
      async () => true,
      async (unit) => {
        order.push(unit.unit);
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 2));
        active -= 1;
      }
    );
    expect(peak).toBe(4);
    expect(order.slice(0, 4)).toEqual(['table:t19', 'table:t18', 'table:t17', 'table:t16']);
  });

  it('starts nothing once the gate closes, and lets started units finish', async () => {
    let open = true;
    const finished: string[] = [];
    const result = await runPublishLanes(
      units(10),
      2,
      async () => open,
      async (unit) => {
        if (unit.unit === 'table:t8') open = false;
        await new Promise((resolve) => setTimeout(resolve, 5));
        finished.push(unit.unit);
      }
    );
    expect(result.stopped).toBe('gate');
    expect(finished.sort()).toEqual(['table:t8', 'table:t9']);
    expect(result.left).toHaveLength(8);
  });

  it('stops starting after a failure and reports it', async () => {
    const result = await runPublishLanes(
      units(6),
      1,
      async () => true,
      async (unit) => {
        if (unit.unit === 'table:t4') throw new Error('rolled back');
      }
    );
    expect(result.stopped).toBe('failure');
    expect(result.done.map((unit) => unit.unit)).toEqual(['table:t5']);
    expect(result.failed.map((unit) => unit.unit)).toEqual(['table:t4']);
    expect(result.left).toHaveLength(4);
  });
});

describe('stdin fence', () => {
  it('opens under a lease, closes when it lapses, and never reopens after STOP or end', async () => {
    let clock = 0;
    const input = new PassThrough();
    const fence = createStdinFence(input, { now: () => clock, firstLeaseWaitMs: 50 });
    input.write(`${JSON.stringify({ type: 'LEASE', ttl_ms: 1_000 })}\n`);
    expect(await fence.gate()).toBe(true);
    clock = 999;
    expect(await fence.gate()).toBe(true);
    clock = 1_000;
    expect(await fence.gate()).toBe(false);
    expect(fence.stopReason).toBe('lease_expired');
    input.write(`${JSON.stringify({ type: 'LEASE', ttl_ms: 1_000 })}\n`);
    await new Promise((resolve) => setImmediate(resolve));
    expect(await fence.gate()).toBe(false);
    fence.close();

    const second = new PassThrough();
    const stopped = createStdinFence(second, { now: () => clock, firstLeaseWaitMs: 50 });
    second.write(`${JSON.stringify({ type: 'LEASE', ttl_ms: 120_000 })}\n`);
    expect(await stopped.gate()).toBe(true);
    clock += 60_000;
    // A lease is capped at 60 s.
    expect(await stopped.gate()).toBe(false);
    stopped.close();
  });

  it('waits for the first lease, and treats end of stdin and bad lines as STOP', async () => {
    const input = new PassThrough();
    const fence = createStdinFence(input, { firstLeaseWaitMs: 5_000 });
    const opened = fence.gate();
    input.write(`${JSON.stringify({ type: 'LEASE', ttl_ms: 30_000 })}\n`);
    expect(await opened).toBe(true);
    input.write(`${JSON.stringify({ type: 'STOP', reason: 'refused' })}\n`);
    await new Promise((resolve) => setImmediate(resolve));
    expect(await fence.gate()).toBe(false);
    expect(fence.stopReason).toBe('stop');
    fence.close();

    const ended = new PassThrough();
    const endFence = createStdinFence(ended, { firstLeaseWaitMs: 5_000 });
    ended.end();
    expect(await endFence.gate()).toBe(false);
    expect(endFence.stopReason).toBe('stdin_closed');

    const bad = new PassThrough();
    const badFence = createStdinFence(bad, { firstLeaseWaitMs: 5_000 });
    bad.write('LEASE 30000\n');
    expect(await badFence.gate()).toBe(false);
    expect(badFence.stopReason).toBe('malformed');
    badFence.close();
  });
});
