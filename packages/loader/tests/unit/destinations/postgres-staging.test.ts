import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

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
  await fs.rm(dir, { recursive: true, force: true });
});

describe('Postgres staging', () => {
  it('creates an UNLOGGED staging table like its target, and later adds the target new columns', async () => {
    const { destination, sql } = warehouse(targetColumns);
    await destination.initialize();
    await destination.ensureTable('public', 'orders', columns);
    await destination.prepareStagingTable(ref, columns);
    expect(sql()).toContain(
      `CREATE UNLOGGED TABLE IF NOT EXISTS ${staging} (LIKE "public"."orders")`
    );
    await destination.ensureTable('public', 'orders', [
      ...columns,
      { name: 'note', type: 'string' },
    ]);
    await destination.prepareStagingTable(ref, columns);
    expect(sql()).toContain(`ALTER TABLE ${staging} ADD COLUMN "note" TEXT`);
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
      replace: { key: 'doc', values: ['a'] },
    });
    expect(result.rowsAffected).toBe(3);
    const published = sql().slice(sql().indexOf('BEGIN'));
    expect(published).toEqual([
      'BEGIN',
      'SELECT to_regclass($1) AS table_oid',
      `LOCK TABLE ${staging} IN ACCESS EXCLUSIVE MODE`,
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
    expect(sql().slice(sql().indexOf('BEGIN'))).toEqual([
      'BEGIN',
      'SELECT to_regclass($1) AS table_oid',
      'COMMIT',
    ]);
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
