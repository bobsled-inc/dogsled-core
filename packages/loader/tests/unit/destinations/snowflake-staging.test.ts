import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { StagingNotPermittedError } from '../../../src/runtime/destinations/database.js';
import { SnowflakeStagingDestination } from '../../../src/runtime/destinations/snowflake-staging.js';

import type { StagedTablePublish } from '../../../src/runtime/destinations/database.js';
import type {
  SnowflakeConnectionLike,
  SnowflakeStatementResult,
} from '../../../src/runtime/destinations/snowflake.js';
import type { SchemaColumn } from '@bobsled-inc/protocol';

const columns: SchemaColumn[] = [
  { name: 'id', type: 'integer', primary_key: true },
  { name: 'title', type: 'string' },
];
const STAGING = '_dogsled_stg_20261130_0123456789ab_orders';
const STAGING_UPPER = STAGING.toUpperCase();
const QUALIFIED_STAGING = `"PUBLIC"."${STAGING_UPPER}"`;
const STAGED_COLUMNS = ['ID', 'TITLE', '_TIME_EXTRACTED', '_DOGSLED_LOADED_AT'];

/** Snowflake connections that record their statements and share one warehouse's state. */
function fakeSnowflake(
  options: { denyCreate?: boolean; failInsert?: boolean; targetColumns?: string[] } = {}
) {
  const connections: Array<{ sql: string[]; destroyed: boolean }> = [];
  const state = {
    staging: undefined as string[] | undefined,
    staged: 3,
    target: options.targetColumns ?? STAGED_COLUMNS,
  };
  const result = (
    rows: Record<string, unknown>[] = [],
    affected = 0
  ): SnowflakeStatementResult => ({
    getRows: () => rows,
    getAffectedRows: () => affected,
    getColumns: () => [],
  });
  const respond = (sql: string): SnowflakeStatementResult => {
    if (sql.includes('INFORMATION_SCHEMA.SCHEMATA')) return result([{ SCHEMA_NAME: 'PUBLIC' }]);
    if (sql.includes('INFORMATION_SCHEMA.COLUMNS')) {
      const names = sql.includes(`TABLE_NAME = '${STAGING_UPPER}'`)
        ? (state.staging ?? [])
        : state.target;
      return result(names.map((name) => ({ COLUMN_NAME: name, DATA_TYPE: 'TEXT' })));
    }
    if (sql.includes('CLUSTERING_KEY')) return result([{ CLUSTERING_KEY: null }]);
    if (sql.includes('STARTSWITH(TABLE_NAME')) return result([{ TABLE_NAME: STAGING_UPPER }]);
    if (sql.startsWith('SELECT COUNT(*) AS STAGED')) return result([{ STAGED: state.staged }]);
    if (sql.startsWith('CREATE TRANSIENT TABLE')) {
      if (options.denyCreate) {
        throw Object.assign(
          new Error('SQL access control error: Insufficient privileges to operate on schema'),
          { code: '003001' }
        );
      }
      state.staging = [...STAGED_COLUMNS];
    }
    if (sql.startsWith('COPY INTO')) return result([], 3);
    if (sql.startsWith('INSERT') && options.failInsert) throw new Error('insert failed');
    if (sql === `DELETE FROM ${QUALIFIED_STAGING}`) state.staged = 0;
    if (sql === `DROP TABLE IF EXISTS ${QUALIFIED_STAGING}`) state.staging = undefined;
    return result();
  };
  const connectionFactory = (): SnowflakeConnectionLike => {
    const record = { sql: [] as string[], destroyed: false };
    connections.push(record);
    return {
      connect: async () => undefined,
      execute: async ({ sqlText }) => {
        record.sql.push(sqlText);
        return respond(sqlText);
      },
      uploadFile: async ({ destLoc }) => {
        record.sql.push(`PUT ${destLoc}`);
        return { status: 'UPLOADED' };
      },
      isClosed: () => false,
      destroy: async () => {
        record.destroyed = true;
      },
    };
  };
  const destination = new SnowflakeStagingDestination({
    account: 'example',
    username: 'loader',
    password: 'synthetic-password',
    warehouse: 'WH',
    database: 'DB',
    schema: 'PUBLIC',
    connectionFactory,
  });
  const allSql = () => connections.flatMap((connection) => connection.sql);
  return { destination, connections, state, allSql };
}

const ref = { schema: 'PUBLIC', table: 'orders', stagingSchema: 'PUBLIC', staging: STAGING };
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

function flushedFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-staging-'));
  tempDirs.push(dir);
  const file = path.join(dir, 'orders-1.jsonl');
  fs.writeFileSync(file, '{"id":1,"title":"a"}\n');
  return file;
}

describe('Snowflake staged loads', () => {
  it('leaves a drifted target alone until publish replaces it with the staged rows', async () => {
    const fake = fakeSnowflake({
      targetColumns: ['ID', 'OLD', '_TIME_EXTRACTED', '_DOGSLED_LOADED_AT'],
    });
    await fake.destination.initialize();
    await fake.destination.ensureTable('PUBLIC', 'orders', columns, {
      loadStrategy: 'full_refresh',
      keyProperties: ['id'],
      staged: true,
    });
    expect(await fake.destination.prepareStagingTable(ref, columns)).toEqual({
      replaceTarget: { clusterBy: ['id'] },
    });
    expect((await fake.destination.loadStagingFile(ref, flushedFile(), columns)).rowsAffected).toBe(
      3
    );
    const staged = fake.allSql();
    expect(staged).toContain(`PUT @%${STAGING_UPPER}/orders-1.jsonl`);
    expect(staged.find((sql) => sql.startsWith('COPY INTO'))).toMatch(
      new RegExp(
        `^COPY INTO ${QUALIFIED_STAGING.replace(/[.$]/g, '\\$&')} \\(.*\\) FROM \\(SELECT .* FROM @%${STAGING_UPPER}/orders-1\\.jsonl\\) FILE_FORMAT = \\(TYPE = JSON\\) ON_ERROR = 'ABORT_STATEMENT' PURGE = TRUE$`
      )
    );
    expect(
      staged.some(
        (sql) =>
          /CREATE OR REPLACE|TRUNCATE|"ORDERS"/.test(sql) && !sql.includes('INFORMATION_SCHEMA')
      )
    ).toBe(false);

    const published = await fake.destination.publishStagedTable(
      unit({ strategy: 'full_refresh', replaceTarget: { clusterBy: ['id'] } })
    );
    expect(published.rowsAffected).toBe(3);
    expect(fake.connections).toHaveLength(2);
    const publish = fake.connections[1]!;
    expect(publish.destroyed).toBe(true);
    expect(publish.sql.slice(2)).toEqual([
      `CREATE OR REPLACE TABLE "PUBLIC"."ORDERS" COPY GRANTS AS SELECT "ID", "TITLE", "_TIME_EXTRACTED", CURRENT_TIMESTAMP()::TIMESTAMP_TZ AS "_DOGSLED_LOADED_AT" FROM ${QUALIFIED_STAGING}`,
      'ALTER TABLE "PUBLIC"."ORDERS" CLUSTER BY ("ID")',
      `DROP TABLE IF EXISTS ${QUALIFIED_STAGING}`,
    ]);
  });

  it('publishes an append in one transaction on its own connection, and a rerun changes nothing', async () => {
    const fake = fakeSnowflake();
    await fake.destination.initialize();
    fake.state.staging = [...STAGED_COLUMNS];
    await fake.destination.publishStagedTable(unit({ replace: { key: 'id', values: ['1', '2'] } }));
    expect(fake.connections[0]!.sql).toEqual([]);
    expect(fake.connections[1]!.sql.slice(1)).toEqual([
      'BEGIN',
      `SELECT COUNT(*) AS STAGED FROM ${QUALIFIED_STAGING}`,
      'DELETE FROM "PUBLIC"."ORDERS" WHERE "ID" IN (?, ?)',
      expect.stringContaining('INFORMATION_SCHEMA.COLUMNS'),
      `INSERT INTO "PUBLIC"."ORDERS" ("ID", "TITLE", "_TIME_EXTRACTED", "_DOGSLED_LOADED_AT") SELECT "ID", "TITLE", "_TIME_EXTRACTED", CURRENT_TIMESTAMP() FROM ${QUALIFIED_STAGING}`,
      `DELETE FROM ${QUALIFIED_STAGING}`,
      'COMMIT',
      `DROP TABLE IF EXISTS ${QUALIFIED_STAGING}`,
    ]);

    fake.state.staging = [...STAGED_COLUMNS];
    const again = await fake.destination.publishStagedTable(
      unit({ replace: { key: 'id', values: ['1', '2'] } })
    );
    expect(again.rowsAffected).toBe(0);
    expect(fake.connections[2]!.sql.slice(1)).toEqual([
      'BEGIN',
      `SELECT COUNT(*) AS STAGED FROM ${QUALIFIED_STAGING}`,
      'COMMIT',
      `DROP TABLE IF EXISTS ${QUALIFIED_STAGING}`,
    ]);
  });

  it('overwrites the target inside the transaction for a full refresh', async () => {
    const fake = fakeSnowflake();
    await fake.destination.initialize();
    fake.state.staging = [...STAGED_COLUMNS];
    await fake.destination.publishStagedTable(unit({ strategy: 'full_refresh' }));
    const statements = fake.connections[1]!.sql;
    expect(
      statements.some((sql) => sql.startsWith('INSERT OVERWRITE INTO "PUBLIC"."ORDERS"'))
    ).toBe(true);
    expect(statements.indexOf('COMMIT')).toBeGreaterThan(
      statements.findIndex((sql) => sql.startsWith('INSERT OVERWRITE'))
    );
  });

  it('rolls back and keeps staging when the insert fails', async () => {
    const fake = fakeSnowflake({ failInsert: true });
    await fake.destination.initialize();
    fake.state.staging = [...STAGED_COLUMNS];
    await expect(fake.destination.publishStagedTable(unit())).rejects.toThrow('insert failed');
    const statements = fake.allSql();
    expect(statements).toContain('ROLLBACK');
    expect(statements).not.toContain('COMMIT');
    expect(fake.state.staging).toEqual(STAGED_COLUMNS);
  });

  it('changes nothing when the staging table is already gone', async () => {
    const fake = fakeSnowflake();
    await fake.destination.initialize();
    expect((await fake.destination.publishStagedTable(unit())).rowsAffected).toBe(0);
    expect(fake.connections[1]!.sql).toEqual([
      expect.stringContaining('INFORMATION_SCHEMA.COLUMNS'),
    ]);
  });

  it('replaces a drifted target before a direct load when the role cannot create staging', async () => {
    const fake = fakeSnowflake({
      denyCreate: true,
      targetColumns: ['ID', 'OLD', '_TIME_EXTRACTED', '_DOGSLED_LOADED_AT'],
    });
    await fake.destination.initialize();
    await fake.destination.ensureTable('PUBLIC', 'orders', columns, {
      loadStrategy: 'full_refresh',
      staged: true,
    });
    expect(fake.allSql().some((sql) => sql.startsWith('CREATE OR REPLACE'))).toBe(false);
    await expect(fake.destination.prepareStagingTable(ref, columns)).rejects.toBeInstanceOf(
      StagingNotPermittedError
    );
    expect(
      fake.allSql().some((sql) => sql.startsWith('CREATE OR REPLACE TABLE "PUBLIC"."ORDERS" ('))
    ).toBe(true);
  });

  it('lists staging tables with one catalog query', async () => {
    const fake = fakeSnowflake();
    await fake.destination.initialize();
    expect(await fake.destination.listStagingTables('public')).toEqual([STAGING_UPPER]);
    expect(fake.allSql().at(-1)).toBe(
      `SELECT TABLE_NAME FROM "DB".INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = 'PUBLIC' AND STARTSWITH(TABLE_NAME, '_DOGSLED_STG_')`
    );
  });
});
