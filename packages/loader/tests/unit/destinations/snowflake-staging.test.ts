import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { StagingNotPermittedError } from '../../../src/runtime/destinations/database.js';
import { SnowflakeDestination } from '../../../src/runtime/destinations/snowflake.js';
import { copyLoadedRows } from '../../../src/runtime/destinations/snowflake-copy-result.js';
import { SnowflakeStagingDestination } from '../../../src/runtime/destinations/snowflake-staging.js';

import type { StagedTablePublish } from '../../../src/runtime/destinations/database.js';
import type {
  SnowflakeConnectionLike,
  SnowflakeStatementResult,
} from '../../../src/runtime/destinations/snowflake.js';
import type { LoaderLogger } from '../../../src/runtime/logger.js';
import type { SchemaColumn } from '@bobsled-inc/protocol';

const columns: SchemaColumn[] = [
  { name: 'id', type: 'integer', primary_key: true },
  { name: 'title', type: 'string' },
];
const STAGING = '_dogsled_stg_20261130_0123456789ab_orders';
const STAGING_UPPER = STAGING.toUpperCase();
const QUALIFIED_STAGING = `"PUBLIC"."${STAGING_UPPER}"`;
const STAGED_COLUMNS = ['ID', 'TITLE', '_TIME_EXTRACTED', '_DOGSLED_LOADED_AT'];

/**
 * Snowflake connections that record their statements and share one warehouse's state. A
 * transaction that rolls back, or a COMMIT that is lost, puts staging back as BEGIN found it.
 */
function fakeSnowflake(
  options: {
    denyCreate?: boolean;
    failInsert?: boolean;
    deleteCount?: number;
    targetColumns?: string[];
    /** The COMMIT's reply is lost and the connection dies: `applied` says the server ran it. */
    loseCommit?: 'applied' | 'rolled-back';
    failDrop?: boolean;
    /** Connections from this index on answer every statement with an error. */
    unreachableFrom?: number;
    /** What a COPY INTO answers: one row per file loaded, or the status of a COPY with no file. */
    copyResult?: 'files' | 'no files';
    /** Build the base class, to compare what the staging class asks for. */
    plain?: boolean;
    logger?: LoaderLogger;
  } = {}
) {
  const connections: Array<{ sql: string[]; destroyed: boolean; dead: boolean }> = [];
  const state = {
    staging: undefined as string[] | undefined,
    staged: 3,
    target: options.targetColumns ?? STAGED_COLUMNS,
  };
  let atBegin = state.staged;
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
    if (sql.startsWith('COPY INTO')) {
      if (options.copyResult === 'files') {
        return result([
          { file: 'orders-1.jsonl', status: 'LOADED', rows_parsed: 3, rows_loaded: 3 },
        ]);
      }
      if (options.copyResult === 'no files') {
        return result([{ status: 'Copy executed with 0 files processed.' }], 1);
      }
      return result([], 3);
    }
    if (sql.startsWith('INSERT') && options.failInsert) throw new Error('insert failed');
    if (sql === 'BEGIN') atBegin = state.staged;
    if (sql === 'ROLLBACK') state.staged = atBegin;
    if (sql === `DELETE FROM ${QUALIFIED_STAGING}`) {
      const deleted = options.deleteCount ?? state.staged;
      state.staged = 0;
      return result([{ 'number of rows deleted': deleted }], deleted);
    }
    if (sql === `DROP TABLE IF EXISTS ${QUALIFIED_STAGING}`) {
      if (options.failDrop) throw new Error('drop failed');
      state.staging = undefined;
    }
    return result();
  };
  const connectionFactory = (): SnowflakeConnectionLike => {
    const record = { sql: [] as string[], destroyed: false, dead: false };
    const index = connections.push(record) - 1;
    return {
      connect: async () => undefined,
      execute: async ({ sqlText }) => {
        record.sql.push(sqlText);
        if (options.unreachableFrom !== undefined && index >= options.unreachableFrom) {
          throw new Error('unreachable');
        }
        if (record.dead) throw new Error('network failure');
        if (sqlText === 'COMMIT' && options.loseCommit) {
          record.dead = true;
          if (options.loseCommit === 'rolled-back') state.staged = atBegin;
          throw new Error('network failure');
        }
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
  const Destination = options.plain ? SnowflakeDestination : SnowflakeStagingDestination;
  const destination = new Destination({
    account: 'example',
    username: 'loader',
    password: 'synthetic-password',
    warehouse: 'WH',
    database: 'DB',
    schema: 'PUBLIC',
    connectionFactory,
    ...(options.logger ? { logger: options.logger } : {}),
  }) as SnowflakeStagingDestination;
  const allSql = () => connections.flatMap((connection) => connection.sql);
  return { destination, connections, state, allSql };
}

function fakeLogger() {
  const warn = vi.fn();
  const logger: LoaderLogger = { info: vi.fn(), warn, error: vi.fn(), metric: vi.fn() };
  return { logger, warn };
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

  it('rolls back its target write when another publisher drains staging first', async () => {
    const fake = fakeSnowflake({ deleteCount: 0 });
    await fake.destination.initialize();
    fake.state.staging = [...STAGED_COLUMNS];

    await expect(fake.destination.publishStagedTable(unit({ rows: 3 }))).rejects.toThrow(
      'Snowflake staging rows changed during publish.'
    );
    expect(fake.allSql().some((sql) => sql.startsWith('INSERT INTO'))).toBe(true);
    expect(fake.allSql()).toContain('ROLLBACK');
    expect(fake.allSql()).not.toContain('COMMIT');
  });

  it('changes nothing when the staging table is already gone', async () => {
    const fake = fakeSnowflake();
    await fake.destination.initialize();
    expect(await fake.destination.publishStagedTable(unit({ rows: 3 }))).toEqual({
      rowsAffected: 0,
      alreadyPublished: true,
    });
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

  it('overwrites nothing when a full refresh is published again after its commit', async () => {
    const fake = fakeSnowflake();
    await fake.destination.initialize();
    fake.state.staging = [...STAGED_COLUMNS];
    const first = await fake.destination.publishStagedTable(unit({ strategy: 'full_refresh' }));
    expect(first.rowsAffected).toBe(3);

    // The staging table is there again, and empty, as when the drop after the commit failed.
    fake.state.staging = [...STAGED_COLUMNS];
    const again = await fake.destination.publishStagedTable(unit({ strategy: 'full_refresh' }));
    expect(again.rowsAffected).toBe(0);
    expect(fake.connections[2]!.sql.some((sql) => sql.startsWith('INSERT'))).toBe(false);
    expect(fake.connections[2]!.sql).toContain('COMMIT');
    expect(fake.allSql().filter((sql) => sql.startsWith('INSERT OVERWRITE'))).toHaveLength(1);
  });

  it('does not fail a publish that committed when dropping staging fails', async () => {
    const { logger, warn } = fakeLogger();
    const fake = fakeSnowflake({ failDrop: true, logger });
    await fake.destination.initialize();
    fake.state.staging = [...STAGED_COLUMNS];
    expect((await fake.destination.publishStagedTable(unit())).rowsAffected).toBe(3);
    expect(warn).toHaveBeenCalledWith(
      'staging_table_drop_failed',
      expect.objectContaining({ table: STAGING })
    );
  });

  it('fails a replace of the target when dropping staging fails, and keeps staging', async () => {
    // The replace never empties staging. Reported as a success with staging left full, it would
    // let a later publish of this folder run the replace again and put the old rows back over
    // newer ones. A failed full refresh is harmless: the host discards the run and tries again.
    const { logger, warn } = fakeLogger();
    const fake = fakeSnowflake({ failDrop: true, logger });
    await fake.destination.initialize();
    fake.state.staging = [...STAGED_COLUMNS];
    await expect(
      fake.destination.publishStagedTable(
        unit({ strategy: 'full_refresh', replaceTarget: { clusterBy: [] } })
      )
    ).rejects.toThrow('drop failed');
    expect(fake.state.staging).toEqual(STAGED_COLUMNS);
    expect(warn).not.toHaveBeenCalledWith('staging_table_drop_failed', expect.anything());
  });

  it('counts a COMMIT whose reply was lost as published when staging is empty', async () => {
    const fake = fakeSnowflake({ loseCommit: 'applied' });
    await fake.destination.initialize();
    fake.state.staging = [...STAGED_COLUMNS];
    const published = await fake.destination.publishStagedTable(unit());
    expect(published.rowsAffected).toBe(3);
    // The failed publish, then the check on a connection of its own. Neither tries again.
    expect(fake.connections).toHaveLength(3);
    expect(fake.connections[2]!.destroyed).toBe(true);
    expect(fake.connections[2]!.sql).toEqual([
      expect.stringContaining('INFORMATION_SCHEMA.COLUMNS'),
      `SELECT COUNT(*) AS STAGED FROM ${QUALIFIED_STAGING}`,
    ]);
    expect(fake.allSql().filter((sql) => sql.startsWith('INSERT'))).toHaveLength(1);
  });

  it('fails with its own error when the COMMIT did not apply', async () => {
    const fake = fakeSnowflake({ loseCommit: 'rolled-back' });
    await fake.destination.initialize();
    fake.state.staging = [...STAGED_COLUMNS];
    await expect(fake.destination.publishStagedTable(unit())).rejects.toThrow('network failure');
    expect(fake.state.staged).toBe(3);
    expect(fake.state.staging).toEqual(STAGED_COLUMNS);
  });

  it('fails with its own error when staging cannot be read again after a lost COMMIT', async () => {
    const { logger, warn } = fakeLogger();
    const fake = fakeSnowflake({ loseCommit: 'applied', unreachableFrom: 2, logger });
    await fake.destination.initialize();
    fake.state.staging = [...STAGED_COLUMNS];
    await expect(fake.destination.publishStagedTable(unit())).rejects.toThrow('network failure');
    expect(warn).toHaveBeenCalledWith(
      'publish_recheck_failed',
      expect.objectContaining({ error: 'unreachable' })
    );
  });

  const guarded: Array<{ name: string; overrides: Partial<StagedTablePublish> }> = [
    { name: 'a transaction', overrides: {} },
    {
      name: 'a replaced target',
      overrides: { strategy: 'full_refresh', replaceTarget: { clusterBy: [] } },
    },
  ];

  it.each(guarded)(
    'refuses a staging table that holds more rows than the run staged, for $name',
    async ({ overrides }) => {
      const fake = fakeSnowflake();
      await fake.destination.initialize();
      fake.state.staging = [...STAGED_COLUMNS];
      fake.state.staged = 6;
      await expect(
        fake.destination.publishStagedTable(unit({ ...overrides, rows: 3 }))
      ).rejects.toThrow(/holds 6 rows, but the run staged 3, so nothing was published/);
      const statements = fake.allSql();
      expect(statements.some((sql) => /^(INSERT|CREATE OR REPLACE)/.test(sql))).toBe(false);
      expect(statements).not.toContain('COMMIT');
      // Nothing moved, so staging stays for a discard.
      expect(fake.state.staging).toEqual(STAGED_COLUMNS);
    }
  );

  it.each(guarded)(
    'publishes a staging table that holds the rows the run staged, for $name',
    async ({ overrides }) => {
      const fake = fakeSnowflake();
      await fake.destination.initialize();
      fake.state.staging = [...STAGED_COLUMNS];
      const published = await fake.destination.publishStagedTable(unit({ ...overrides, rows: 3 }));
      expect(published.rowsAffected).toBe(3);
      expect(fake.state.staging).toBeUndefined();
    }
  );

  it('reports the rows the run staged when staging is already empty, and moves nothing', async () => {
    const fake = fakeSnowflake();
    await fake.destination.initialize();
    fake.state.staging = [...STAGED_COLUMNS];
    fake.state.staged = 0;
    const published = await fake.destination.publishStagedTable(
      unit({ strategy: 'full_refresh', rows: 3 })
    );
    expect(published.rowsAffected).toBe(3);
    expect(fake.allSql().some((sql) => sql.startsWith('INSERT'))).toBe(false);
  });

  it('counts the rows of a COPY from the files it loaded, not from the updated rows', async () => {
    const fake = fakeSnowflake({ copyResult: 'files' });
    await fake.destination.initialize();
    await fake.destination.prepareStagingTable(ref, columns);
    expect((await fake.destination.loadStagingFile(ref, flushedFile(), columns)).rowsAffected).toBe(
      3
    );
  });

  it('counts no rows for a COPY that found no file to load', async () => {
    const fake = fakeSnowflake({ copyResult: 'no files' });
    await fake.destination.initialize();
    await fake.destination.prepareStagingTable(ref, columns);
    expect((await fake.destination.loadStagingFile(ref, flushedFile(), columns)).rowsAffected).toBe(
      0
    );
  });

  it('sums the rows loaded over the files of a COPY, whatever the case of the column', () => {
    const answer = (
      rows: Array<Record<string, unknown>>,
      affected = 0
    ): SnowflakeStatementResult => ({
      getRows: () => rows,
      getAffectedRows: () => affected,
      getColumns: () => [],
    });
    expect(copyLoadedRows(answer([{ ROWS_LOADED: 2 }, { rows_loaded: '5' }]))).toBe(7);
    expect(copyLoadedRows(answer([], 4))).toBe(4);
    expect(copyLoadedRows(answer([{ status: 'Copy executed with 0 files processed.' }], 1))).toBe(
      0
    );
    expect(copyLoadedRows(answer([{ STATUS: 'Copy executed with 0 files processed.' }], 1))).toBe(
      0
    );
  });
});

describe('Snowflake loads that are not staged, through the staging class', () => {
  it('replaces a drifted target at once, as the base class does, and stages nothing', async () => {
    const targetColumns = ['ID', 'OLD', '_TIME_EXTRACTED', '_DOGSLED_LOADED_AT'];
    const run = async (plain: boolean) => {
      const fake = fakeSnowflake({ plain, targetColumns });
      await fake.destination.initialize();
      await fake.destination.ensureTable('PUBLIC', 'orders', columns, {
        loadStrategy: 'full_refresh',
        keyProperties: ['id'],
      });
      return fake.allSql();
    };
    const plain = await run(true);
    const staging = await run(false);
    expect(staging).toEqual(plain);
    expect(plain.some((sql) => sql.startsWith('CREATE OR REPLACE TABLE "PUBLIC"."ORDERS" ('))).toBe(
      true
    );
    expect(plain.some((sql) => sql.toUpperCase().includes('_DOGSLED_STG_'))).toBe(false);
  });
});
