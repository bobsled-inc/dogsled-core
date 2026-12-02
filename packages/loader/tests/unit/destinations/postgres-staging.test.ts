import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StagingNotPermittedError } from '../../../src/runtime/destinations/database.js';
import { PostgresDestination } from '../../../src/runtime/destinations/postgres.js';

import type {
  PostgresPoolClientLike,
  PostgresQueryResultLike,
} from '../../../src/runtime/destinations/postgres.js';
import type { SchemaColumn } from '@bobsled-inc/protocol';

const columns: SchemaColumn[] = [
  { name: 'id', type: 'integer' },
  { name: 'doc', type: 'string' },
];
const ref = {
  schema: 'public',
  table: 'orders',
  stagingSchema: 'public',
  staging: '_dogsled_stg_20261130_0123456789ab_orders',
};
const staging = `"public"."${ref.staging}"`;

type Answer = (sql: string, params?: unknown[]) => PostgresQueryResultLike | Error | undefined;

/** Records every statement; `answer` returns rows for the reads a statement needs. */
function warehouse(answer: Answer = () => undefined) {
  const statements: Array<{ sql: string; params?: unknown[] }> = [];
  const client: PostgresPoolClientLike = {
    query: async (sql, params) => {
      statements.push({ sql, ...(params ? { params } : {}) });
      const result = answer(sql, params);
      if (result instanceof Error) throw result;
      return result ?? { rows: [], rowCount: 0 };
    },
    release: () => undefined,
  };
  const destination = new PostgresDestination({
    host: 'localhost',
    database: 'warehouse',
    username: 'loader',
    password: 'not-a-secret',
    poolFactory: () => ({ connect: async () => client, end: async () => undefined }),
  });
  return { destination, statements, sql: () => statements.map((statement) => statement.sql) };
}

const targetColumns = (sql: string): PostgresQueryResultLike | undefined =>
  sql.includes('information_schema.columns') && !sql.includes('ORDER BY ordinal_position')
    ? {
        rows: [
          { column_name: 'id', data_type: 'bigint' },
          { column_name: 'doc', data_type: 'text' },
          { column_name: '_time_extracted', data_type: 'timestamp with time zone' },
          { column_name: '_dogsled_loaded_at', data_type: 'timestamp with time zone' },
        ],
        rowCount: 4,
      }
    : undefined;

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-staging-'));
});
afterEach(async () => {
  vi.useRealTimers();
  await fs.rm(dir, { recursive: true, force: true });
});

/**
 * A staging table that counts the rows committed to it. `leftover` rows were there before the run,
 * and a COMMIT can apply and then lose its reply. Three values make a row: id, doc and the time.
 */
function stagingCounter(options: { leftover?: number; loseCommit?: boolean } = {}) {
  let committed = options.leftover ?? 0;
  let pending = 0;
  let loseCommit = options.loseCommit ?? false;
  const answer: Answer = (statement, params) => {
    if (statement === 'BEGIN' || statement === 'ROLLBACK') pending = 0;
    if (statement.startsWith('INSERT INTO') && statement.includes(staging)) {
      pending += (params?.length ?? 0) / 3;
      return { rows: [], rowCount: (params?.length ?? 0) / 3 };
    }
    if (statement === 'COMMIT' && pending > 0) {
      committed += pending;
      pending = 0;
      if (loseCommit) {
        loseCommit = false;
        return Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      }
    }
    if (statement.includes('to_regclass')) return { rows: [{ table_oid: 42 }], rowCount: 1 };
    if (statement.startsWith('SELECT count(*)')) {
      return { rows: [{ staged: String(committed) }], rowCount: 1 };
    }
    return undefined;
  };
  return { answer, committed: () => committed };
}

describe('Postgres staging', () => {
  it('creates an UNLOGGED staging table of the columns the loader writes, and later adds new ones', async () => {
    const { destination, sql } = warehouse(targetColumns);
    await destination.initialize();
    await destination.ensureTable('public', 'orders', columns);
    await destination.prepareStagingTable(ref, columns);
    // Not LIKE the target: that copies NOT NULL but no default, identity or generation
    // expression, and it would add _dogsled_loaded_at, which the loader never writes.
    expect(sql()).toContain(
      `CREATE UNLOGGED TABLE IF NOT EXISTS ${staging} AS SELECT "id", "doc", "_time_extracted" FROM "public"."orders" WITH NO DATA`
    );
    expect(sql().some((statement) => statement.includes('LIKE'))).toBe(false);
    const withNote: SchemaColumn[] = [...columns, { name: 'note', type: 'string' }];
    await destination.ensureTable('public', 'orders', withNote);
    await destination.prepareStagingTable(ref, withNote);
    expect(sql()).toContain(`ALTER TABLE ${staging} ADD COLUMN "note" TEXT`);
  });

  it('leaves a target column that the stream does not write out of staging', async () => {
    const { destination, sql } = warehouse((statement) =>
      statement.includes('information_schema.columns') &&
      !statement.includes('ORDER BY ordinal_position')
        ? {
            rows: [
              { column_name: 'id', data_type: 'bigint' },
              { column_name: 'doc', data_type: 'text' },
              { column_name: 'created_at', data_type: 'timestamp with time zone' },
              { column_name: 'total', data_type: 'numeric' },
              { column_name: '_time_extracted', data_type: 'timestamp with time zone' },
              { column_name: '_dogsled_loaded_at', data_type: 'timestamp with time zone' },
            ],
            rowCount: 6,
          }
        : undefined
    );
    await destination.initialize();
    await destination.ensureTable('public', 'orders', columns);
    await destination.prepareStagingTable(ref, columns);
    // created_at has a default and total is generated: a direct load leaves both to the target.
    expect(sql()).toContain(
      `CREATE UNLOGGED TABLE IF NOT EXISTS ${staging} AS SELECT "id", "doc", "_time_extracted" FROM "public"."orders" WITH NO DATA`
    );
    await destination.prepareStagingTable(ref, columns);
    expect(sql().filter((statement) => statement.startsWith('ALTER TABLE'))).toEqual([]);
  });

  it('reports a role that cannot create tables', async () => {
    const { destination } = warehouse((sql) =>
      sql.startsWith('CREATE UNLOGGED')
        ? Object.assign(new Error('permission denied for schema public'), { code: '42501' })
        : targetColumns(sql)
    );
    await destination.initialize();
    await destination.ensureTable('public', 'orders', columns);
    await expect(destination.prepareStagingTable(ref, columns)).rejects.toBeInstanceOf(
      StagingNotPermittedError
    );
  });

  it('inserts a file in one transaction, within the bind-parameter limit', async () => {
    const wide: SchemaColumn[] = Array.from({ length: 20 }, (_, index) => ({
      name: `c${index}`,
      type: 'string',
    }));
    const file = path.join(dir, 'rows.jsonl');
    await fs.writeFile(
      file,
      Array.from({ length: 7_000 }, (_, row) =>
        JSON.stringify(Object.fromEntries(wide.map((column) => [column.name, `${row}`])))
      ).join('\n')
    );
    const { destination, statements } = warehouse((sql, params) =>
      sql.startsWith('INSERT') ? { rows: [], rowCount: (params?.length ?? 0) / 21 } : undefined
    );
    await destination.initialize();
    const result = await destination.loadStagingFile(ref, file, wide);
    expect(result.rowsAffected).toBe(7_000);
    const inserts = statements.filter((statement) => statement.sql.startsWith('INSERT'));
    expect(inserts.every((statement) => (statement.params?.length ?? 0) <= 65_535)).toBe(true);
    expect(inserts.length).toBe(3);
    const order = statements.map((statement) => statement.sql.split(' ')[0]);
    expect(order.slice(-5)).toEqual(['BEGIN', 'INSERT', 'INSERT', 'INSERT', 'COMMIT']);
  });

  it('publishes a full refresh in one transaction: DELETE, INSERT with NOW(), DROP', async () => {
    const { destination, sql } = warehouse((statement) => {
      if (statement.includes('to_regclass')) return { rows: [{ table_oid: 42 }], rowCount: 1 };
      if (statement.startsWith('SELECT count(*)')) return { rows: [{ staged: '3' }], rowCount: 1 };
      if (statement.includes('ORDER BY ordinal_position')) {
        return {
          rows: ['id', 'doc', '_time_extracted', '_dogsled_loaded_at'].map((name) => ({
            column_name: name,
          })),
          rowCount: 4,
        };
      }
      if (statement.startsWith('INSERT')) return { rows: [], rowCount: 3 };
      return undefined;
    });
    await destination.initialize();
    const result = await destination.publishStagedTable({
      ...ref,
      strategy: 'full_refresh',
      created: true,
      rows: 3,
      replace: { key: 'doc', values: ['a'] },
    });
    expect(result.rowsAffected).toBe(3);
    const published = sql().slice(sql().indexOf('BEGIN'));
    expect(published).toEqual([
      'BEGIN',
      'SELECT to_regclass($1) AS table_oid',
      `LOCK TABLE ${staging} IN ACCESS EXCLUSIVE MODE`,
      `SELECT count(*) AS staged FROM ${staging}`,
      'DELETE FROM "public"."orders"',
      'DELETE FROM "public"."orders" WHERE "doc" = ANY($1)',
      expect.stringContaining('ORDER BY ordinal_position'),
      expect.stringContaining('ORDER BY ordinal_position'),
      `INSERT INTO "public"."orders" ("id", "doc", "_time_extracted", "_dogsled_loaded_at") SELECT "id", "doc", "_time_extracted", NOW() FROM ${staging}`,
      `DROP TABLE ${staging}`,
      'COMMIT',
    ]);
    expect(sql().some((statement) => statement.startsWith('TRUNCATE'))).toBe(false);
  });

  it('changes nothing when the staging table is already gone', async () => {
    const { destination, sql } = warehouse((statement) =>
      statement.includes('to_regclass') ? { rows: [{ table_oid: null }], rowCount: 1 } : undefined
    );
    await destination.initialize();
    const result = await destination.publishStagedTable({
      ...ref,
      strategy: 'full_refresh',
      created: true,
    });
    expect(result.rowsAffected).toBe(0);
    expect(result.alreadyPublished).toBe(true);
    expect(sql().slice(sql().indexOf('BEGIN'))).toEqual([
      'BEGIN',
      'SELECT to_regclass($1) AS table_oid',
      'COMMIT',
    ]);
  });

  it('refuses a staging table that a crash emptied, before it deletes anything', async () => {
    // An UNLOGGED table that crash recovery truncated still exists, and publish used to find it.
    const { destination, sql } = warehouse(stagingCounter().answer);
    await destination.initialize();
    await expect(
      destination.publishStagedTable({ ...ref, strategy: 'full_refresh', created: true, rows: 3 })
    ).rejects.toThrow(/holds 0 rows, but the run staged 3, so nothing was published/);
    expect(sql()).toContain('ROLLBACK');
    expect(sql().some((statement) => /^(DELETE|INSERT|DROP|TRUNCATE)/.test(statement))).toBe(false);
  });

  it('refuses a staging table that holds a leftover from an earlier try of the attempt', async () => {
    // A rerun of one attempt finds the table with IF NOT EXISTS and adds its rows to the old ones.
    const file = path.join(dir, 'rows.jsonl');
    await fs.writeFile(file, '{"id":1,"doc":"a"}\n{"id":2,"doc":"b"}\n');
    const counter = stagingCounter({ leftover: 5 });
    const { destination, sql } = warehouse(counter.answer);
    await destination.initialize();
    const loaded = await destination.loadStagingFile(ref, file, columns);
    expect(loaded.rowsAffected).toBe(2);
    expect(counter.committed()).toBe(7);
    await expect(
      destination.publishStagedTable({
        ...ref,
        strategy: 'append',
        created: true,
        rows: loaded.rowsAffected,
      })
    ).rejects.toThrow(/holds 7 rows, but the run staged 2/);
    expect(sql().some((statement) => /^(DELETE|DROP)/.test(statement))).toBe(false);
  });

  it('refuses a staging table that a file reached twice after a lost COMMIT reply', async () => {
    const file = path.join(dir, 'rows.jsonl');
    await fs.writeFile(file, '{"id":1,"doc":"a"}\n{"id":2,"doc":"b"}\n');
    const counter = stagingCounter({ loseCommit: true });
    const { destination } = warehouse(counter.answer);
    await destination.initialize();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const loading = destination.loadStagingFile(ref, file, columns);
    let settled = false;
    void loading.then(
      () => (settled = true),
      () => (settled = true)
    );
    // The retry waits on a timer; the file is read from the real disk between the two.
    while (!settled) {
      await vi.advanceTimersByTimeAsync(1_000);
      await new Promise((resolve) => setImmediate(resolve));
    }
    const loaded = await loading;
    expect(loaded.rowsAffected).toBe(2);
    expect(counter.committed()).toBe(4);
    await expect(
      destination.publishStagedTable({
        ...ref,
        strategy: 'full_refresh',
        created: true,
        rows: loaded.rowsAffected,
      })
    ).rejects.toThrow(/holds 4 rows, but the run staged 2/);
  });

  it('publishes a staging table that holds exactly the rows the run staged', async () => {
    const file = path.join(dir, 'rows.jsonl');
    await fs.writeFile(file, '{"id":1,"doc":"a"}\n{"id":2,"doc":"b"}\n');
    const counter = stagingCounter();
    const { destination, sql } = warehouse((statement, params) => {
      if (statement.includes('ORDER BY ordinal_position')) {
        return {
          rows: ['id', 'doc', '_time_extracted'].map((name) => ({ column_name: name })),
          rowCount: 3,
        };
      }
      if (statement.startsWith('INSERT INTO "public"."orders"')) return { rows: [], rowCount: 2 };
      return counter.answer(statement, params);
    });
    await destination.initialize();
    const loaded = await destination.loadStagingFile(ref, file, columns);
    const published = await destination.publishStagedTable({
      ...ref,
      strategy: 'append',
      created: true,
      rows: loaded.rowsAffected,
    });
    expect(published.rowsAffected).toBe(2);
    expect(sql()).toContain(`DROP TABLE ${staging}`);
    expect(sql().at(-1)).toBe('COMMIT');
  });

  it('rolls back when the insert fails, keeping staging for another try', async () => {
    const { destination, sql } = warehouse((statement) => {
      if (statement.includes('to_regclass')) return { rows: [{ table_oid: 42 }], rowCount: 1 };
      if (statement.includes('ORDER BY ordinal_position')) {
        return { rows: [{ column_name: 'id' }], rowCount: 1 };
      }
      if (statement.startsWith('INSERT')) return new Error('disk full');
      return undefined;
    });
    await destination.initialize();
    await expect(
      destination.publishStagedTable({ ...ref, strategy: 'append', created: true })
    ).rejects.toThrow(/disk full/);
    expect(sql()).toContain('ROLLBACK');
    expect(sql()).not.toContain(`DROP TABLE ${staging}`);
  });
});
