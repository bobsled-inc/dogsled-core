import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  ClickHouseStagingDestination,
  exchangeComment,
  parseExchangeComment,
  SLICES_DELETED_COMMENT,
} from '../../../src/runtime/destinations/clickhouse-staging.js';
import { StagingNotPermittedError } from '../../../src/runtime/destinations/database.js';

import type { ClickHouseClientLike } from '../../../src/runtime/destinations/clickhouse.js';
import type { StagedTablePublish } from '../../../src/runtime/destinations/database.js';
import type { SchemaColumn } from '@bobsled-inc/protocol';

const columns: SchemaColumn[] = [
  { name: 'id', type: 'integer', primary_key: true },
  { name: 'doc', type: 'string' },
];
const STAGING = '_dogsled_stg_20261130_0123456789ab_orders';
const TARGET_SQL = '`analytics`.`orders`';
const STAGING_SQL = `\`analytics\`.\`${STAGING}\``;

interface FakeTable {
  engine: string;
  comment: string;
  sortingKey: string;
  partitions: string[];
  /** Partitions whose parts came from staging. */
  fromStaging: string[];
  columns: Array<[string, string]>;
  dependencies: string[];
}

/** A ClickHouse server that keeps tables, partitions and comments, and logs every statement. */
function fakeClickHouse(
  options: { databaseEngine?: string; dependencies?: string[]; skewKeys?: boolean } = {}
) {
  const statements: string[] = [];
  const failOnce = new Set<string>();
  const tables = new Map<string, FakeTable>([
    [
      'orders',
      {
        engine: 'MergeTree',
        comment: "orders' table",
        sortingKey: 'id',
        partitions: ['202609', '202610'],
        fromStaging: [],
        columns: [
          ['id', 'Nullable(Int64)'],
          ['doc', 'Nullable(String)'],
        ],
        dependencies: options.dependencies ?? [],
      },
    ],
  ]);
  const name = (qualified: string) => qualified.split('.')[1]!.replaceAll('`', '');
  const literal = (text: string) => text.replace(/\\'/g, "'");
  const respond = (query: string): Array<Record<string, unknown>> => {
    if (query.startsWith('SELECT 1 FROM system.tables')) {
      const table = /name = '([^']+)'/.exec(query)![1]!;
      return tables.has(table) ? [{ '1': 1 }] : [];
    }
    if (query.includes('FROM system.tables WHERE database') && query.includes(' IN (')) {
      return [...tables]
        .filter(([table]) => query.includes(`'${table}'`))
        .map(([table, info]) => ({
          name: table,
          engine: info.engine,
          comment: info.comment,
          partition_key: 'toYYYYMM(updated_at)',
          sorting_key: info.sortingKey,
          primary_key: info.sortingKey,
          storage_policy: 'default',
          dependencies_table: info.dependencies,
        }));
    }
    if (query.startsWith('SELECT count() AS staged FROM')) {
      return [{ staged: String((tables.get(STAGING)?.partitions.length ?? 0) * 10) }];
    }
    if (query.startsWith('SELECT engine FROM system.databases')) {
      return [{ engine: options.databaseEngine ?? 'Atomic' }];
    }
    if (query.includes('FROM system.parts')) {
      const table = /table = '([^']+)'/.exec(query)![1]!;
      return (tables.get(table)?.partitions ?? []).map((id) => ({ partition_id: id }));
    }
    if (query.includes('FROM system.columns')) {
      const table = /table = '([^']+)'/.exec(query)![1]!;
      return (tables.get(table)?.columns ?? []).map(([column, type]) => ({ name: column, type }));
    }
    if (query.includes("startsWith(name, '_dogsled_stg_')")) {
      return [...tables.keys()]
        .filter((table) => table.startsWith('_dogsled_stg_'))
        .map((table) => ({ name: table }));
    }
    return [];
  };
  const apply = (query: string): void => {
    const failure = [...failOnce].find((prefix) => query.startsWith(prefix));
    if (failure) {
      failOnce.delete(failure);
      throw new Error(`lost connection during ${failure}`);
    }
    let match: RegExpExecArray | null;
    if ((match = /^CREATE TABLE IF NOT EXISTS (\S+) AS (\S+)$/.exec(query))) {
      const source = tables.get(name(match[2]!))!;
      tables.set(name(match[1]!), {
        ...structuredClone(source),
        comment: '',
        partitions: [],
        fromStaging: [],
        dependencies: [],
        ...(options.skewKeys ? { sortingKey: 'doc' } : {}),
      });
    } else if (
      (match = /^ALTER TABLE (\S+) MOVE PARTITION ID '([^']+)' TO TABLE (\S+)$/.exec(query))
    ) {
      const from = tables.get(name(match[1]!))!;
      from.partitions = from.partitions.filter((id) => id !== match![2]);
      const into = tables.get(name(match[3]!))!;
      if (!into.partitions.includes(match[2]!)) into.partitions.push(match[2]!);
      into.fromStaging.push(match[2]!);
    } else if (
      (match = /^ALTER TABLE (\S+) REPLACE PARTITION ID '([^']+)' FROM (\S+)$/.exec(query))
    ) {
      const into = tables.get(name(match[1]!))!;
      if (!into.partitions.includes(match[2]!)) into.partitions.push(match[2]!);
      into.fromStaging.push(match[2]!);
    } else if ((match = /^ALTER TABLE (\S+) DROP PARTITION ID '([^']+)'$/.exec(query))) {
      const from = tables.get(name(match[1]!))!;
      from.partitions = from.partitions.filter((id) => id !== match![2]);
      from.fromStaging = from.fromStaging.filter((id) => id !== match![2]);
    } else if ((match = /^EXCHANGE TABLES (\S+) AND (\S+)$/.exec(query))) {
      const left = tables.get(name(match[1]!))!;
      tables.set(name(match[1]!), tables.get(name(match[2]!))!);
      tables.set(name(match[2]!), left);
    } else if ((match = /^DROP TABLE IF EXISTS (\S+)$/.exec(query))) {
      tables.delete(name(match[1]!));
    } else if ((match = /^ALTER TABLE (\S+) MODIFY COMMENT '(.*)'$/.exec(query))) {
      tables.get(name(match[1]!))!.comment = literal(match[2]!);
    } else if ((match = /^ALTER TABLE (\S+) ADD COLUMN `([^`]+)` (.+)$/.exec(query))) {
      tables.get(name(match[1]!))!.columns.push([match[2]!, match[3]!]);
    }
  };
  const client: ClickHouseClientLike = {
    query: async ({ query }) => {
      statements.push(query);
      return { json: async () => respond(query) };
    },
    exec: async ({ query }) => {
      statements.push(query);
      apply(query);
    },
    insert: async ({ table, values }) => {
      statements.push(`INSERT ${table} ${values.length}`);
    },
    close: async () => undefined,
  };
  const destination = new ClickHouseStagingDestination({
    host: 'localhost',
    database: 'analytics',
    connectionFactory: async () => client,
  });
  return { destination, statements, tables, failOnce };
}

const ref = { schema: 'analytics', table: 'orders', stagingSchema: 'analytics', staging: STAGING };
const unit = (overrides: Partial<StagedTablePublish> = {}): StagedTablePublish => ({
  ...ref,
  strategy: 'append',
  created: true,
  ...overrides,
});

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function staged(fake: ReturnType<typeof fakeClickHouse>, partitions = ['202610', '202611']) {
  await fake.destination.initialize();
  await fake.destination.prepareStagingTable(ref, columns);
  fake.tables.get(STAGING)!.partitions = [...partitions];
  fake.statements.length = 0;
}

describe('ClickHouse staged loads', () => {
  it('loads staging in inserts of up to 10,000 rows', async () => {
    const fake = fakeClickHouse();
    await fake.destination.initialize();
    await fake.destination.prepareStagingTable(ref, columns);
    expect(fake.statements).toContain(`CREATE TABLE IF NOT EXISTS ${STAGING_SQL} AS ${TARGET_SQL}`);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-staging-'));
    tempDirs.push(dir);
    const file = path.join(dir, 'orders-1.jsonl');
    fs.writeFileSync(
      file,
      Array.from({ length: 25_000 }, (_, id) => JSON.stringify({ id, doc: 'a' })).join('\n')
    );
    expect((await fake.destination.loadStagingFile(ref, file, columns)).rowsAffected).toBe(25_000);
    expect(fake.statements.filter((statement) => statement.startsWith('INSERT'))).toEqual([
      `INSERT ${STAGING_SQL} 10000`,
      `INSERT ${STAGING_SQL} 10000`,
      `INSERT ${STAGING_SQL} 5000`,
    ]);
    expect(fake.statements.some((statement) => /TRUNCATE|DELETE/.test(statement))).toBe(false);
  });

  it('moves staged partitions, deletes REPLACE slices once, and a retry moves the rest', async () => {
    const fake = fakeClickHouse();
    await staged(fake);
    fake.failOnce.add(`ALTER TABLE ${STAGING_SQL} MOVE PARTITION ID '202611'`);
    const replace = { key: 'doc', values: ['a'] };
    await expect(fake.destination.publishStagedTable(unit({ replace }))).rejects.toThrow(
      'lost connection'
    );
    expect(fake.tables.get(STAGING)!.comment).toBe(SLICES_DELETED_COMMENT);
    await fake.destination.publishStagedTable(unit({ replace }));
    expect(fake.statements.filter((statement) => statement.includes('DELETE WHERE'))).toHaveLength(
      1
    );
    expect(fake.tables.has(STAGING)).toBe(false);
    expect(fake.tables.get('orders')).toMatchObject({
      partitions: ['202609', '202610', '202611'],
      fromStaging: ['202610', '202611'],
    });
  });

  it('swaps a full refresh in once, and gives the target its own comment back', async () => {
    const fake = fakeClickHouse();
    await staged(fake);
    fake.failOnce.add(`DROP TABLE IF EXISTS ${STAGING_SQL}`);
    await expect(
      fake.destination.publishStagedTable(unit({ strategy: 'full_refresh' }))
    ).rejects.toThrow('lost connection');
    expect(parseExchangeComment(fake.tables.get('orders')!.comment)?.staging).toBe(STAGING);
    await fake.destination.publishStagedTable(unit({ strategy: 'full_refresh' }));
    expect(fake.statements.filter((statement) => statement.startsWith('EXCHANGE'))).toEqual([
      `EXCHANGE TABLES ${TARGET_SQL} AND ${STAGING_SQL}`,
    ]);
    expect(fake.tables.get('orders')).toMatchObject({
      comment: "orders' table",
      partitions: ['202610', '202611'],
    });
    expect(fake.tables.has(STAGING)).toBe(false);
  });

  it('replaces partitions one by one where the database cannot exchange tables', async () => {
    const fake = fakeClickHouse({ databaseEngine: 'Ordinary' });
    await staged(fake);
    await fake.destination.publishStagedTable(unit({ strategy: 'full_refresh' }));
    expect(fake.tables.get('orders')).toMatchObject({
      partitions: ['202610', '202611'],
      fromStaging: ['202610', '202611'],
    });
    expect(fake.statements).toContain(`ALTER TABLE ${TARGET_SQL} DROP PARTITION ID '202609'`);
    expect(fake.statements.some((statement) => statement.startsWith('EXCHANGE'))).toBe(false);
  });

  it('loads straight into a target that feeds materialized views', async () => {
    const fake = fakeClickHouse({ dependencies: ['orders_daily'] });
    await fake.destination.initialize();
    await expect(fake.destination.prepareStagingTable(ref, columns)).rejects.toBeInstanceOf(
      StagingNotPermittedError
    );
    expect(fake.statements.some((statement) => statement.startsWith('CREATE TABLE'))).toBe(false);
  });

  it('drops a staging table that did not get the target keys', async () => {
    const fake = fakeClickHouse({ skewKeys: true });
    await fake.destination.initialize();
    await expect(fake.destination.prepareStagingTable(ref, columns)).rejects.toBeInstanceOf(
      StagingNotPermittedError
    );
    expect(fake.tables.has(STAGING)).toBe(false);
  });

  it('gives staging the target columns that a later schema added', async () => {
    const fake = fakeClickHouse();
    await staged(fake);
    fake.tables.get('orders')!.columns.push(['note', 'Nullable(String)']);
    await fake.destination.prepareStagingTable(ref, columns);
    expect(fake.statements.at(-1)).toBe(
      `ALTER TABLE ${STAGING_SQL} ADD COLUMN \`note\` Nullable(String)`
    );
  });

  it('restores a swapped target comment when staging is already gone', async () => {
    const fake = fakeClickHouse();
    await fake.destination.initialize();
    fake.tables.get('orders')!.comment = exchangeComment(STAGING, 'kept');
    expect((await fake.destination.publishStagedTable(unit())).rowsAffected).toBe(0);
    expect(fake.tables.get('orders')!.comment).toBe('kept');
  });
});
