import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildDatabricksPublishSql,
  databricksPublishTime,
  DatabricksStagingDestination,
} from '../../../src/runtime/destinations/databricks-staging.js';
import { StagingNotPermittedError } from '../../../src/runtime/destinations/database.js';

import type { StagedTablePublish } from '../../../src/runtime/destinations/database.js';
import type { DatabricksConnectionLike } from '../../../src/runtime/destinations/databricks.js';
import type { SchemaColumn } from '@bobsled-inc/protocol';

const columns: SchemaColumn[] = [
  { name: 'id', type: 'integer', primary_key: true },
  { name: 'doc', type: 'string' },
];
const STAGING = '_dogsled_stg_20261130_0123456789ab_orders';
const TARGET_SQL = '`analytics`.`orders`';
const STAGING_SQL = `\`analytics\`.\`${STAGING}\``;
const TARGET_COLUMNS: Array<[string, string]> = [
  ['id', 'bigint'],
  ['doc', 'string'],
  ['note', 'string'],
  ['_time_extracted', 'timestamp'],
  ['_dogsled_loaded_at', 'timestamp'],
];

/** A SQL warehouse that keeps staging, its properties and its rows, and logs every statement. */
function fakeDatabricks(options: { denyCreate?: boolean } = {}) {
  const statements: string[] = [];
  const failOnce = new Set<string>();
  const state = {
    staging: undefined as Array<[string, string]> | undefined,
    publishAt: undefined as string | undefined,
  };
  const respond = (sql: string): Record<string, unknown>[] => {
    const failure = [...failOnce].find((prefix) => sql.startsWith(prefix));
    if (failure) {
      failOnce.delete(failure);
      throw new Error(`lost connection during ${failure}`);
    }
    if (sql.includes('information_schema.columns')) {
      const columnsOf = sql.includes(`'${STAGING}'`) ? (state.staging ?? []) : TARGET_COLUMNS;
      return columnsOf.map(([name, type]) => ({ column_name: name, full_data_type: type }));
    }
    if (sql.startsWith(`CREATE TABLE IF NOT EXISTS ${STAGING_SQL} LIKE`)) {
      if (options.denyCreate) {
        throw new Error(
          '[INSUFFICIENT_PERMISSIONS] Insufficient privileges: User does not have permission CREATE TABLE on Schema'
        );
      }
      state.staging = TARGET_COLUMNS.filter(([name]) => name !== 'note');
    }
    if (sql.startsWith('SHOW TBLPROPERTIES')) {
      return [
        {
          key: 'dogsled_publish_at',
          value: state.publishAt ?? `Table ${STAGING} does not have property: dogsled_publish_at`,
        },
      ];
    }
    const kept = /SET TBLPROPERTIES \('dogsled_publish_at' = '([^']+)'\)/.exec(sql);
    if (kept) state.publishAt = kept[1];
    if (sql.startsWith('SELECT COUNT(*) AS staged')) return [{ staged: 3 }];
    if (sql.startsWith(`DROP TABLE IF EXISTS ${STAGING_SQL}`)) state.staging = undefined;
    return [];
  };
  const connection: DatabricksConnectionLike = {
    openSession: async () => ({
      executeStatement: async (sql: string) => {
        statements.push(sql);
        const rows = respond(sql);
        return { fetchAll: async () => rows, close: async () => undefined };
      },
      close: async () => undefined,
    }),
    close: async () => undefined,
  };
  const destination = new DatabricksStagingDestination({
    serverHostname: 'example.cloud.databricks.com',
    httpPath: '/sql/1.0/warehouses/example',
    accessToken: 'synthetic-token',
    catalog: 'main',
    schema: 'analytics',
    clientFactory: async () => connection,
  });
  return { destination, statements, state, failOnce };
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

describe('Databricks publish SQL', () => {
  it('replaces the rows of one publish time and the REPLACE slices in one statement', () => {
    const shared = {
      target: TARGET_SQL,
      staging: STAGING_SQL,
      targetColumns: TARGET_COLUMNS.map(([name]) => name),
      stagingColumns: new Set(['id', 'doc', '_time_extracted', '_dogsled_loaded_at']),
      publishAt: '2026-11-30T12:00:00.123456Z',
    };
    expect(
      buildDatabricksPublishSql({
        ...shared,
        fullRefresh: false,
        replace: { key: 'doc', values: ["a'b"] },
      })
    ).toBe(
      `INSERT INTO ${TARGET_SQL} REPLACE WHERE \`_dogsled_loaded_at\` = TIMESTAMP '2026-11-30T12:00:00.123456Z' OR \`doc\` IN ('a''b') ` +
        `SELECT \`id\`, \`doc\`, NULL, \`_time_extracted\`, TIMESTAMP '2026-11-30T12:00:00.123456Z' FROM ${STAGING_SQL}`
    );
    expect(buildDatabricksPublishSql({ ...shared, fullRefresh: true })).toBe(
      `INSERT OVERWRITE ${TARGET_SQL} SELECT \`id\`, \`doc\`, NULL, \`_time_extracted\`, TIMESTAMP '2026-11-30T12:00:00.123456Z' FROM ${STAGING_SQL}`
    );
    expect(databricksPublishTime(new Date('2026-11-30T12:00:00.123Z'))).toMatch(
      /^2026-11-30T12:00:00\.123\d{3}Z$/
    );
  });
});

describe('Databricks staged loads', () => {
  it('stages LIKE the target in bounded inserts, without touching the target', async () => {
    const fake = fakeDatabricks();
    await fake.destination.initialize();
    await fake.destination.prepareStagingTable(ref, columns);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbx-staging-'));
    tempDirs.push(dir);
    const file = path.join(dir, 'orders-1.jsonl');
    fs.writeFileSync(
      file,
      Array.from({ length: 25_000 }, (_, id) => JSON.stringify({ id, doc: 'a' })).join('\n')
    );
    expect((await fake.destination.loadStagingFile(ref, file, columns)).rowsAffected).toBe(25_000);
    expect(fake.statements).toContain(
      `CREATE TABLE IF NOT EXISTS ${STAGING_SQL} LIKE ${TARGET_SQL}`
    );
    const inserts = fake.statements.filter((sql) => sql.startsWith('INSERT'));
    expect(inserts).toHaveLength(3);
    expect(inserts.every((sql) => sql.startsWith(`INSERT INTO ${STAGING_SQL} (`))).toBe(true);
    expect(
      fake.statements.some((sql) => sql.includes(TARGET_SQL) && /DELETE|INSERT/.test(sql))
    ).toBe(false);
  });

  it('publishes an append on one kept publish time, so a retry replaces the same rows', async () => {
    const fake = fakeDatabricks();
    await fake.destination.initialize();
    await fake.destination.prepareStagingTable(ref, columns);
    fake.failOnce.add(`DROP TABLE IF EXISTS ${STAGING_SQL}`);
    const replace = { key: 'doc', values: ['a'] };
    await expect(fake.destination.publishStagedTable(unit({ replace }))).rejects.toThrow(
      'lost connection'
    );
    const publishAt = fake.state.publishAt!;
    expect(publishAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    expect((await fake.destination.publishStagedTable(unit({ replace }))).rowsAffected).toBe(3);
    const inserts = fake.statements.filter((sql) => sql.startsWith(`INSERT INTO ${TARGET_SQL}`));
    expect(inserts).toHaveLength(2);
    for (const sql of inserts) {
      expect(sql).toContain(
        `REPLACE WHERE \`_dogsled_loaded_at\` = TIMESTAMP '${publishAt}' OR \`doc\` IN ('a')`
      );
    }
    expect(fake.statements.filter((sql) => sql.includes('SET TBLPROPERTIES'))).toHaveLength(1);
    expect(fake.state.staging).toBeUndefined();
  });

  it('overwrites the target for a full refresh', async () => {
    const fake = fakeDatabricks();
    await fake.destination.initialize();
    await fake.destination.prepareStagingTable(ref, columns);
    await fake.destination.publishStagedTable(unit({ strategy: 'full_refresh' }));
    expect(
      fake.statements.some((sql) => sql.startsWith(`INSERT OVERWRITE ${TARGET_SQL} SELECT`))
    ).toBe(true);
  });

  it('changes nothing when staging is already gone', async () => {
    const fake = fakeDatabricks();
    await fake.destination.initialize();
    fake.statements.length = 0;
    expect((await fake.destination.publishStagedTable(unit())).rowsAffected).toBe(0);
    expect(fake.statements).toHaveLength(1);
    expect(fake.statements[0]).toContain('information_schema.columns');
  });

  it('gives staging the columns a later schema added to the target', async () => {
    const fake = fakeDatabricks();
    await fake.destination.initialize();
    await fake.destination.prepareStagingTable(ref, columns);
    await fake.destination.prepareStagingTable(ref, columns);
    expect(fake.statements.at(-1)).toBe(`ALTER TABLE ${STAGING_SQL} ADD COLUMNS (\`note\` string)`);
  });

  it('falls back to a direct load when the principal cannot create the staging table', async () => {
    const fake = fakeDatabricks({ denyCreate: true });
    await fake.destination.initialize();
    await expect(fake.destination.prepareStagingTable(ref, columns)).rejects.toBeInstanceOf(
      StagingNotPermittedError
    );
  });
});
