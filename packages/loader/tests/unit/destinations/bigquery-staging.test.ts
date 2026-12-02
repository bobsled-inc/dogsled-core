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
  isBigQueryPermissionDenied,
} from '../../../src/runtime/destinations/bigquery-staging.js';
import { StagingNotPermittedError } from '../../../src/runtime/destinations/database.js';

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
    abortScripts?: number;
    /** Scripts BigQuery runs but whose reply the network loses: it resends them. */
    lostReplies?: number;
    /** What polling a publish script reports; `applied` says whether the script ran first. */
    pollError?: { error: Error; applied: boolean };
    failDrop?: boolean;
    /** The count that looks at staging again after a failed publish cannot be answered. */
    failRecheck?: boolean;
    logger?: LoaderLogger;
  } = {}
) {
  const queries: Array<{
    query: string;
    params?: Record<string, unknown>;
    labels?: Record<string, string>;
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
  const createQueryJob = async (request: {
    query: string;
    params?: Record<string, unknown>;
    labels?: Record<string, string>;
  }): Promise<[BigQueryJobLike]> => {
    queries.push({
      query: request.query,
      ...(request.params ? { params: request.params } : {}),
      ...(request.labels ? { labels: request.labels } : {}),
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
      if (aborts > 0) {
        aborts -= 1;
        return [
          job(
            [],
            new Error('Transaction is aborted due to concurrent update against table ds.orders')
          ),
        ];
      }
      if (options.pollError?.applied !== false) {
        runScript(query, request.params);
      }
      if (lostReplies > 0) {
        lostReplies -= 1;
        throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      }
      if (options.pollError) {
        return [job([], options.pollError.error)];
      }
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
  };
  const destination = new BigQueryStagingDestination({
    datasetId: 'ds',
    client,
    stagingFormat: 'jsonl',
    ...(options.logger ? { logger: options.logger } : {}),
  });
  return { destination, client, queries, loads, tables, staged, warehouse };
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

  it('retries a transaction BigQuery cancelled for a concurrent update, after checking again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const fake = fakeBigQuery({ abortScripts: 1 });
    fake.tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
    const publishing = fake.destination.publishStagedTable(unit());
    await vi.advanceTimersByTimeAsync(200_000);
    expect((await publishing).rowsAffected).toBe(3);
    const counts = fake.queries.filter((entry) => entry.query.startsWith('SELECT COUNT(*)'));
    const scripts = fake.queries.filter((entry) => entry.query.startsWith('BEGIN TRANSACTION'));
    // One count before each try, and one after the cancelled script found staging still full.
    expect(counts).toHaveLength(3);
    expect(scripts).toHaveLength(2);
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
    'keeps what $name published when BigQuery ran the script but its reply was lost',
    async ({ strategy, replace, target }) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const fake = fakeBigQuery({ lostReplies: 1, targetRows: 5 });
      fake.tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
      const publishing = fake.destination.publishStagedTable(
        unit({ strategy, ...(replace ? { replace } : {}) })
      );
      await vi.advanceTimersByTimeAsync(200_000);
      expect((await publishing).rowsAffected).toBe(3);
      const scripts = fake.queries.filter((entry) => entry.query.startsWith('BEGIN TRANSACTION'));
      // The client sent the script twice, under two job IDs. The second send found staging empty.
      expect(scripts).toHaveLength(2);
      expect(fake.warehouse.target).toBe(target);
      expect(fake.staged.rows).toBe(0);
    }
  );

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
    await expect(fake.destination.publishStagedTable(unit())).rejects.toThrow('job lookup failed');
    expect(fake.queries.some((entry) => entry.query.startsWith('DROP TABLE'))).toBe(false);
    expect(fake.staged.rows).toBe(3);
    expect(fake.warehouse.target).toBe(5);
  });

  it('fails with its own error when staging cannot be read again either', async () => {
    const { logger, warn } = fakeLogger();
    const fake = fakeBigQuery({
      pollError: { error: new Error('job lookup failed'), applied: true },
      failRecheck: true,
      logger,
    });
    fake.tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
    await expect(fake.destination.publishStagedTable(unit())).rejects.toThrow('job lookup failed');
    expect(warn).toHaveBeenCalledWith(
      'publish_recheck_failed',
      expect.objectContaining({ error: 'unreachable' })
    );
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
