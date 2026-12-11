import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ClickHouseStagingDestination,
  exchangeComment,
  isClickHouseSyntaxError,
  parseExchangeComment,
  SLICES_DELETED_COMMENT,
} from '../../../src/runtime/destinations/clickhouse-staging.js';
import { StagingNotPermittedError } from '../../../src/runtime/destinations/database.js';

import type { ClickHouseClientLike } from '../../../src/runtime/destinations/clickhouse.js';
import type { StagedTablePublish } from '../../../src/runtime/destinations/database.js';
import type { LoaderLogger } from '../../../src/runtime/logger.js';
import type { SchemaColumn } from '@bobsled-inc/protocol';

const columns: SchemaColumn[] = [
  { name: 'id', type: 'integer', primary_key: true },
  { name: 'doc', type: 'string' },
];
const STAGING = '_dogsled_stg_20261130_0123456789ab_orders';
const TARGET_SQL = '`analytics`.`orders`';
const STAGING_SQL = `\`analytics\`.\`${STAGING}\``;
/** What publish asks of the user on each table, as `CHECK GRANT` names it. */
const PRIVILEGES =
  'SELECT, INSERT, CREATE TABLE, DROP TABLE, ALTER DELETE, ALTER MOVE PARTITION, ' +
  'ALTER MODIFY COMMENT, ALTER ADD COLUMN, ALTER MODIFY COLUMN';

interface FakeTable {
  engine: string;
  comment: string;
  sortingKey: string;
  partitions: string[];
  /** Partitions whose parts came from staging. */
  fromStaging: string[];
  columns: Array<[string, string]>;
  dependencies: string[];
  /** The rows the table holds, when they are not the ten of each partition. */
  rows?: number;
}

/**
 * A ClickHouse server that keeps tables, partitions and comments, and logs every statement. A
 * statement can fail before it changes anything (`failOnce`), or run and then lose its reply
 * (`loseReply`), as a dropped connection does.
 */
function fakeClickHouse(
  options: {
    databaseEngine?: string;
    dependencies?: string[];
    skewKeys?: boolean;
    /** The target's table engine. */
    engine?: string;
    /** Privileges that CHECK GRANT answers 0 for. */
    denied?: string[];
    /** A server that does not know CHECK GRANT. */
    noCheckGrant?: boolean;
    /** The vector index expressions of each table, by table name. */
    vectorIndexes?: Record<string, string[]>;
    /** MOVE PARTITION leaves the parts in staging, as it would for rows it did not list. */
    stuck?: boolean;
    logger?: LoaderLogger;
  } = {}
) {
  const statements: string[] = [];
  const grantChecks: Array<{ query: string; stagingExisted: boolean }> = [];
  const failOnce = new Set<string>();
  const loseReply = new Set<string>();
  /** A statement that runs, and whose reply then fails with an error that is not a network one. */
  const applyThenFail = new Set<string>();
  /** A statement that the server refuses for lack of a privilege, before it changes anything. */
  const accessDenied = new Set<string>();
  const denied = new Set(options.denied ?? []);
  const tables = new Map<string, FakeTable>([
    [
      'orders',
      {
        engine: options.engine ?? 'MergeTree',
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
    const counting = /^SELECT count\(\) AS (\w+) FROM (\S+)$/.exec(query);
    if (counting) {
      const table = tables.get(name(counting[2]!));
      return [{ [counting[1]!]: String(table?.rows ?? (table?.partitions.length ?? 0) * 10) }];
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
      if (!options.stuck) from.partitions = from.partitions.filter((id) => id !== match![2]);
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
    query: async ({ query, query_params }) => {
      statements.push(query);
      if (query.includes('FROM system.data_skipping_indices')) {
        const table = String(query_params?.['p1']);
        return {
          json: async () => (options.vectorIndexes?.[table] ?? []).map((expr) => ({ expr })),
        };
      }
      const failure = [...failOnce].find((prefix) => query.startsWith(prefix));
      if (failure) {
        failOnce.delete(failure);
        throw new Error(`lost connection during ${failure}`);
      }
      return { json: async () => respond(query) };
    },
    exec: async ({ query }) => {
      statements.push(query);
      if ([...accessDenied].some((prefix) => query.startsWith(prefix))) {
        throw Object.assign(new Error('ACCESS_DENIED: Not enough privileges'), {
          code: '497',
          type: 'ACCESS_DENIED',
        });
      }
      apply(query);
      const lost = [...loseReply].find((prefix) => query.startsWith(prefix));
      if (lost) {
        loseReply.delete(lost);
        throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      }
      const closed = [...applyThenFail].find((prefix) => query.startsWith(prefix));
      if (closed) {
        applyThenFail.delete(closed);
        throw new Error(`the server closed the connection after ${closed}`);
      }
    },
    execText: async ({ query }) => {
      const asked = /^CHECK GRANT (.+) ON (\S+)$/.exec(query);
      if (options.noCheckGrant || !asked) {
        throw Object.assign(new Error('Syntax error: failed at position 1 (CHECK)'), {
          code: '62',
          type: 'SYNTAX_ERROR',
        });
      }
      grantChecks.push({ query, stagingExisted: tables.has(STAGING) });
      return asked[1]!.split(', ').some((privilege) => denied.has(privilege)) ? '0\n' : '1\n';
    },
    insert: async ({ table, values }) => {
      statements.push(`INSERT ${table} ${values.length}`);
    },
    close: async () => undefined,
  };
  /** A destination of its own over the same server, as a new process of the same run makes. */
  const build = () =>
    new ClickHouseStagingDestination({
      host: 'localhost',
      database: 'analytics',
      connectionFactory: async () => client,
      ...(options.logger ? { logger: options.logger } : {}),
    });
  return {
    destination: build(),
    restart: build,
    statements,
    grantChecks,
    tables,
    failOnce,
    loseReply,
    applyThenFail,
    accessDenied,
  };
}

function fakeLogger() {
  const warn = vi.fn();
  const logger: LoaderLogger = { info: vi.fn(), warn, error: vi.fn(), metric: vi.fn() };
  return { logger, warn };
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

const created = (fake: ReturnType<typeof fakeClickHouse>) =>
  fake.statements.some((statement) => statement.startsWith('CREATE TABLE'));

describe('ClickHouse staged loads', () => {
  it('reads the target table for the vector index, not the staging table', async () => {
    const fake = fakeClickHouse({ vectorIndexes: { orders: ['`embedding`'] } });
    await fake.destination.initialize();
    await fake.destination.prepareStagingTable(ref, columns);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-staging-'));
    tempDirs.push(dir);
    const file = path.join(dir, 'orders-1.jsonl');
    fs.writeFileSync(file, JSON.stringify({ id: 1, doc: 'a', embedding: null }));
    await expect(
      fake.destination.loadStagingFile(ref, file, [
        ...columns,
        { name: 'embedding', type: 'vector', dimension: 3 },
      ])
    ).rejects.toMatchObject({ exitCode: 2 });
  });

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
    expect(fake.statements.some((statement) => /TRUNCATE|DELETE WHERE/.test(statement))).toBe(
      false
    );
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

  it('keeps staging when rows are left in it after its partitions moved', async () => {
    const fake = fakeClickHouse({ stuck: true });
    await staged(fake);
    await expect(fake.destination.publishStagedTable(unit())).rejects.toThrow(
      /still holds 20 rows after its partitions moved/
    );
    expect(fake.tables.has(STAGING)).toBe(true);
    expect(fake.statements.some((statement) => statement.startsWith('DROP TABLE'))).toBe(false);
  });

  it('swaps a full refresh in once, and gives the target its own comment back', async () => {
    const fake = fakeClickHouse();
    await staged(fake);
    expect(
      (await fake.destination.publishStagedTable(unit({ strategy: 'full_refresh' }))).rowsAffected
    ).toBe(20);
    expect(fake.statements.filter((statement) => statement.startsWith('EXCHANGE'))).toEqual([
      `EXCHANGE TABLES ${TARGET_SQL} AND ${STAGING_SQL}`,
    ]);
    expect(fake.tables.get('orders')).toMatchObject({
      comment: "orders' table",
      partitions: ['202610', '202611'],
    });
    expect(fake.tables.has(STAGING)).toBe(false);
  });

  it('does not fail a swap when the drop after it fails, and a rerun does not swap back', async () => {
    const { logger, warn } = fakeLogger();
    const fake = fakeClickHouse({ logger });
    await staged(fake);
    fake.failOnce.add(`DROP TABLE IF EXISTS ${STAGING_SQL}`);
    const published = await fake.destination.publishStagedTable(unit({ strategy: 'full_refresh' }));
    expect(published.rowsAffected).toBe(20);
    expect(warn).toHaveBeenCalledWith(
      'staging_table_drop_failed',
      expect.objectContaining({ table: STAGING })
    );
    // The old table is still under the staging name, which holds its old rows, not the new ones.
    // So the marker stays on the target: it alone tells a rerun that the swap happened.
    expect(fake.tables.has(STAGING)).toBe(true);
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

  it('reports the rows of the new target when a rerun finds the tables swapped', async () => {
    const fake = fakeClickHouse();
    await staged(fake, ['202610', '202611', '202612']);
    fake.failOnce.add(`DROP TABLE IF EXISTS ${STAGING_SQL}`);
    const first = await fake.destination.publishStagedTable(unit({ strategy: 'full_refresh' }));
    expect(first.rowsAffected).toBe(30);
    // The staging name holds the old table now, with two partitions; the new rows have three.
    const rerun = await fake.destination.publishStagedTable(unit({ strategy: 'full_refresh' }));
    expect(rerun.rowsAffected).toBe(30);
  });

  it('does not fail a swap when giving the target its comment back fails, and a rerun does it', async () => {
    const { logger, warn } = fakeLogger();
    const fake = fakeClickHouse({ logger });
    await staged(fake);
    fake.failOnce.add(`ALTER TABLE ${TARGET_SQL} MODIFY COMMENT`);
    const published = await fake.destination.publishStagedTable(unit({ strategy: 'full_refresh' }));
    expect(published.rowsAffected).toBe(20);
    expect(warn).toHaveBeenCalledWith(
      'publish_comment_restore_failed',
      expect.objectContaining({ table: TARGET_SQL })
    );
    expect(fake.tables.has(STAGING)).toBe(false);
    expect(parseExchangeComment(fake.tables.get('orders')!.comment)?.staging).toBe(STAGING);

    expect((await fake.destination.publishStagedTable(unit())).rowsAffected).toBe(0);
    expect(fake.tables.get('orders')!.comment).toBe("orders' table");
    expect(fake.statements.filter((statement) => statement.startsWith('EXCHANGE'))).toHaveLength(1);
  });

  it('does not fail a replace by partitions when the drop after it fails, and a rerun finishes', async () => {
    const { logger, warn } = fakeLogger();
    const fake = fakeClickHouse({ databaseEngine: 'Ordinary', logger });
    await staged(fake);
    fake.failOnce.add(`DROP TABLE IF EXISTS ${STAGING_SQL}`);
    const published = await fake.destination.publishStagedTable(unit({ strategy: 'full_refresh' }));
    expect(published.rowsAffected).toBe(20);
    expect(warn).toHaveBeenCalledWith('staging_table_drop_failed', expect.any(Object));
    expect(fake.tables.get('orders')!.partitions).toEqual(['202610', '202611']);
    expect(fake.tables.has(STAGING)).toBe(true);

    await fake.destination.publishStagedTable(unit({ strategy: 'full_refresh' }));
    expect(fake.tables.get('orders')!.partitions).toEqual(['202610', '202611']);
    expect(fake.tables.has(STAGING)).toBe(false);
  });

  it('does not fail an append when the drop after the moves fails, and a rerun moves nothing', async () => {
    const { logger, warn } = fakeLogger();
    const fake = fakeClickHouse({ logger });
    await staged(fake);
    fake.failOnce.add(`DROP TABLE IF EXISTS ${STAGING_SQL}`);
    expect((await fake.destination.publishStagedTable(unit())).rowsAffected).toBe(20);
    expect(warn).toHaveBeenCalledWith('staging_table_drop_failed', expect.any(Object));
    expect(fake.tables.get(STAGING)!.partitions).toEqual([]);

    expect((await fake.destination.publishStagedTable(unit())).rowsAffected).toBe(0);
    expect(
      fake.statements.filter((statement) => statement.includes('MOVE PARTITION'))
    ).toHaveLength(2);
    expect(fake.tables.has(STAGING)).toBe(false);
  });

  it('counts an append as published when the last move ran but its reply failed', async () => {
    const fake = fakeClickHouse();
    await staged(fake);
    // Empty staging says every partition moved. A move that ran leaves nothing to send again.
    fake.applyThenFail.add(`ALTER TABLE ${STAGING_SQL} MOVE PARTITION ID '202611'`);
    expect((await fake.destination.publishStagedTable(unit())).rowsAffected).toBe(20);
    expect(fake.tables.get('orders')).toMatchObject({
      partitions: ['202609', '202610', '202611'],
      fromStaging: ['202610', '202611'],
    });
    expect(
      fake.statements.filter((statement) => statement.includes('MOVE PARTITION'))
    ).toHaveLength(2);
    expect(fake.tables.has(STAGING)).toBe(false);
  });

  it('fails with its own error when a move failed and staging still holds partitions', async () => {
    const fake = fakeClickHouse();
    await staged(fake);
    fake.applyThenFail.add(`ALTER TABLE ${STAGING_SQL} MOVE PARTITION ID '202610'`);
    await expect(fake.destination.publishStagedTable(unit())).rejects.toThrow(
      'the server closed the connection'
    );
    expect(fake.tables.get(STAGING)!.partitions).toEqual(['202611']);
    expect(fake.statements.some((statement) => statement.startsWith('DROP TABLE'))).toBe(false);

    await fake.destination.publishStagedTable(unit());
    expect(fake.tables.get('orders')!.partitions).toEqual(['202609', '202610', '202611']);
    expect(fake.tables.has(STAGING)).toBe(false);
  });

  it('does not stack a repeated attempt on the staging table a failed drop left after a replace by partitions', async () => {
    const fake = fakeClickHouse({ databaseEngine: 'Ordinary' });
    await staged(fake, ['202610', '202611', '202612']);
    fake.failOnce.add(`DROP TABLE IF EXISTS ${STAGING_SQL}`);
    const first = await fake.destination.publishStagedTable(unit({ strategy: 'full_refresh' }));
    expect(first.rowsAffected).toBe(30);
    // The partitions were copied, not moved, so the published ones are still in staging.
    expect(fake.tables.get(STAGING)!.partitions).toEqual(['202610', '202611', '202612']);

    // The host died before it saved its state, so the same attempt runs again in a new process,
    // and this time its source holds two partitions.
    const repeat = fake.restart();
    await repeat.initialize();
    await repeat.prepareStagingTable(ref, columns);
    expect(fake.tables.get(STAGING)!.partitions).toEqual([]);
    fake.tables.get(STAGING)!.partitions = ['202610', '202611'];
    expect((await repeat.publishStagedTable(unit({ strategy: 'full_refresh' }))).rowsAffected).toBe(
      20
    );
    expect(fake.tables.get('orders')!.partitions).toEqual(['202610', '202611']);
    expect(fake.tables.has(STAGING)).toBe(false);
  });

  it('swaps again for a repeated attempt, not into the old table a failed drop left', async () => {
    const fake = fakeClickHouse();
    await staged(fake);
    fake.failOnce.add(`DROP TABLE IF EXISTS ${STAGING_SQL}`);
    await fake.destination.publishStagedTable(unit({ strategy: 'full_refresh' }));
    // The old table is under the staging name, and the target keeps the marker.
    expect(fake.tables.has(STAGING)).toBe(true);
    expect(parseExchangeComment(fake.tables.get('orders')!.comment)?.staging).toBe(STAGING);

    const repeat = fake.restart();
    await repeat.initialize();
    await repeat.prepareStagingTable(ref, columns);
    // The marker went with the leftover: read as a swap already done, it would drop the new rows.
    expect(fake.tables.get('orders')!.comment).toBe("orders' table");
    expect(fake.tables.get(STAGING)!.partitions).toEqual([]);
    fake.tables.get(STAGING)!.partitions = ['202610', '202611', '202612'];
    expect((await repeat.publishStagedTable(unit({ strategy: 'full_refresh' }))).rowsAffected).toBe(
      30
    );
    expect(fake.statements.filter((statement) => statement.startsWith('EXCHANGE'))).toHaveLength(2);
    expect(fake.tables.get('orders')).toMatchObject({
      comment: "orders' table",
      partitions: ['202610', '202611', '202612'],
    });
    expect(fake.tables.has(STAGING)).toBe(false);
  });

  it('deletes the REPLACE slices again for a repeated attempt that finds the staging table a failed drop left', async () => {
    const fake = fakeClickHouse();
    await staged(fake);
    const replace = { key: 'doc', values: ['a'] };
    fake.failOnce.add(`DROP TABLE IF EXISTS ${STAGING_SQL}`);
    await fake.destination.publishStagedTable(unit({ replace }));
    // The staging table is empty, and still says that the slices were deleted.
    expect(fake.tables.get(STAGING)!.comment).toBe(SLICES_DELETED_COMMENT);

    const repeat = fake.restart();
    await repeat.initialize();
    await repeat.prepareStagingTable(ref, columns);
    expect(fake.tables.get(STAGING)!.comment).toBe('');
    fake.tables.get(STAGING)!.partitions = ['202611'];
    await repeat.publishStagedTable(unit({ replace }));
    expect(fake.statements.filter((statement) => statement.includes('DELETE WHERE'))).toHaveLength(
      2
    );
    expect(fake.tables.has(STAGING)).toBe(false);
  });

  it('loads straight into the target when the user cannot drop the staging table a try left', async () => {
    const fake = fakeClickHouse();
    await staged(fake);
    const repeat = fake.restart();
    await repeat.initialize();
    fake.accessDenied.add(`DROP TABLE IF EXISTS ${STAGING_SQL}`);
    await expect(repeat.prepareStagingTable(ref, columns)).rejects.toBeInstanceOf(
      StagingNotPermittedError
    );
  });

  it('gives the target its own comment back when a swap marker outlives the staging table', async () => {
    const fake = fakeClickHouse();
    await fake.destination.initialize();
    // An earlier try swapped and dropped the old table, then stopped before it gave the comment
    // back: the marker names a staging table that is gone.
    fake.tables.get('orders')!.comment = exchangeComment(STAGING, 'kept');
    expect(fake.tables.has(STAGING)).toBe(false);
    await fake.destination.prepareStagingTable(ref, columns);
    expect(fake.tables.get('orders')!.comment).toBe('kept');

    // The new run swaps, because the marker no longer says that a swap already happened.
    fake.tables.get(STAGING)!.partitions = ['202610', '202611'];
    await fake.destination.publishStagedTable(unit({ strategy: 'full_refresh', rows: 20 }));
    expect(fake.statements.filter((statement) => statement.startsWith('EXCHANGE'))).toHaveLength(1);
  });

  it('loads straight into the target when the user cannot give the comment back', async () => {
    const fake = fakeClickHouse();
    await fake.destination.initialize();
    fake.tables.get('orders')!.comment = exchangeComment(STAGING, 'kept');
    fake.accessDenied.add(`ALTER TABLE ${TARGET_SQL} MODIFY COMMENT`);
    await expect(fake.destination.prepareStagingTable(ref, columns)).rejects.toBeInstanceOf(
      StagingNotPermittedError
    );
    expect(created(fake)).toBe(false);
  });

  it('fails with its own error when staging cannot be read again after a failed move', async () => {
    const { logger, warn } = fakeLogger();
    const fake = fakeClickHouse({ logger });
    await staged(fake);
    fake.applyThenFail.add(`ALTER TABLE ${STAGING_SQL} MOVE PARTITION ID '202611'`);
    fake.failOnce.add('SELECT count() AS remaining');
    await expect(fake.destination.publishStagedTable(unit())).rejects.toThrow(
      'the server closed the connection'
    );
    expect(warn).toHaveBeenCalledWith(
      'publish_recheck_failed',
      expect.objectContaining({ table: STAGING })
    );
    expect(fake.tables.has(STAGING)).toBe(true);
  });

  it('sends EXCHANGE once, and reads a lost reply from the comment of the target', async () => {
    const fake = fakeClickHouse();
    await staged(fake);
    // The swap happens, and the connection drops before the answer. A statement the client sent
    // again would swap the tables back, and publish would then drop the new rows.
    fake.loseReply.add('EXCHANGE TABLES');
    const published = await fake.destination.publishStagedTable(unit({ strategy: 'full_refresh' }));
    expect(published.rowsAffected).toBe(20);
    expect(fake.statements.filter((statement) => statement.startsWith('EXCHANGE'))).toHaveLength(1);
    expect(fake.tables.get('orders')).toMatchObject({
      comment: "orders' table",
      partitions: ['202610', '202611'],
    });
    expect(fake.tables.has(STAGING)).toBe(false);
  });

  it('reports an EXCHANGE that failed before it swapped, and swaps on the next try', async () => {
    const fake = fakeClickHouse();
    await staged(fake);
    fake.failOnce.add('EXCHANGE TABLES');
    await expect(
      fake.destination.publishStagedTable(unit({ strategy: 'full_refresh' }))
    ).rejects.toThrow('lost connection during EXCHANGE TABLES');
    expect(fake.tables.get('orders')).toMatchObject({
      comment: "orders' table",
      partitions: ['202609', '202610'],
    });
    await fake.destination.publishStagedTable(unit({ strategy: 'full_refresh' }));
    expect(fake.statements.filter((statement) => statement.startsWith('EXCHANGE'))).toHaveLength(2);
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

  it('leaves the target alone when staging holds rows but lists no partitions', async () => {
    const fake = fakeClickHouse({ databaseEngine: 'Ordinary' });
    await staged(fake, []);
    fake.tables.get(STAGING)!.rows = 5;
    await expect(
      fake.destination.publishStagedTable(unit({ strategy: 'full_refresh' }))
    ).rejects.toThrow(/lists no partitions/);
    expect(fake.statements.some((statement) => statement.includes('PARTITION'))).toBe(false);
    expect(fake.tables.get('orders')!.partitions).toEqual(['202609', '202610']);
    expect(fake.tables.has(STAGING)).toBe(true);
  });

  it.each(['Atomic', 'Ordinary'])(
    'refuses a staging table that holds more rows than the run staged, before it changes the target (%s)',
    async (databaseEngine) => {
      const fake = fakeClickHouse({ databaseEngine });
      await staged(fake, ['202610', '202611', '202612']);
      await expect(
        fake.destination.publishStagedTable(unit({ strategy: 'full_refresh', rows: 20 }))
      ).rejects.toThrow(/holds 30 rows, but the run staged 20, so nothing was published/);
      expect(
        fake.statements.some(
          (statement) => statement.startsWith('EXCHANGE') || statement.includes('PARTITION')
        )
      ).toBe(false);
      expect(fake.tables.get('orders')!.partitions).toEqual(['202609', '202610']);
      expect(fake.tables.has(STAGING)).toBe(true);
    }
  );

  it.each(['Atomic', 'Ordinary'])(
    'preserves the target when the run staged no rows (%s)',
    async (databaseEngine) => {
      const fake = fakeClickHouse({ databaseEngine });
      await staged(fake, []);
      const published = await fake.destination.publishStagedTable(
        unit({ strategy: 'full_refresh', rows: 0 })
      );
      expect(published.rowsAffected).toBe(0);
      expect(
        fake.statements.some(
          (statement) => statement.startsWith('EXCHANGE') || statement.includes('PARTITION')
        )
      ).toBe(false);
      expect(fake.tables.get('orders')!.partitions).toEqual(['202609', '202610']);
      expect(fake.tables.has(STAGING)).toBe(false);
    }
  );

  it.each(['Atomic', 'Ordinary'])(
    'replaces a target when the staged full refresh collapses to zero rows (%s)',
    async (databaseEngine) => {
      const fake = fakeClickHouse({ databaseEngine, engine: 'CollapsingMergeTree' });
      await staged(fake, []);

      const result = await fake.destination.publishStagedTable(
        unit({ strategy: 'full_refresh', rows: 20 })
      );

      expect(result.rowsAffected).toBe(0);
      expect(fake.tables.get('orders')?.partitions).toEqual([]);
      expect(fake.tables.has(STAGING)).toBe(false);
    }
  );

  it('keeps the target when a full refresh loses rows in an exact-count staging engine', async () => {
    const fake = fakeClickHouse();
    await staged(fake, []);
    await expect(
      fake.destination.publishStagedTable(unit({ strategy: 'full_refresh', rows: 20 }))
    ).rejects.toThrow(/holds 0 rows, but the run staged 20/);
    expect(fake.tables.get('orders')?.partitions).toEqual(['202609', '202610']);
    expect(fake.tables.has(STAGING)).toBe(true);
  });

  it('keeps the target when the staging count cannot be read as an integer', async () => {
    const fake = fakeClickHouse({ engine: 'CollapsingMergeTree' });
    await staged(fake, []);
    fake.tables.get(STAGING)!.rows = NaN;
    await expect(
      fake.destination.publishStagedTable(unit({ strategy: 'full_refresh', rows: 20 }))
    ).rejects.toThrow('ClickHouse did not return a valid staging row count.');
    expect(fake.tables.get('orders')?.partitions).toEqual(['202609', '202610']);
    expect(fake.tables.has(STAGING)).toBe(true);
  });

  it('finishes a swap on a rerun when the target holds the rows the run staged', async () => {
    const fake = fakeClickHouse();
    await staged(fake);
    fake.failOnce.add(`DROP TABLE IF EXISTS ${STAGING_SQL}`);
    await fake.destination.publishStagedTable(unit({ strategy: 'full_refresh', rows: 20 }));
    // The staging name holds the old table now. The count that matters is the new target's.
    const rerun = await fake.destination.publishStagedTable(
      unit({ strategy: 'full_refresh', rows: 20 })
    );
    expect(rerun.rowsAffected).toBe(20);
    expect(fake.statements.filter((statement) => statement.startsWith('EXCHANGE'))).toHaveLength(1);
    expect(fake.tables.has(STAGING)).toBe(false);
  });

  it('refuses an append whose staging holds more rows than the run staged, and lets a rerun find fewer', async () => {
    const fake = fakeClickHouse();
    await staged(fake);
    await expect(fake.destination.publishStagedTable(unit({ rows: 10 }))).rejects.toThrow(
      /holds 20 rows, but the run staged 10, so nothing was published/
    );
    expect(fake.statements.some((statement) => statement.includes('MOVE PARTITION'))).toBe(false);

    // A rerun after the first partition moved finds 10 of the run's 20 rows.
    fake.failOnce.add(`ALTER TABLE ${STAGING_SQL} MOVE PARTITION ID '202611'`);
    await expect(fake.destination.publishStagedTable(unit({ rows: 20 }))).rejects.toThrow(
      'lost connection'
    );
    expect((await fake.destination.publishStagedTable(unit({ rows: 20 }))).rowsAffected).toBe(10);
    expect(fake.tables.has(STAGING)).toBe(false);
  });

  it.each(['SummingMergeTree', 'ReplacingMergeTree', 'CollapsingMergeTree'])(
    'publishes a full refresh of a %s table whose rows collapsed in staging',
    async (engine) => {
      const fake = fakeClickHouse({ engine });
      await staged(fake);
      // 1,000 rows went in, and the engine collapsed them to 4 as they arrived.
      fake.tables.get(STAGING)!.rows = 4;
      const published = await fake.destination.publishStagedTable(
        unit({ strategy: 'full_refresh', rows: 1000 })
      );
      expect(published.rowsAffected).toBe(4);
      expect(fake.statements.filter((statement) => statement.startsWith('EXCHANGE'))).toHaveLength(
        1
      );
      expect(fake.tables.has(STAGING)).toBe(false);
    }
  );

  it('finishes the swap of a collapsing table on a rerun, although its target merged further', async () => {
    const fake = fakeClickHouse({ engine: 'SummingMergeTree' });
    await staged(fake);
    fake.tables.get(STAGING)!.rows = 4;
    fake.failOnce.add(`DROP TABLE IF EXISTS ${STAGING_SQL}`);
    await fake.destination.publishStagedTable(unit({ strategy: 'full_refresh', rows: 1000 }));
    // The target is the table that staging was, and a merge has taken it from 4 rows to 3.
    fake.tables.get('orders')!.rows = 3;
    const rerun = await fake.destination.publishStagedTable(
      unit({ strategy: 'full_refresh', rows: 1000 })
    );
    expect(rerun.rowsAffected).toBe(3);
    expect(fake.statements.filter((statement) => statement.startsWith('EXCHANGE'))).toHaveLength(1);
    expect(fake.tables.has(STAGING)).toBe(false);
  });

  it.each(['SummingMergeTree', 'ReplacingMergeTree'])(
    'refuses a full refresh of a %s table whose staging holds more rows than the run staged',
    async (engine) => {
      const fake = fakeClickHouse({ engine });
      await staged(fake);
      await expect(
        fake.destination.publishStagedTable(unit({ strategy: 'full_refresh', rows: 10 }))
      ).rejects.toThrow(/holds 20 rows, but the run staged 10, so nothing was published/);
      expect(
        fake.statements.some(
          (statement) => statement.startsWith('EXCHANGE') || statement.includes('PARTITION')
        )
      ).toBe(false);
      expect(fake.tables.has(STAGING)).toBe(true);
    }
  );

  it("still needs the run's count for a full refresh of a SharedMergeTree table", async () => {
    const fake = fakeClickHouse({ engine: 'SharedMergeTree' });
    await staged(fake);
    fake.tables.get(STAGING)!.rows = 4;
    await expect(
      fake.destination.publishStagedTable(unit({ strategy: 'full_refresh', rows: 1000 }))
    ).rejects.toThrow(/holds 4 rows, but the run staged 1000, so nothing was published/);
    expect(fake.statements.some((statement) => statement.startsWith('EXCHANGE'))).toBe(false);
  });

  it('loads straight into a target that feeds materialized views', async () => {
    const fake = fakeClickHouse({ dependencies: ['orders_daily'] });
    await fake.destination.initialize();
    await expect(fake.destination.prepareStagingTable(ref, columns)).rejects.toBeInstanceOf(
      StagingNotPermittedError
    );
    expect(created(fake)).toBe(false);
  });

  it('loads straight into a replicated target', async () => {
    const fake = fakeClickHouse({ engine: 'ReplicatedMergeTree' });
    await fake.destination.initialize();
    await expect(fake.destination.prepareStagingTable(ref, columns)).rejects.toBeInstanceOf(
      StagingNotPermittedError
    );
    expect(created(fake)).toBe(false);
    expect(fake.grantChecks).toEqual([]);
  });

  it('loads straight into a target whose engine has no partitions to move', async () => {
    const fake = fakeClickHouse({ engine: 'Log' });
    await fake.destination.initialize();
    const failure = await fake.destination
      .prepareStagingTable(ref, columns)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(StagingNotPermittedError);
    expect((failure as Error).message).toContain('Log engine');
    expect(created(fake)).toBe(false);
  });

  it('stages a target of any MergeTree engine', async () => {
    const fake = fakeClickHouse({ engine: 'ReplacingMergeTree' });
    await fake.destination.initialize();
    await fake.destination.prepareStagingTable(ref, columns);
    expect(created(fake)).toBe(true);
  });

  it('asks for the privileges publish needs, on both tables, before it creates staging', async () => {
    const fake = fakeClickHouse();
    await fake.destination.initialize();
    await fake.destination.prepareStagingTable(ref, columns);
    expect(fake.grantChecks).toEqual([
      { query: `CHECK GRANT ${PRIVILEGES} ON ${TARGET_SQL}`, stagingExisted: false },
      { query: `CHECK GRANT ${PRIVILEGES} ON ${STAGING_SQL}`, stagingExisted: false },
    ]);
    expect(created(fake)).toBe(true);
  });

  it('loads straight into the target when the user lacks a privilege publish needs', async () => {
    const fake = fakeClickHouse({ denied: ['DROP TABLE', 'ALTER MODIFY COMMENT'] });
    await fake.destination.initialize();
    const failure = await fake.destination
      .prepareStagingTable(ref, columns)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(StagingNotPermittedError);
    const message = (failure as Error).message;
    expect(message).toContain('DROP TABLE on analytics.orders');
    expect(message).toContain('ALTER MODIFY COMMENT on analytics.orders');
    expect(message).toContain(`DROP TABLE on analytics.${STAGING}`);
    expect(message).not.toContain('SELECT on');
    expect(created(fake)).toBe(false);
  });

  it('asks for the privileges that give staging a column the target gained', async () => {
    const fake = fakeClickHouse({ denied: ['ALTER ADD COLUMN', 'ALTER MODIFY COLUMN'] });
    await fake.destination.initialize();
    const failure = await fake.destination
      .prepareStagingTable(ref, columns)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(StagingNotPermittedError);
    const message = (failure as Error).message;
    expect(message).toContain('ALTER ADD COLUMN on analytics.orders');
    expect(message).toContain(`ALTER MODIFY COLUMN on analytics.${STAGING}`);
    expect(message).not.toContain('SELECT on');
    expect(created(fake)).toBe(false);
  });

  it('loads straight into the target when the server does not know CHECK GRANT', async () => {
    const fake = fakeClickHouse({ noCheckGrant: true });
    await fake.destination.initialize();
    const failure = await fake.destination
      .prepareStagingTable(ref, columns)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(StagingNotPermittedError);
    expect((failure as Error).message).toContain('Syntax error: failed at position 1');
    expect(created(fake)).toBe(false);
  });

  it('knows a syntax error by its code, its type or its text', () => {
    expect(isClickHouseSyntaxError({ code: '62' })).toBe(true);
    expect(isClickHouseSyntaxError({ type: 'SYNTAX_ERROR' })).toBe(true);
    expect(isClickHouseSyntaxError(new Error('Syntax error: failed at position 7'))).toBe(true);
    expect(isClickHouseSyntaxError({ code: '497' })).toBe(false);
    expect(isClickHouseSyntaxError(new Error('socket hang up'))).toBe(false);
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

  it('reports that staging is already gone', async () => {
    const fake = fakeClickHouse();
    await fake.destination.initialize();
    expect(await fake.destination.publishStagedTable(unit({ rows: 30 }))).toEqual({
      rowsAffected: 0,
      alreadyPublished: true,
    });
    expect(
      fake.statements.some((sql) => /MOVE PARTITION|EXCHANGE|REPLACE PARTITION/.test(sql))
    ).toBe(false);
  });
});
