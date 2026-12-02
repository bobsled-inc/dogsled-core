import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { BigQueryDestination } from '../../../src/runtime/destinations/bigquery.js';
import { bigQueryLabelValue } from '../../../src/runtime/destinations/bigquery-identifiers.js';
import {
  BigQueryStagingDestination,
  bigQueryPublishSlices,
  buildBigQueryPublishScript,
  isBigQueryJobExists,
  isBigQueryPermissionDenied,
  PUBLISH_CANCEL_ATTEMPTS,
  PUBLISH_SETTLE_INTERVAL_MS,
} from '../../../src/runtime/destinations/bigquery-staging.js';
import { StagingNotPermittedError } from '../../../src/runtime/destinations/database.js';
import { PUBLISH_WAIT_NO_DEADLINE_MS } from '../../../src/runtime/staged/limits.js';

import type {
  BigQueryClientLike,
  BigQueryJobLike,
  BigQueryTableLike,
} from '../../../src/runtime/destinations/bigquery.js';
import type { StagedTablePublish } from '../../../src/runtime/destinations/database.js';
import type { LoaderLogger } from '../../../src/runtime/logger.js';
import type { SchemaColumn } from '@bobsled-inc/protocol';

const columns: SchemaColumn[] = [
  { name: 'id', type: 'integer', primary_key: true },
  { name: 'title', type: 'string' },
];
const SYSTEM = ['_time_extracted', '_dogsled_loaded_at'];
const STAGING = '_dogsled_stg_20261130_0123456789ab_orders';

interface FakeTable {
  exists: boolean;
  fields: string[];
  timePartitioning?: { field?: string; type?: string };
}

const TRUNCATE_STAGING = `TRUNCATE TABLE \`ds\`.\`${STAGING}\``;

/**
 * A BigQuery client that records every query and load, and answers like the service. It also
 * keeps the rows of the target and of staging, and runs a publish script the way BigQuery does,
 * so a script that runs twice shows in the target's rows.
 */
function fakeBigQuery(
  options: {
    staged?: { rows: number; minDate?: string; maxDate?: string };
    /** Rows the target holds before the first publish. */
    targetRows?: number;
    denyCreate?: boolean;
    /** The error the CREATE of the staging table reports. */
    createError?: Error;
    /** The first scripts end with BigQuery's concurrent-update error and change nothing. */
    abortScripts?: number;
    /** Sends of a script that reach BigQuery, whose reply the network then loses. */
    lostReplies?: number;
    /**
     * Polling the job that a send returned fails with this error. `applied: false` means the job
     * never started, so BigQuery has no such job; otherwise the job exists and runs the script.
     * `afterMs` is how long the poll runs before it fails, as a poll that fails late does.
     */
    pollError?: { error: Error; applied: boolean; afterMs?: number };
    /**
     * When a script that BigQuery accepted runs: at once (default), when its job is first polled,
     * or once its metadata has said `RUNNING` this many times.
     */
    scriptRuns?: 'at poll' | number;
    /** Asking BigQuery about a job fails, with an error that is not a network code. */
    metadataFails?: boolean;
    /** BigQuery takes no job ID from a send: a resend starts a second job. */
    ignoreJobIds?: boolean;
    failDrop?: boolean;
    /** The count that looks at staging again after a failed publish cannot be answered. */
    failRecheck?: boolean;
    /** The location of the dataset. `jobs.get` finds a job only when it is asked in this one. */
    location?: string;
    /** Looking a job up answers 404, though the job exists, as it does in the wrong location. */
    lookupsNotFound?: boolean;
    /** The deadline that bounds how long the destination waits for a publish job. */
    publishDeadlineAt?: Date;
    /** Each look at a job takes this long, in ms. */
    lookTakesMs?: number;
    /** Asking BigQuery to cancel a job fails. */
    cancelFails?: boolean;
    /** The script commits as the cancel arrives, so the job ends without an error. */
    cancelTooLate?: boolean;
    /** The script commits as the cancel arrives, and the job still ends as `stopped`. */
    stoppedAfterCommit?: boolean;
    /** A cancelled job takes this many looks to end. */
    cancelTakes?: number;
    logger?: LoaderLogger;
  } = {}
) {
  const queries: Array<{
    query: string;
    params?: Record<string, unknown>;
    labels?: Record<string, string>;
    location?: string;
  }> = [];
  const loads: Array<{ table: string; writeDisposition: unknown }> = [];
  const tables = new Map<string, FakeTable>([
    [
      'ds.orders',
      {
        exists: true,
        fields: ['id', 'title', ...SYSTEM],
        timePartitioning: { field: '_time_extracted', type: 'DAY' },
      },
    ],
  ]);
  const staged = { ...(options.staged ?? { rows: 3 }) };
  const warehouse = { target: options.targetRows ?? 5 };
  let aborts = options.abortScripts ?? 0;
  let lostReplies = options.lostReplies ?? 0;
  const job = (rows: Record<string, unknown>[] = [], error?: Error): BigQueryJobLike => ({
    getQueryResults: () => (error ? Promise.reject(error) : Promise.resolve([rows])),
  });
  /** The job ID of every send of a publish script, in order. */
  const sends: Array<string | undefined> = [];
  /** How many times a publish script ran. */
  const executions = { count: 0 };
  /** Every lookup of a job by its ID, with the location it was asked in. */
  const lookups: Array<{ id: string; location?: string }> = [];
  /** How many times BigQuery was asked to cancel a job. */
  const cancels = { count: 0 };
  interface ScriptJob {
    state: 'RUNNING' | 'DONE';
    /** Set when the job ended with an error. */
    error?: string;
    errorReason?: string;
    /** Looks that a cancelled job still takes to end. */
    cancelLooks?: number;
    metadataCalls: number;
    query: string;
    params?: Record<string, unknown>;
  }
  const scriptJobs = new Map<string, ScriptJob>();
  const notFound = () => Object.assign(new Error('Not found: Job'), { code: 404 });
  /** The IF block of a publish script acts only while staging holds rows. */
  const runScript = (script: string, params?: Record<string, unknown>) => {
    let skipping = false;
    let copied = false;
    for (const line of script.split('\n')) {
      if (line.startsWith('IF (SELECT COUNT(*) FROM ')) {
        skipping = staged.rows === 0;
      } else if (line === 'END IF;') {
        skipping = false;
      } else if (!skipping) {
        if (line.startsWith('TRUNCATE TABLE `ds`.`orders`')) {
          warehouse.target = 0;
        } else if (line.startsWith('DELETE FROM `ds`.`orders`')) {
          const values = (params?.['replace_values'] as unknown[] | undefined) ?? [];
          warehouse.target = Math.max(0, warehouse.target - values.length);
        } else if (line.startsWith('INSERT INTO `ds`.`orders`') && !copied) {
          warehouse.target += staged.rows;
          copied = true;
        } else if (line.startsWith(TRUNCATE_STAGING)) {
          staged.rows = 0;
        }
      }
    }
  };
  /** The job ends: its script runs, unless BigQuery cancelled the transaction. */
  const finish = (scriptJob: ScriptJob) => {
    if (scriptJob.state === 'DONE') return;
    scriptJob.state = 'DONE';
    if (scriptJob.error !== undefined) return;
    executions.count += 1;
    runScript(scriptJob.query, scriptJob.params);
  };
  /** The transaction commits, and the job still ends as `stopped`, as BigQuery may report it. */
  const commitThenStop = (scriptJob: ScriptJob) => {
    if (scriptJob.state === 'DONE') return;
    executions.count += 1;
    runScript(scriptJob.query, scriptJob.params);
    scriptJob.state = 'DONE';
    scriptJob.error = 'Job execution was cancelled: User requested cancellation';
    scriptJob.errorReason = 'stopped';
  };
  /** BigQuery stops the job and rolls its transaction back, so the script never runs. */
  const cancelNow = (scriptJob: ScriptJob) => {
    scriptJob.cancelLooks = undefined;
    if (scriptJob.state === 'DONE') return;
    scriptJob.state = 'DONE';
    scriptJob.error = 'Job execution was cancelled: User requested cancellation';
    scriptJob.errorReason = 'stopped';
  };
  /** What a client holds for a publish job; a job that BigQuery never made answers 404. */
  const scriptHandle = (scriptJob: ScriptJob | undefined): BigQueryJobLike => ({
    getQueryResults: async () => {
      if (options.pollError) {
        const { afterMs, error } = options.pollError;
        if (afterMs) await new Promise((resolve) => setTimeout(resolve, afterMs));
        throw error;
      }
      if (scriptJob === undefined) throw notFound();
      if (options.scriptRuns === 'at poll') finish(scriptJob);
      if (scriptJob.error !== undefined) throw new Error(scriptJob.error);
      return [[]];
    },
    getMetadata: async () => {
      const { lookTakesMs } = options;
      if (lookTakesMs) await new Promise((resolve) => setTimeout(resolve, lookTakesMs));
      if (options.metadataFails) throw new Error('metadata unreachable');
      if (scriptJob === undefined) throw notFound();
      scriptJob.metadataCalls += 1;
      if (typeof options.scriptRuns === 'number' && scriptJob.metadataCalls > options.scriptRuns) {
        finish(scriptJob);
      }
      if (scriptJob.cancelLooks !== undefined) {
        scriptJob.cancelLooks -= 1;
        if (scriptJob.cancelLooks <= 0) cancelNow(scriptJob);
      }
      return [
        {
          status: {
            state: scriptJob.state,
            ...(scriptJob.error
              ? {
                  errorResult: {
                    message: scriptJob.error,
                    ...(scriptJob.errorReason ? { reason: scriptJob.errorReason } : {}),
                  },
                }
              : {}),
          },
        },
      ];
    },
    cancel: async () => {
      if (options.cancelFails) throw new Error('cancel unreachable');
      if (scriptJob === undefined) throw notFound();
      cancels.count += 1;
      if (scriptJob.state === 'DONE') return [{}];
      if (options.cancelTooLate) finish(scriptJob);
      else if (options.stoppedAfterCommit) commitThenStop(scriptJob);
      else if ((options.cancelTakes ?? 0) > 0) scriptJob.cancelLooks = options.cancelTakes;
      else cancelNow(scriptJob);
      return [{}];
    },
  });
  const createQueryJob = async (request: {
    query: string;
    params?: Record<string, unknown>;
    labels?: Record<string, string>;
    jobId?: string;
    location?: string;
  }): Promise<[BigQueryJobLike]> => {
    queries.push({
      query: request.query,
      ...(request.params ? { params: request.params } : {}),
      ...(request.labels ? { labels: request.labels } : {}),
      ...(request.location ? { location: request.location } : {}),
    });
    const { query } = request;
    if (query.startsWith('CREATE TABLE IF NOT EXISTS `ds`.`_dogsled_stg_')) {
      if (options.denyCreate) {
        return [job([], Object.assign(new Error('Access Denied: Table ds'), { code: 403 }))];
      }
      if (options.createError) {
        return [job([], options.createError)];
      }
      tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
    } else if (query.startsWith('SELECT COUNT(*) AS staged')) {
      // The first count also reads the partition dates; the one that looks again does not.
      if (options.failRecheck && query.startsWith('SELECT COUNT(*) AS staged FROM')) {
        return [job([], new Error('unreachable'))];
      }
      return [
        job([
          {
            staged: staged.rows,
            min_date: staged.minDate ?? '2026-11-29',
            max_date: staged.maxDate ?? '2026-11-30',
          },
        ]),
      ];
    } else if (query.startsWith('BEGIN TRANSACTION')) {
      sends.push(request.jobId);
      const id = options.ignoreJobIds ? `anonymous-${scriptJobs.size}` : request.jobId;
      if (id === undefined) throw new Error('A publish script went out without a job ID.');
      if (scriptJobs.has(id)) {
        throw Object.assign(new Error(`Already Exists: Job example:US.${id}`), {
          code: 409,
          errors: [{ reason: 'duplicate' }],
        });
      }
      if (options.pollError?.applied === false) return [scriptHandle(undefined)];
      const scriptJob: ScriptJob = {
        state: 'RUNNING',
        metadataCalls: 0,
        query,
        ...(request.params ? { params: request.params } : {}),
      };
      scriptJobs.set(id, scriptJob);
      if (aborts > 0) {
        aborts -= 1;
        scriptJob.error = 'Transaction is aborted due to concurrent update against table ds.orders';
        scriptJob.state = 'DONE';
      } else if (options.scriptRuns === undefined) {
        finish(scriptJob);
      }
      if (lostReplies > 0) {
        lostReplies -= 1;
        throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      }
      return [scriptHandle(scriptJob)];
    } else if (query.startsWith('DROP TABLE IF EXISTS')) {
      if (options.failDrop) {
        return [job([], new Error('drop failed'))];
      }
      tables.set(`ds.${STAGING}`, { exists: false, fields: [] });
    } else if (query.includes('INFORMATION_SCHEMA.TABLES')) {
      return [job([{ table_name: STAGING }, { table_name: '_dogsled_stg_orders_abc' }])];
    }
    return [job()];
  };
  const table = (dataset: string, name: string): BigQueryTableLike => ({
    exists: async () => [tables.get(`${dataset}.${name}`)?.exists ?? false],
    getMetadata: async () => {
      const found = tables.get(`${dataset}.${name}`);
      return [
        {
          type: 'TABLE',
          schema: {
            fields: (found?.fields ?? []).map((field) => ({ name: field, type: 'STRING' })),
          },
          ...(found?.timePartitioning ? { timePartitioning: found.timePartitioning } : {}),
          ...(options.location ? { location: options.location } : {}),
        },
      ];
    },
    setMetadata: async () => undefined,
    load: async (_source: string, metadata?: Record<string, unknown>) => {
      loads.push({ table: name, writeDisposition: metadata?.['writeDisposition'] });
      return [{ status: {}, statistics: { load: { outputRows: '3' } } }];
    },
  });
  const client: BigQueryClientLike = {
    dataset: (dataset: string) => ({
      exists: async () => [true],
      create: async () => undefined,
      table: (name: string) => table(dataset, name),
      createQueryJob,
    }),
    createQueryJob,
    job: (id: string, lookup?: { location?: string }) => {
      lookups.push({ id, ...(lookup?.location ? { location: lookup.location } : {}) });
      // A job is found only in its own location, as `jobs.get` finds it.
      const found = !options.lookupsNotFound && lookup?.location === options.location;
      return scriptHandle(found ? scriptJobs.get(id) : undefined);
    },
  };
  const destination = new BigQueryStagingDestination({
    datasetId: 'ds',
    client,
    stagingFormat: 'jsonl',
    ...(options.publishDeadlineAt ? { publishDeadlineAt: options.publishDeadlineAt } : {}),
    ...(options.logger ? { logger: options.logger } : {}),
  });
  return {
    destination,
    client,
    queries,
    loads,
    tables,
    staged,
    warehouse,
    sends,
    executions,
    lookups,
    cancels,
  };
}

function fakeLogger() {
  const warn = vi.fn();
  const logger: LoaderLogger = { info: vi.fn(), warn, error: vi.fn(), metric: vi.fn() };
  return { logger, warn };
}

const unit = (overrides: Partial<StagedTablePublish> = {}): StagedTablePublish => ({
  schema: 'ds',
  table: 'orders',
  stagingSchema: 'ds',
  staging: STAGING,
  strategy: 'append',
  created: true,
  ...overrides,
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/**
 * The fake clock starts here. A publish takes its wait from the clock, so a test fakes `Date`
 * as well as the timers, and the wait ends when the fake time says it does.
 */
const CLOCK_START = Date.parse('2026-12-01T12:00:00Z');
function useFakeClock(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: CLOCK_START });
}

const tempDirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function flushedFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bq-staging-'));
  tempDirs.push(dir);
  const file = path.join(dir, 'orders-1.jsonl');
  fs.writeFileSync(file, '{"id":1,"title":"a","_time_extracted":"2026-11-30T00:00:00Z"}\n');
  return file;
}

describe('BigQuery publish SQL', () => {
  it('slices an INSERT by 3,999 days, and the first slice takes the NULL partition', () => {
    const partition = { column: '_time_extracted', type: 'DAY' };
    expect(bigQueryPublishSlices(partition, '2020-01-01', '2030-12-01')).toEqual([]);
    expect(bigQueryPublishSlices(undefined, '2000-01-01', '2030-12-31')).toEqual([]);
    const slices = bigQueryPublishSlices(partition, '2010-01-01', '2026-06-30');
    expect(slices).toHaveLength(2);
    expect(slices[0]).toBe(
      "(DATE(`_time_extracted`) >= DATE '2010-01-01' AND DATE(`_time_extracted`) < DATE '2020-12-13') OR `_time_extracted` IS NULL"
    );
    expect(slices[1]).toBe(
      "DATE(`_time_extracted`) >= DATE '2020-12-13' AND DATE(`_time_extracted`) < DATE '2031-11-25'"
    );
    expect(
      bigQueryPublishSlices({ ...partition, type: 'HOUR' }, '2026-01-01', '2026-12-31')
    ).toHaveLength(3);
  });

  it('moves rows in one transaction that a full refresh starts by truncating the target', () => {
    const append = buildBigQueryPublishScript({
      target: '`ds`.`orders`',
      staging: '`ds`.`stg`',
      columns: ['id', '_time_extracted'],
      fullRefresh: false,
      replaceKey: 'doc_id',
      slices: [],
    });
    expect(append.split('\n')).toEqual([
      'BEGIN TRANSACTION;',
      'IF (SELECT COUNT(*) FROM `ds`.`stg`) > 0 THEN',
      'DELETE FROM `ds`.`orders` WHERE `doc_id` IN UNNEST(@replace_values);',
      'INSERT INTO `ds`.`orders` (`id`, `_time_extracted`, `_dogsled_loaded_at`) SELECT `id`, `_time_extracted`, CURRENT_TIMESTAMP() FROM `ds`.`stg`;',
      'TRUNCATE TABLE `ds`.`stg`;',
      'END IF;',
      'COMMIT TRANSACTION;',
    ]);
    const refresh = buildBigQueryPublishScript({
      target: '`ds`.`orders`',
      staging: '`ds`.`stg`',
      columns: ['id'],
      fullRefresh: true,
      replaceKey: 'doc_id',
      slices: ['a', 'b'],
    });
    expect(refresh).toContain(
      'BEGIN TRANSACTION;\nIF (SELECT COUNT(*) FROM `ds`.`stg`) > 0 THEN\nTRUNCATE TABLE `ds`.`orders`;\n'
    );
    expect(refresh).not.toContain('DELETE FROM');
    expect(refresh.match(/INSERT INTO/g)).toHaveLength(2);
  });

  it('puts every statement that changes a table inside the staging check', () => {
    const script = buildBigQueryPublishScript({
      target: '`ds`.`orders`',
      staging: '`ds`.`stg`',
      columns: ['id'],
      fullRefresh: true,
      slices: [],
    }).split('\n');
    const open = script.findIndex((line) => line.startsWith('IF (SELECT COUNT(*)'));
    const close = script.indexOf('END IF;');
    const changes = script
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => /^(TRUNCATE|DELETE|INSERT)/.test(line));
    expect(changes.length).toBeGreaterThan(0);
    for (const { index } of changes) {
      expect(index).toBeGreaterThan(open);
      expect(index).toBeLessThan(close);
    }
  });
});

describe('BigQuery staged loads', () => {
  it('stages a full refresh without touching the target, then publishes it once', async () => {
    const fake = fakeBigQuery();
    fake.tables.delete('ds.orders');
    await fake.destination.initialize();
    await fake.destination.ensureTable('ds', 'orders', columns, {
      loadStrategy: 'full_refresh',
      staged: true,
    });
    fake.tables.set('ds.orders', {
      exists: true,
      fields: ['id', 'title', ...SYSTEM],
      timePartitioning: { field: '_time_extracted', type: 'DAY' },
    });
    const ref = { schema: 'ds', table: 'orders', stagingSchema: 'ds', staging: STAGING };
    await fake.destination.prepareStagingTable(ref, columns);
    const loaded = await fake.destination.loadStagingFile(ref, flushedFile(), columns);
    expect(loaded.rowsAffected).toBe(3);
    expect(fake.loads).toEqual([{ table: STAGING, writeDisposition: 'WRITE_APPEND' }]);
    const beforePublish = fake.queries.map((entry) => entry.query);
    expect(beforePublish.find((query) => query.includes(STAGING))).toMatch(
      /^CREATE TABLE IF NOT EXISTS `ds`\.`_dogsled_stg_\w+` \(`id` INT64, `title` STRING, `_time_extracted` TIMESTAMP, `_dogsled_loaded_at` TIMESTAMP\) OPTIONS\(expiration_timestamp = TIMESTAMP_ADD\(CURRENT_TIMESTAMP\(\), INTERVAL 3 DAY\)\)$/
    );
    expect(
      beforePublish.some((query) => /TRUNCATE|UPDATE|CREATE OR REPLACE|DELETE/.test(query))
    ).toBe(false);

    fake.queries.length = 0;
    const published = await fake.destination.publishStagedTable(unit({ strategy: 'full_refresh' }));
    expect(published.rowsAffected).toBe(3);
    const script = fake.queries.find((entry) => entry.query.startsWith('BEGIN TRANSACTION'));
    expect(script?.query).toContain('TRUNCATE TABLE `ds`.`orders`;');
    expect(script?.query).toContain(`TRUNCATE TABLE \`ds\`.\`${STAGING}\`;`);
    expect(fake.queries.at(-1)?.query).toBe(`DROP TABLE IF EXISTS \`ds\`.\`${STAGING}\``);

    fake.tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
    fake.queries.length = 0;
    const again = await fake.destination.publishStagedTable(unit({ strategy: 'full_refresh' }));
    expect(again.rowsAffected).toBe(0);
    expect(fake.queries.map((entry) => entry.query.split(' ')[0])).toEqual(['SELECT', 'DROP']);
  });

  it('changes nothing when the staging table is already gone', async () => {
    const fake = fakeBigQuery();
    const published = await fake.destination.publishStagedTable(unit());
    expect(published.rowsAffected).toBe(0);
    expect(fake.queries).toEqual([]);
  });

  it('slices a 6,000-day backfill into two inserts inside one transaction', async () => {
    const fake = fakeBigQuery({
      staged: { rows: 10, minDate: '2010-01-01', maxDate: '2026-06-06' },
    });
    fake.tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
    await fake.destination.publishStagedTable(unit());
    const scripts = fake.queries.filter((entry) => entry.query.startsWith('BEGIN TRANSACTION'));
    expect(scripts).toHaveLength(1);
    expect(scripts[0]!.query.match(/INSERT INTO/g)).toHaveLength(2);
  });

  it('deletes REPLACE slices in the publish transaction, or alone when nothing was staged', async () => {
    const fake = fakeBigQuery();
    fake.tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
    await fake.destination.publishStagedTable(unit({ replace: { key: 'id', values: ['1', '2'] } }));
    const script = fake.queries.find((entry) => entry.query.startsWith('BEGIN TRANSACTION'));
    expect(script?.query).toContain(
      'DELETE FROM `ds`.`orders` WHERE `id` IN UNNEST(@replace_values);'
    );
    expect(script?.params).toEqual({ replace_values: ['1', '2'] });

    fake.queries.length = 0;
    await fake.destination.publishStagedTable(
      unit({ created: false, replace: { key: 'id', values: ['3'] } })
    );
    expect(fake.queries.map((entry) => entry.query)).toEqual([
      'DELETE FROM `ds`.`orders` WHERE `id` IN UNNEST(@values)',
    ]);
  });

  it('retries a transaction BigQuery cancelled for a concurrent update, under a new job ID', async () => {
    useFakeClock();
    const fake = fakeBigQuery({ abortScripts: 1 });
    fake.tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
    const publishing = fake.destination.publishStagedTable(unit());
    await vi.advanceTimersByTimeAsync(200_000);
    expect((await publishing).rowsAffected).toBe(3);
    const counts = fake.queries.filter((entry) => entry.query.startsWith('SELECT COUNT(*)'));
    // One count before each try. BigQuery said how the first job ended, so staging was not read.
    expect(counts).toHaveLength(2);
    expect(fake.executions.count).toBe(1);
    // Each try has a job ID of its own: BigQuery would refuse a second job under the first one's.
    expect(fake.sends).toHaveLength(2);
    expect(new Set(fake.sends).size).toBe(2);
  });

  it.each([
    { name: 'a full refresh', strategy: 'full_refresh' as const, replace: undefined, target: 3 },
    {
      name: 'a REPLACE delete',
      strategy: 'append' as const,
      replace: { key: 'id', values: ['1', '2'] },
      target: 6,
    },
  ])(
    'runs the script once when BigQuery ran it but its reply was lost, for $name',
    async ({ strategy, replace, target }) => {
      useFakeClock();
      const fake = fakeBigQuery({ lostReplies: 1, targetRows: 5 });
      fake.tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
      const publishing = fake.destination.publishStagedTable(
        unit({ strategy, ...(replace ? { replace } : {}) })
      );
      await vi.advanceTimersByTimeAsync(200_000);
      expect((await publishing).rowsAffected).toBe(3);
      // The loader sent the script twice, under one job ID. BigQuery refused the second send as a
      // duplicate, and the loader took the job that exists.
      expect(fake.sends).toHaveLength(2);
      expect(fake.sends[1]).toBe(fake.sends[0]);
      expect(fake.executions.count).toBe(1);
      expect(fake.warehouse.target).toBe(target);
      expect(fake.staged.rows).toBe(0);
    }
  );

  it('waits on the job that a resend finds still running, so the script runs once', async () => {
    useFakeClock();
    const fake = fakeBigQuery({ lostReplies: 1, scriptRuns: 'at poll', targetRows: 5 });
    fake.tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
    const publishing = fake.destination.publishStagedTable(unit({ strategy: 'full_refresh' }));
    await vi.advanceTimersByTimeAsync(200_000);
    expect((await publishing).rowsAffected).toBe(3);
    // The first job had not run when the resend arrived. A second job would have raced it.
    expect(fake.sends[1]).toBe(fake.sends[0]);
    expect(fake.executions.count).toBe(1);
    expect(fake.warehouse.target).toBe(3);
  });

  it('still moves the rows once when a resent script runs as a second job', async () => {
    useFakeClock();
    // A client that took no job ID from the send: the IF in the script is the second line.
    const fake = fakeBigQuery({ lostReplies: 1, ignoreJobIds: true, targetRows: 5 });
    fake.tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
    const publishing = fake.destination.publishStagedTable(unit({ strategy: 'full_refresh' }));
    await vi.advanceTimersByTimeAsync(200_000);
    expect((await publishing).rowsAffected).toBe(3);
    expect(fake.executions.count).toBe(2);
    expect(fake.warehouse.target).toBe(3);
  });

  it('waits for a script that still runs when polling it fails, and does not fail a publish that then commits', async () => {
    useFakeClock();
    const fake = fakeBigQuery({
      pollError: { error: new Error('job lookup failed'), applied: true },
      scriptRuns: 2,
    });
    fake.tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
    const publishing = fake.destination.publishStagedTable(unit());
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await publishing).rowsAffected).toBe(3);
    // Staging was full when polling failed. Read then, it would have failed the publish, and the
    // script would have committed a moment later, so the next run would append the rows again.
    expect(fake.sends).toHaveLength(1);
    expect(fake.executions.count).toBe(1);
    expect(fake.warehouse.target).toBe(8);
    expect(fake.queries.at(-1)?.query).toBe(`DROP TABLE IF EXISTS \`ds\`.\`${STAGING}\``);
  });

  it('counts a publish as done when the script committed but polling it failed', async () => {
    const fake = fakeBigQuery({
      pollError: { error: new Error('job lookup failed'), applied: true },
    });
    fake.tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
    const published = await fake.destination.publishStagedTable(unit());
    expect(published.rowsAffected).toBe(3);
    expect(fake.warehouse.target).toBe(8);
    expect(fake.queries.at(-1)?.query).toBe(`DROP TABLE IF EXISTS \`ds\`.\`${STAGING}\``);
  });

  it('fails with its own error when polling failed and staging still holds the rows', async () => {
    const fake = fakeBigQuery({
      pollError: { error: new Error('job lookup failed'), applied: false },
    });
    fake.tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
    await expect(fake.destination.publishStagedTable(unit())).rejects.toThrow(
      'BigQuery publish outcome is unknown'
    );
    expect(fake.queries.some((entry) => entry.query.startsWith('DROP TABLE'))).toBe(false);
    expect(fake.staged.rows).toBe(3);
    expect(fake.warehouse.target).toBe(5);
    // BigQuery had no such job (a 404), and that is not an answer: staging was read as well.
    const counts = fake.queries.filter((entry) => entry.query.startsWith('SELECT COUNT(*)'));
    expect(counts).toHaveLength(2);
  });

  it('reads staging when BigQuery cannot say how the job ended, and counts empty staging as published', async () => {
    useFakeClock();
    const fake = fakeBigQuery({
      pollError: { error: new Error('job lookup failed'), applied: true },
      metadataFails: true,
    });
    fake.tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
    const publishing = fake.destination.publishStagedTable(unit());
    await vi.advanceTimersByTimeAsync(PUBLISH_WAIT_NO_DEADLINE_MS + 1_000);
    expect((await publishing).rowsAffected).toBe(3);
    expect(fake.executions.count).toBe(1);
  });

  it('fails with its own error when neither the job nor staging can be read again', async () => {
    useFakeClock();
    const { logger, warn } = fakeLogger();
    const fake = fakeBigQuery({
      pollError: { error: new Error('job lookup failed'), applied: true },
      metadataFails: true,
      failRecheck: true,
      logger,
    });
    fake.tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
    const publishing = fake.destination.publishStagedTable(unit());
    const failure = expect(publishing).rejects.toThrow('BigQuery publish outcome is unknown');
    await vi.advanceTimersByTimeAsync(PUBLISH_WAIT_NO_DEADLINE_MS + 1_000);
    await failure;
    expect(warn).toHaveBeenCalledWith(
      'publish_recheck_failed',
      expect.objectContaining({ error: 'unreachable' })
    );
  });

  it('looks the job up in the location of the staging table, though none is configured', async () => {
    useFakeClock();
    const fake = fakeBigQuery({ location: 'us-central1', lostReplies: 1, targetRows: 5 });
    fake.tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
    const publishing = fake.destination.publishStagedTable(unit());
    await vi.advanceTimersByTimeAsync(200_000);
    expect((await publishing).rowsAffected).toBe(3);
    // The first send ran and lost its reply. The resend got a 409, and the job was found, because
    // it was asked for in the location of staging. A job asked for without one would answer 404.
    expect(fake.sends).toHaveLength(2);
    expect(fake.executions.count).toBe(1);
    expect(fake.warehouse.target).toBe(8);
    expect(fake.lookups).toEqual([{ id: fake.sends[0], location: 'us-central1' }]);
    const script = fake.queries.find((entry) => entry.query.startsWith('BEGIN TRANSACTION'));
    expect(script?.location).toBe('us-central1');
  });

  it('reads staging when BigQuery answers 404 for the job, and counts empty staging as published', async () => {
    // The job exists and its script ran, but a lookup in the wrong place answers 404.
    const fake = fakeBigQuery({
      pollError: { error: new Error('job lookup failed'), applied: true },
      lookupsNotFound: true,
    });
    fake.tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
    expect((await fake.destination.publishStagedTable(unit())).rowsAffected).toBe(3);
    expect(fake.executions.count).toBe(1);
    expect(fake.warehouse.target).toBe(8);
    const counts = fake.queries.filter((entry) => entry.query.startsWith('SELECT COUNT(*)'));
    expect(counts).toHaveLength(2);
  });

  it('cancels a script that still runs after the wait, so it cannot commit after the publish failed', async () => {
    useFakeClock();
    const fake = fakeBigQuery({
      pollError: { error: new Error('job lookup failed'), applied: true },
      scriptRuns: 1_000_000,
    });
    fake.tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
    const publishing = fake.destination.publishStagedTable(unit());
    const failure = expect(publishing).rejects.toThrow(
      /still ran after 30 minutes of waiting, so it was cancelled and nothing was published/
    );
    await vi.advanceTimersByTimeAsync(PUBLISH_WAIT_NO_DEADLINE_MS + 10_000);
    await failure;
    expect(fake.cancels.count).toBe(1);
    expect(fake.executions.count).toBe(0);
    expect(fake.warehouse.target).toBe(5);
    expect(fake.staged.rows).toBe(3);
    expect(fake.queries.some((entry) => entry.query.startsWith('DROP TABLE'))).toBe(false);
  });

  it('waits thirty minutes from the start of the wait, not from the start of the publish, with no deadline', async () => {
    useFakeClock();
    const fake = fakeBigQuery({
      pollError: { error: new Error('job lookup failed'), applied: true, afterMs: HOUR },
      scriptRuns: 1_000_000,
    });
    fake.tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
    const publishing = fake.destination.publishStagedTable(unit());
    const failure = expect(publishing).rejects.toThrow(/still ran after 30 minutes of waiting/);
    // The poll failed an hour in, and the wait began then.
    await vi.advanceTimersByTimeAsync(HOUR + 29 * MINUTE);
    expect(fake.cancels.count).toBe(0);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    await failure;
    expect(fake.cancels.count).toBe(1);
    expect(fake.executions.count).toBe(0);
  });

  it('waits for the time left before the deadline, less ten minutes', async () => {
    useFakeClock();
    const fake = fakeBigQuery({
      pollError: { error: new Error('job lookup failed'), applied: true },
      scriptRuns: 1_000_000,
      publishDeadlineAt: new Date(CLOCK_START + 25 * MINUTE),
    });
    fake.tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
    const publishing = fake.destination.publishStagedTable(unit());
    const failure = expect(publishing).rejects.toThrow(
      /still ran after 15 minutes of waiting, so it was cancelled and nothing was published/
    );
    await vi.advanceTimersByTimeAsync(14 * MINUTE);
    expect(fake.cancels.count).toBe(0);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    await failure;
    expect(fake.cancels.count).toBe(1);
    expect(fake.executions.count).toBe(0);
  });

  it('gives a job whose poll fails late only the time left before a far deadline', async () => {
    useFakeClock();
    // The deadline is three hours off and the poll fails after two. Worked out when the publish
    // began, the wait would be 2 h 50 min from the failure, and the cancel would come at 4 h 50.
    const fake = fakeBigQuery({
      pollError: { error: new Error('job lookup failed'), applied: true, afterMs: 2 * HOUR },
      scriptRuns: 1_000_000,
      publishDeadlineAt: new Date(CLOCK_START + 3 * HOUR),
    });
    fake.tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
    const publishing = fake.destination.publishStagedTable(unit());
    const failure = expect(publishing).rejects.toThrow(
      /still ran after 50 minutes of waiting, so it was cancelled and nothing was published/
    );
    await vi.advanceTimersByTimeAsync(2 * HOUR + 49 * MINUTE);
    expect(fake.cancels.count).toBe(0);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    await failure;
    // The cancel came at the deadline less ten minutes (2 h 50), and not at 4 h 50.
    expect(fake.cancels.count).toBe(1);
    expect(fake.executions.count).toBe(0);
    expect(fake.staged.rows).toBe(3);
  });

  it.each([
    { name: 'already past', offset: -60 * MINUTE },
    { name: 'less than the margin away', offset: 5 * MINUTE },
  ])('waits ten minutes at least, when the deadline is $name', async ({ offset }) => {
    useFakeClock();
    const fake = fakeBigQuery({
      pollError: { error: new Error('job lookup failed'), applied: true },
      scriptRuns: 1_000_000,
      publishDeadlineAt: new Date(CLOCK_START + offset),
    });
    fake.tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
    const publishing = fake.destination.publishStagedTable(unit());
    const failure = expect(publishing).rejects.toThrow(/still ran after 10 minutes of waiting/);
    await vi.advanceTimersByTimeAsync(9 * MINUTE);
    expect(fake.cancels.count).toBe(0);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    await failure;
    expect(fake.cancels.count).toBe(1);
    expect(fake.executions.count).toBe(0);
  });

  it('ends the wait by the clock, though each look takes time', async () => {
    useFakeClock();
    // A look takes twenty seconds and the pause is five. A count of 360 looks, which is thirty
    // minutes of pauses, would end at two and a half hours.
    const fake = fakeBigQuery({
      pollError: { error: new Error('job lookup failed'), applied: true },
      scriptRuns: 1_000_000,
      lookTakesMs: 20_000,
    });
    fake.tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
    const publishing = fake.destination.publishStagedTable(unit());
    const failure = expect(publishing).rejects.toThrow(/still ran after 30 minutes of waiting/);
    await vi.advanceTimersByTimeAsync(29 * MINUTE);
    expect(fake.cancels.count).toBe(0);
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    await failure;
    expect(fake.cancels.count).toBe(1);
  });

  it('counts a script as committed when the cancel arrives after it committed', async () => {
    useFakeClock();
    const fake = fakeBigQuery({
      pollError: { error: new Error('job lookup failed'), applied: true },
      scriptRuns: 1_000_000,
      cancelTooLate: true,
    });
    fake.tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
    const publishing = fake.destination.publishStagedTable(unit());
    await vi.advanceTimersByTimeAsync(PUBLISH_WAIT_NO_DEADLINE_MS + 10_000);
    expect((await publishing).rowsAffected).toBe(3);
    expect(fake.cancels.count).toBe(1);
    expect(fake.executions.count).toBe(1);
    expect(fake.warehouse.target).toBe(8);
    expect(fake.queries.at(-1)?.query).toBe(`DROP TABLE IF EXISTS \`ds\`.\`${STAGING}\``);
  });

  it('counts a job that ends as stopped after its transaction committed as published', async () => {
    useFakeClock();
    const fake = fakeBigQuery({
      pollError: { error: new Error('job lookup failed'), applied: true },
      scriptRuns: 1_000_000,
      stoppedAfterCommit: true,
    });
    fake.tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
    const publishing = fake.destination.publishStagedTable(unit());
    await vi.advanceTimersByTimeAsync(PUBLISH_WAIT_NO_DEADLINE_MS + 10_000);
    // BigQuery ended the job as `stopped`, but the transaction had committed and emptied staging.
    expect((await publishing).rowsAffected).toBe(3);
    expect(fake.cancels.count).toBe(1);
    expect(fake.executions.count).toBe(1);
    expect(fake.warehouse.target).toBe(8);
    expect(fake.staged.rows).toBe(0);
    expect(fake.queries.at(-1)?.query).toBe(`DROP TABLE IF EXISTS \`ds\`.\`${STAGING}\``);
  });

  it('waits for a cancelled job to end before it says that nothing was published', async () => {
    useFakeClock();
    const fake = fakeBigQuery({
      pollError: { error: new Error('job lookup failed'), applied: true },
      scriptRuns: 1_000_000,
      cancelTakes: 2,
    });
    fake.tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
    const publishing = fake.destination.publishStagedTable(unit());
    const failure = expect(publishing).rejects.toThrow(/was cancelled and nothing was published/);
    await vi.advanceTimersByTimeAsync(
      PUBLISH_WAIT_NO_DEADLINE_MS + PUBLISH_CANCEL_ATTEMPTS * PUBLISH_SETTLE_INTERVAL_MS
    );
    await failure;
    expect(fake.cancels.count).toBe(1);
    expect(fake.executions.count).toBe(0);
    expect(fake.warehouse.target).toBe(5);
  });

  it('returns an unknown outcome with the job identity when BigQuery refuses cancellation', async () => {
    useFakeClock();
    const { logger, warn } = fakeLogger();
    const fake = fakeBigQuery({
      pollError: { error: new Error('job lookup failed'), applied: true },
      scriptRuns: 1_000_000,
      cancelFails: true,
      logger,
    });
    fake.tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
    const publishing = fake.destination.publishStagedTable(unit());
    const failure = expect(publishing).rejects.toMatchObject({
      message: expect.stringContaining('Check the job before retrying or discarding staging.'),
      jobId: expect.stringMatching(/^dogsled-publish-/),
    });
    await vi.advanceTimersByTimeAsync(PUBLISH_WAIT_NO_DEADLINE_MS + 10_000);
    await failure;
    expect(warn).toHaveBeenCalledWith(
      'publish_cancel_failed',
      expect.objectContaining({ error: 'cancel unreachable' })
    );
    expect(fake.staged.rows).toBe(3);
  });

  it('refuses a staging table that holds more rows than the run staged', async () => {
    const fake = fakeBigQuery({ staged: { rows: 6 } });
    fake.tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
    await expect(fake.destination.publishStagedTable(unit({ rows: 3 }))).rejects.toThrow(
      /holds 6 rows, but the run staged 3, so nothing was published/
    );
    expect(fake.sends).toHaveLength(0);
    expect(fake.warehouse.target).toBe(5);
    expect(fake.queries.some((entry) => entry.query.startsWith('DROP TABLE'))).toBe(false);
  });

  it('publishes a staging table that holds the rows the run staged', async () => {
    const fake = fakeBigQuery();
    fake.tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
    expect((await fake.destination.publishStagedTable(unit({ rows: 3 }))).rowsAffected).toBe(3);
    expect(fake.executions.count).toBe(1);
  });

  it('reports the rows the run staged when staging is already empty', async () => {
    const fake = fakeBigQuery({ staged: { rows: 0 } });
    fake.tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
    expect((await fake.destination.publishStagedTable(unit({ rows: 3 }))).rowsAffected).toBe(3);
    expect(fake.sends).toHaveLength(0);
    expect(fake.queries.at(-1)?.query).toBe(`DROP TABLE IF EXISTS \`ds\`.\`${STAGING}\``);
  });

  it('does not fail a publish that committed when dropping staging fails', async () => {
    const { logger, warn } = fakeLogger();
    const fake = fakeBigQuery({ failDrop: true, logger });
    fake.tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
    expect((await fake.destination.publishStagedTable(unit())).rowsAffected).toBe(3);
    expect(warn).toHaveBeenCalledWith(
      'staging_table_drop_failed',
      expect.objectContaining({ table: STAGING })
    );

    // A rerun that finds staging empty drops it again, and a failing drop does not fail it either.
    warn.mockClear();
    expect((await fake.destination.publishStagedTable(unit())).rowsAffected).toBe(0);
    expect(warn).toHaveBeenCalledWith('staging_table_drop_failed', expect.any(Object));
    expect(fake.warehouse.target).toBe(8);
  });

  it('labels the publish job with a value BigQuery accepts', async () => {
    const fake = fakeBigQuery();
    fake.tables.set('ds.Orders', { exists: true, fields: ['id', 'title', ...SYSTEM] });
    fake.tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
    await fake.destination.publishStagedTable(unit({ table: 'Orders' }));
    const script = fake.queries.find((entry) => entry.query.startsWith('BEGIN TRANSACTION'));
    expect(script?.labels).toEqual({ dogsled_stream: 'orders', dogsled_strategy: 'append' });
  });

  it('falls back to a direct load when the role cannot create the staging table', async () => {
    const fake = fakeBigQuery({ denyCreate: true });
    await expect(
      fake.destination.prepareStagingTable(
        { schema: 'ds', table: 'orders', stagingSchema: 'ds', staging: STAGING },
        columns
      )
    ).rejects.toBeInstanceOf(StagingNotPermittedError);
  });

  it('gives the staging table a new column in one ALTER', async () => {
    const fake = fakeBigQuery();
    const ref = { schema: 'ds', table: 'orders', stagingSchema: 'ds', staging: STAGING };
    await fake.destination.prepareStagingTable(ref, columns);
    await fake.destination.prepareStagingTable(ref, [...columns, { name: 'note', type: 'string' }]);
    expect(fake.queries.at(-1)?.query).toBe(
      `ALTER TABLE \`ds\`.\`${STAGING}\` ADD COLUMN \`note\` STRING`
    );
  });

  it('lists staging tables with one catalog query', async () => {
    const fake = fakeBigQuery();
    expect(await fake.destination.listStagingTables('ds')).toEqual([
      STAGING,
      '_dogsled_stg_orders_abc',
    ]);
    expect(fake.queries[0]?.query).toBe(
      "SELECT table_name FROM `ds`.INFORMATION_SCHEMA.TABLES WHERE STARTS_WITH(table_name, '_dogsled_stg_')"
    );
  });
});

describe('BigQuery job IDs', () => {
  it('knows that a job exists by the 409, the duplicate reason or the message', () => {
    expect(isBigQueryJobExists({ code: 409 })).toBe(true);
    expect(isBigQueryJobExists({ errors: [{ reason: 'duplicate' }] })).toBe(true);
    expect(isBigQueryJobExists(new Error('Already Exists: Job example:US.dogsled-publish-1'))).toBe(
      true
    );
    expect(isBigQueryJobExists({ code: 403 })).toBe(false);
    expect(isBigQueryJobExists(new Error('socket hang up'))).toBe(false);
  });
});

describe('BigQuery permission errors', () => {
  it('reads accessDenied as a missing permission, and any other 403 as a failure', () => {
    expect(isBigQueryPermissionDenied({ code: 403, errors: [{ reason: 'accessDenied' }] })).toBe(
      true
    );
    expect(isBigQueryPermissionDenied(new Error('Access Denied: Dataset ds: no permission'))).toBe(
      true
    );
    expect(
      isBigQueryPermissionDenied({ code: 403, errors: [{ reason: 'rateLimitExceeded' }] })
    ).toBe(false);
    expect(isBigQueryPermissionDenied({ code: 403, message: 'Quota exceeded' })).toBe(false);
    expect(isBigQueryPermissionDenied({ code: 403 })).toBe(false);
  });

  it('fails a staging table on a quota 403 instead of loading straight into the target', async () => {
    const quota = Object.assign(new Error('Project is over its daily limit'), {
      code: 403,
      errors: [{ reason: 'dailyLimitExceeded' }],
    });
    const fake = fakeBigQuery({ createError: quota });
    const failure = await fake.destination
      .prepareStagingTable(
        { schema: 'ds', table: 'orders', stagingSchema: 'ds', staging: STAGING },
        columns
      )
      .catch((error: unknown) => error);
    expect(failure).not.toBeInstanceOf(StagingNotPermittedError);
    expect(failure).toMatchObject({ message: 'Project is over its daily limit' });
  });
});

describe('BigQuery job labels', () => {
  it('lowercases a value, replaces other characters and keeps at most 63', () => {
    expect(bigQueryLabelValue('Orders')).toBe('orders');
    expect(bigQueryLabelValue('My_Table-1')).toBe('my_table-1');
    expect(bigQueryLabelValue('a b.c')).toBe('a_b_c');
    expect(bigQueryLabelValue('T'.repeat(100))).toBe('t'.repeat(63));
  });
});

describe('BigQuery loads that are not staged, through the staging class', () => {
  /** A truncate-then-append sequence, and everything the destination asked BigQuery for. */
  async function sequence(make: (client: BigQueryClientLike) => BigQueryDestination) {
    const fake = fakeBigQuery();
    fake.tables.delete('ds.orders');
    const destination = make(fake.client);
    await destination.initialize();
    await destination.ensureTable('ds', 'orders', columns, { loadStrategy: 'full_refresh' });
    const file = flushedFile();
    await destination.loadAndFinalize('ds', 'orders', file, columns, 'full_refresh', []);
    await destination.loadAndFinalize('ds', 'orders', file, columns, 'full_refresh', []);
    await destination.loadAndFinalize('ds', 'orders', file, columns, 'append', []);
    return { queries: fake.queries.map((entry) => entry.query), loads: fake.loads };
  }

  it('asks BigQuery for exactly what the base class asks for, and stages nothing', async () => {
    const plain = await sequence(
      (client) => new BigQueryDestination({ datasetId: 'ds', client, stagingFormat: 'jsonl' })
    );
    const staging = await sequence(
      (client) =>
        new BigQueryStagingDestination({ datasetId: 'ds', client, stagingFormat: 'jsonl' })
    );
    expect(staging).toEqual(plain);
    expect(plain.loads.map((load) => load.writeDisposition)).toEqual([
      'WRITE_TRUNCATE',
      'WRITE_APPEND',
      'WRITE_APPEND',
    ]);
    expect(plain.queries.some((query) => query.includes('_dogsled_stg_'))).toBe(false);
  });
});
