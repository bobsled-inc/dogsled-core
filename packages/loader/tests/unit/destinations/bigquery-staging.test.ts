import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  BigQueryStagingDestination,
  bigQueryPublishSlices,
  buildBigQueryPublishScript,
} from '../../../src/runtime/destinations/bigquery-staging.js';
import { StagingNotPermittedError } from '../../../src/runtime/destinations/database.js';

import type {
  BigQueryClientLike,
  BigQueryJobLike,
  BigQueryTableLike,
} from '../../../src/runtime/destinations/bigquery.js';
import type { StagedTablePublish } from '../../../src/runtime/destinations/database.js';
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

/** A BigQuery client that records every query and load, and answers like the service. */
function fakeBigQuery(
  options: {
    staged?: { rows: number; minDate?: string; maxDate?: string };
    denyCreate?: boolean;
    abortScripts?: number;
  } = {}
) {
  const queries: Array<{ query: string; params?: Record<string, unknown> }> = [];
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
  let aborts = options.abortScripts ?? 0;
  const job = (rows: Record<string, unknown>[] = [], error?: Error): BigQueryJobLike => ({
    getQueryResults: () => (error ? Promise.reject(error) : Promise.resolve([rows])),
  });
  const createQueryJob = async (request: {
    query: string;
    params?: Record<string, unknown>;
  }): Promise<[BigQueryJobLike]> => {
    queries.push({ query: request.query, ...(request.params ? { params: request.params } : {}) });
    const { query } = request;
    if (query.startsWith('CREATE TABLE IF NOT EXISTS `ds`.`_dogsled_stg_')) {
      if (options.denyCreate) {
        return [job([], Object.assign(new Error('Access Denied: Table ds'), { code: 403 }))];
      }
      tables.set(`ds.${STAGING}`, { exists: true, fields: ['id', 'title', ...SYSTEM] });
    } else if (query.startsWith('SELECT COUNT(*) AS staged')) {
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
      staged.rows = 0;
    } else if (query.startsWith('DROP TABLE IF EXISTS')) {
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
  });
  return { destination, queries, loads, tables, staged };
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
      'DELETE FROM `ds`.`orders` WHERE `doc_id` IN UNNEST(@replace_values);',
      'INSERT INTO `ds`.`orders` (`id`, `_time_extracted`, `_dogsled_loaded_at`) SELECT `id`, `_time_extracted`, CURRENT_TIMESTAMP() FROM `ds`.`stg`;',
      'TRUNCATE TABLE `ds`.`stg`;',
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
    expect(refresh).toContain('BEGIN TRANSACTION;\nTRUNCATE TABLE `ds`.`orders`;\n');
    expect(refresh).not.toContain('DELETE FROM');
    expect(refresh.match(/INSERT INTO/g)).toHaveLength(2);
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
    expect(counts).toHaveLength(2);
    expect(scripts).toHaveLength(2);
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
