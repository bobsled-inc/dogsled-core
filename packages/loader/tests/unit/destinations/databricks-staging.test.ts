import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildDatabricksPublishedSql,
  buildDatabricksPublishSql,
  databricksPublishTime,
  DatabricksStagingDestination,
  isDeltaConflict,
} from '../../../src/runtime/destinations/databricks-staging.js';
import { StagingNotPermittedError } from '../../../src/runtime/destinations/database.js';

import type { StagedTablePublish } from '../../../src/runtime/destinations/database.js';
import type { DatabricksConnectionLike } from '../../../src/runtime/destinations/databricks.js';
import type { LoaderLogger } from '../../../src/runtime/logger.js';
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
/** The load time of the rows that the target holds before publish. */
const OLD = '2026-11-01T00:00:00.000000Z';
const CONFLICT =
  '[DELTA_CONCURRENT_APPEND.WITHOUT_SNAPSHOT_ISOLATION] io.delta.exceptions.ConcurrentAppendException: ' +
  'Files were added to the root of the table by a concurrent update. Please try the operation again.';

interface TargetRow {
  id: number;
  doc: string;
  at: string;
}

/**
 * A SQL warehouse that keeps staging, its properties and the rows of staging and of the target,
 * and logs every statement. A statement can fail before it changes anything (`failOnce`), run and
 * then lose its reply (`loseReply`), or meet a Delta write conflict (`conflicts` times).
 */
function fakeDatabricks(
  options: {
    denyCreate?: boolean;
    /** The principal may not drop a table. */
    denyDrop?: boolean;
    hideCatalog?: boolean;
    conflicts?: number;
    changeOwnershipOnConflict?: boolean;
    /** A new staging table holds no rows, so only a load puts rows in it. */
    emptyOnCreate?: boolean;
    logger?: LoaderLogger;
  } = {}
) {
  const statements: string[] = [];
  const failOnce = new Set<string>();
  const loseReply = new Set<string>();
  const state = {
    staging: undefined as Array<[string, string]> | undefined,
    stagingRows: [] as Array<{ id: number; doc: string }>,
    publishAt: undefined as string | undefined,
    /** Every publish time a publish kept, though a drop takes the property with its table. */
    publishTimes: [] as string[],
    target: [
      { id: 9, doc: 'a', at: OLD },
      { id: 10, doc: 'z', at: OLD },
    ] as TargetRow[],
    conflicts: options.conflicts ?? 0,
    ownership: 'dataset-marker',
  };
  const insertHead = `INSERT INTO ${TARGET_SQL} REPLACE WHERE `;
  const effect = (sql: string): Record<string, unknown>[] => {
    if (sql.includes('information_schema.columns')) {
      const forStaging = sql.includes(`'${STAGING}'`);
      const columnsOf: Array<[string, string]> = forStaging
        ? options.hideCatalog
          ? []
          : (state.staging ?? [])
        : TARGET_COLUMNS;
      return columnsOf.map(([name, type]) => ({ column_name: name, full_data_type: type }));
    }
    if (sql.startsWith(`CREATE TABLE IF NOT EXISTS ${STAGING_SQL} LIKE`)) {
      if (options.denyCreate) {
        throw new Error(
          '[INSUFFICIENT_PERMISSIONS] Insufficient privileges: User does not have permission CREATE TABLE on Schema'
        );
      }
      state.staging = TARGET_COLUMNS.filter(([name]) => name !== 'note');
      state.stagingRows = options.emptyOnCreate
        ? []
        : [
            { id: 1, doc: 'a' },
            { id: 2, doc: 'b' },
            { id: 3, doc: 'c' },
          ];
    }
    if (sql.startsWith(`INSERT INTO ${STAGING_SQL} (`)) {
      for (const tuple of sql.matchAll(/\((-?\d+), '([^']*)'/g)) {
        state.stagingRows.push({ id: Number(tuple[1]), doc: tuple[2]! });
      }
    }
    if (sql.includes('information_schema.tables') && sql.includes('table_type')) {
      return [{ table_type: 'MANAGED' }];
    }
    if (sql.startsWith('SHOW TBLPROPERTIES') && sql.includes('dogsled_temp_dataset')) {
      return [{ key: 'dogsled_temp_dataset', value: state.ownership }];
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
    if (kept) {
      state.publishAt = kept[1];
      state.publishTimes.push(kept[1]!);
    }
    if (sql.startsWith('SELECT COUNT(*) AS staged')) return [{ staged: state.stagingRows.length }];
    const published =
      /^SELECT COUNT\(\*\) AS published FROM \S+ WHERE `_dogsled_loaded_at` = TIMESTAMP '([^']+)'$/.exec(
        sql
      );
    if (published) {
      return [{ published: state.target.filter((row) => row.at === published[1]).length }];
    }
    if (sql.startsWith(insertHead)) {
      if (state.conflicts > 0) {
        state.conflicts -= 1;
        if (options.changeOwnershipOnConflict) state.ownership = 'another-dataset';
        throw new Error(CONFLICT);
      }
      const predicate = sql.slice(insertHead.length, sql.indexOf(' SELECT '));
      const stamp = /TIMESTAMP '([^']+)'/.exec(predicate)![1]!;
      const listed = /`doc` IN \((.*)\)/.exec(predicate)?.[1];
      const docs = listed ? listed.split(', ').map((value) => value.slice(1, -1)) : [];
      state.target = state.target.filter((row) => row.at !== stamp && !docs.includes(row.doc));
      state.target.push(...state.stagingRows.map((row) => ({ ...row, at: stamp })));
    }
    if (sql.startsWith(`INSERT OVERWRITE ${TARGET_SQL} SELECT`)) {
      const stamp = /TIMESTAMP '([^']+)'/.exec(sql)![1]!;
      state.target = state.stagingRows.map((row) => ({ ...row, at: stamp }));
    }
    if (sql.startsWith(`DROP TABLE IF EXISTS ${STAGING_SQL}`)) {
      if (options.denyDrop) {
        throw new Error(
          '[INSUFFICIENT_PERMISSIONS] Insufficient privileges: User does not have permission MANAGE on Table'
        );
      }
      state.staging = undefined;
      state.stagingRows = [];
      state.publishAt = undefined;
    }
    return [];
  };
  const respond = (sql: string): Record<string, unknown>[] => {
    const failure = [...failOnce].find((prefix) => sql.startsWith(prefix));
    if (failure) {
      failOnce.delete(failure);
      throw new Error(`lost connection during ${failure}`);
    }
    const rows = effect(sql);
    const lost = [...loseReply].find((prefix) => sql.startsWith(prefix));
    if (lost) {
      loseReply.delete(lost);
      throw new Error(`lost the reply to ${lost}`);
    }
    return rows;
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
  /** A destination of its own over the same warehouse, as a new process of the same run makes. */
  const build = () =>
    new DatabricksStagingDestination({
      serverHostname: 'example.cloud.databricks.com',
      httpPath: '/sql/1.0/warehouses/example',
      accessToken: 'synthetic-token',
      catalog: 'main',
      schema: 'analytics',
      clientFactory: async () => connection,
      ...(options.logger ? { logger: options.logger } : {}),
    });
  return { destination: build(), restart: build, statements, state, failOnce, loseReply };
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
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A fake whose staging table exists and holds three rows. */
async function staged(options: Parameters<typeof fakeDatabricks>[0] = {}) {
  const fake = fakeDatabricks(options);
  await fake.destination.initialize();
  await fake.destination.prepareStagingTable(ref, columns);
  return fake;
}

const inserts = (fake: ReturnType<typeof fakeDatabricks>) =>
  fake.statements.filter((sql) => sql.startsWith(`INSERT INTO ${TARGET_SQL}`));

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
      `INSERT INTO ${TARGET_SQL} REPLACE WHERE \`_dogsled_loaded_at\` = TIMESTAMP '2026-11-30T12:00:00.123456Z' OR \`doc\` IN ('a\\'b') ` +
        `SELECT \`id\`, \`doc\`, NULL, \`_time_extracted\`, TIMESTAMP '2026-11-30T12:00:00.123456Z' FROM ${STAGING_SQL}`
    );
    expect(buildDatabricksPublishSql({ ...shared, fullRefresh: true })).toBe(
      `INSERT OVERWRITE ${TARGET_SQL} SELECT \`id\`, \`doc\`, NULL, \`_time_extracted\`, TIMESTAMP '2026-11-30T12:00:00.123456Z' FROM ${STAGING_SQL}`
    );
    expect(databricksPublishTime(new Date('2026-11-30T12:00:00.123Z'))).toMatch(
      /^2026-11-30T12:00:00\.123\d{3}Z$/
    );
  });

  it('counts the rows that carry one publish time', () => {
    expect(
      buildDatabricksPublishedSql({ target: TARGET_SQL, publishAt: '2026-11-30T12:00:00.123456Z' })
    ).toBe(
      `SELECT COUNT(*) AS published FROM ${TARGET_SQL} WHERE \`_dogsled_loaded_at\` = TIMESTAMP '2026-11-30T12:00:00.123456Z'`
    );
  });
});

describe('Databricks write conflicts', () => {
  it('knows a Delta write conflict by its exception or by its error class', () => {
    expect(isDeltaConflict(new Error(CONFLICT))).toBe(true);
    expect(isDeltaConflict(new Error('ConcurrentDeleteReadException: a file was deleted'))).toBe(
      true
    );
    expect(isDeltaConflict(new Error('[DELTA_CONCURRENT_WRITE] another writer'))).toBe(true);
    expect(isDeltaConflict(new Error('[INSUFFICIENT_PERMISSIONS] no access'))).toBe(false);
    expect(isDeltaConflict(new Error('lost connection'))).toBe(false);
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
    const stagingInserts = fake.statements.filter((sql) => sql.startsWith('INSERT'));
    expect(stagingInserts).toHaveLength(3);
    expect(stagingInserts.every((sql) => sql.startsWith(`INSERT INTO ${STAGING_SQL} (`))).toBe(
      true
    );
    expect(
      fake.statements.some((sql) => sql.includes(TARGET_SQL) && /DELETE|INSERT/.test(sql))
    ).toBe(false);
  });

  it('counts an insert whose reply was lost as published, when the target holds its publish time', async () => {
    const fake = await staged();
    fake.loseReply.add(`INSERT INTO ${TARGET_SQL}`);
    const replace = { key: 'doc', values: ['a'] };
    expect((await fake.destination.publishStagedTable(unit({ replace }))).rowsAffected).toBe(3);
    const publishAt = fake.state.publishTimes.at(-1)!;
    // The insert ran, though the caller never heard: the REPLACE slice is gone, the rows are in.
    expect(fake.state.target).toEqual([
      { id: 10, doc: 'z', at: OLD },
      { id: 1, doc: 'a', at: publishAt },
      { id: 2, doc: 'b', at: publishAt },
      { id: 3, doc: 'c', at: publishAt },
    ]);
    expect(inserts(fake)).toHaveLength(1);
    expect(fake.state.staging).toBeUndefined();
  });

  it('counts an INSERT OVERWRITE whose reply was lost as published', async () => {
    const fake = await staged();
    fake.loseReply.add(`INSERT OVERWRITE ${TARGET_SQL}`);
    const published = await fake.destination.publishStagedTable(unit({ strategy: 'full_refresh' }));
    expect(published.rowsAffected).toBe(3);
    expect(fake.statements.filter((sql) => sql.startsWith('INSERT OVERWRITE'))).toHaveLength(1);
    expect(fake.state.target.map((row) => row.id)).toEqual([1, 2, 3]);
    expect(fake.state.staging).toBeUndefined();
  });

  it('fails with its own error when the target cannot be read again, and a rerun replaces the rows', async () => {
    const { logger, warn } = fakeLogger();
    const fake = await staged({ logger });
    fake.loseReply.add(`INSERT INTO ${TARGET_SQL}`);
    fake.failOnce.add('SELECT COUNT(*) AS published');
    const replace = { key: 'doc', values: ['a'] };
    await expect(fake.destination.publishStagedTable(unit({ replace }))).rejects.toThrow(
      'lost the reply'
    );
    expect(warn).toHaveBeenCalledWith(
      'publish_recheck_failed',
      expect.objectContaining({ table: STAGING })
    );
    const publishAt = fake.state.publishAt!;
    expect(publishAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    expect(fake.state.target.map((row) => row.id)).toEqual([10, 1, 2, 3]);

    expect((await fake.destination.publishStagedTable(unit({ replace }))).rowsAffected).toBe(3);
    expect(fake.state.target).toEqual([
      { id: 10, doc: 'z', at: OLD },
      { id: 1, doc: 'a', at: publishAt },
      { id: 2, doc: 'b', at: publishAt },
      { id: 3, doc: 'c', at: publishAt },
    ]);
    for (const sql of inserts(fake)) {
      expect(sql).toContain(
        `REPLACE WHERE \`_dogsled_loaded_at\` = TIMESTAMP '${publishAt}' OR \`doc\` IN ('a')`
      );
    }
    expect(inserts(fake)).toHaveLength(2);
    expect(fake.statements.filter((sql) => sql.includes('SET TBLPROPERTIES'))).toHaveLength(1);
    expect(fake.state.staging).toBeUndefined();
  });

  it('does not fail a publish that committed when dropping staging fails, and a rerun changes nothing', async () => {
    const { logger, warn } = fakeLogger();
    const fake = await staged({ logger });
    fake.failOnce.add(`DROP TABLE IF EXISTS ${STAGING_SQL}`);
    expect((await fake.destination.publishStagedTable(unit())).rowsAffected).toBe(3);
    expect(warn).toHaveBeenCalledWith(
      'staging_table_drop_failed',
      expect.objectContaining({ table: STAGING })
    );
    // The drop failed, so staging lingers. A rerun sends the statement on the same publish time.
    expect(fake.state.staging).toBeDefined();
    const publishAt = fake.state.publishAt!;
    expect((await fake.destination.publishStagedTable(unit())).rowsAffected).toBe(3);
    expect(inserts(fake)).toHaveLength(2);
    expect(fake.state.target.filter((row) => row.at === publishAt)).toHaveLength(3);
    expect(fake.statements.filter((sql) => sql.includes('SET TBLPROPERTIES'))).toHaveLength(1);
    expect(fake.state.staging).toBeUndefined();
  });

  it('sends the insert again after a Delta write conflict, with the same publish time', async () => {
    const fake = await staged({ conflicts: 2 });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const publishing = fake.destination.publishStagedTable(
      unit({ replace: { key: 'doc', values: ['a'] } })
    );
    await vi.advanceTimersByTimeAsync(200_000);
    expect((await publishing).rowsAffected).toBe(3);
    const publishAt = fake.state.publishTimes.at(-1)!;
    expect(inserts(fake)).toHaveLength(3);
    expect(fake.statements.filter((sql) => sql.includes('SET TBLPROPERTIES'))).toHaveLength(1);
    expect(fake.state.target).toEqual([
      { id: 10, doc: 'z', at: OLD },
      { id: 1, doc: 'a', at: publishAt },
      { id: 2, doc: 'b', at: publishAt },
      { id: 3, doc: 'c', at: publishAt },
    ]);
    expect(fake.state.staging).toBeUndefined();
  });

  it('checks target ownership again before writing after a Delta conflict', async () => {
    const fake = await staged({ conflicts: 1, changeOwnershipOnConflict: true });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const publishing = fake.destination.publishStagedTable(
      unit({ ownershipMarker: 'dataset-marker' })
    );
    const rejected = expect(publishing).rejects.toThrow(/not owned by the requested dataset/);

    await vi.advanceTimersByTimeAsync(200_000);
    await rejected;
    expect(inserts(fake)).toHaveLength(1);
    expect(fake.state.target.map((row) => row.id)).toEqual([9, 10]);
    expect(fake.state.staging).toBeDefined();
  });

  it('gives up on a Delta write conflict that does not clear, and keeps staging', async () => {
    const fake = await staged({ conflicts: 10 });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const publishing = fake.destination.publishStagedTable(unit());
    const outcome = expect(publishing).rejects.toThrow(/ConcurrentAppendException/);
    await vi.advanceTimersByTimeAsync(400_000);
    await outcome;
    expect(inserts(fake)).toHaveLength(4);
    expect(fake.state.staging).toBeDefined();
    expect(fake.state.target.map((row) => row.id)).toEqual([9, 10]);
  });

  it.each(['append', 'full_refresh'] as const)(
    'starts a repeated attempt from an empty staging table, under a publish time of its own (%s)',
    async (strategy) => {
      const fake = fakeDatabricks({ emptyOnCreate: true });
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbx-repeat-'));
      tempDirs.push(dir);
      const file = path.join(dir, 'orders-1.jsonl');
      fs.writeFileSync(
        file,
        ['a', 'b', 'c'].map((doc, index) => JSON.stringify({ id: index + 1, doc })).join('\n')
      );
      const attempt = async (destination: DatabricksStagingDestination) => {
        await destination.initialize();
        await destination.prepareStagingTable(ref, columns);
        await destination.loadStagingFile(ref, file, columns);
      };

      await attempt(fake.destination);
      fake.failOnce.add(`DROP TABLE IF EXISTS ${STAGING_SQL}`);
      expect(
        (await fake.destination.publishStagedTable(unit({ strategy, rows: 3 }))).rowsAffected
      ).toBe(3);
      const earlier = fake.state.publishTimes.at(-1)!;
      // A publish never empties staging, so the failed drop left the published rows in it, and
      // the publish time that stamped them.
      expect(fake.state.stagingRows).toHaveLength(3);
      expect(fake.state.publishAt).toBe(earlier);

      // The host died before it saved its state, so the same attempt runs again in a new process.
      const repeat = fake.restart();
      await attempt(repeat);
      expect(fake.state.stagingRows).toHaveLength(3);
      expect(fake.state.publishAt).toBeUndefined();
      expect((await repeat.publishStagedTable(unit({ strategy, rows: 3 }))).rowsAffected).toBe(3);

      const later = fake.state.publishTimes.at(-1)!;
      expect(later).not.toBe(earlier);
      if (strategy === 'full_refresh') {
        expect(fake.state.target.map((row) => row.id)).toEqual([1, 2, 3]);
      } else {
        // The earlier try had published, so its rows stay beside the repeat's: the host-death
        // window that staged mode shrinks to the publish step, not one it closes.
        expect(fake.state.target.filter((row) => row.at === earlier)).toHaveLength(3);
        expect(fake.state.target.filter((row) => row.at === later)).toHaveLength(3);
      }
      expect(fake.state.staging).toBeUndefined();
    }
  );

  it.each(['append', 'full_refresh'] as const)(
    'refuses a staging table that holds a batch twice, as a resent insert can leave it (%s)',
    async (strategy) => {
      const fake = fakeDatabricks({ emptyOnCreate: true });
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbx-twice-'));
      tempDirs.push(dir);
      const file = path.join(dir, 'orders-1.jsonl');
      fs.writeFileSync(
        file,
        ['a', 'b', 'c'].map((doc, index) => JSON.stringify({ id: index + 1, doc })).join('\n')
      );
      await fake.destination.initialize();
      await fake.destination.prepareStagingTable(ref, columns);
      await fake.destination.loadStagingFile(ref, file, columns);
      await fake.destination.loadStagingFile(ref, file, columns);
      expect(fake.state.stagingRows).toHaveLength(6);

      await expect(
        fake.destination.publishStagedTable(unit({ strategy, rows: 3 }))
      ).rejects.toThrow(/holds 6 rows, but the run staged 3, so nothing was published/);
      expect(
        fake.statements.some(
          (sql) => sql.startsWith('INSERT OVERWRITE') || sql.startsWith(`INSERT INTO ${TARGET_SQL}`)
        )
      ).toBe(false);
      expect(fake.state.target.map((row) => row.id)).toEqual([9, 10]);
      expect(fake.state.staging).toBeDefined();
    }
  );

  it('does not take rows of an earlier try for its own commit when the statement fails', async () => {
    const fake = await staged();
    // An earlier try left two rows of this publish time in the target, and kept the time. This
    // statement fails before it changes anything: those rows are not its commit.
    const earlier = '2026-11-30T12:00:00.123456Z';
    fake.state.publishAt = earlier;
    fake.state.target.push({ id: 1, doc: 'a', at: earlier }, { id: 2, doc: 'b', at: earlier });
    fake.failOnce.add(`INSERT INTO ${TARGET_SQL}`);
    await expect(fake.destination.publishStagedTable(unit({ rows: 3 }))).rejects.toThrow(
      'lost connection'
    );
    expect(fake.state.staging).toBeDefined();
    expect(fake.state.target.filter((row) => row.at === earlier)).toHaveLength(2);
  });

  it('counts a statement as committed only when the target holds all the rows it staged', async () => {
    const fake = await staged();
    const publishAt = '2026-11-30T12:00:00.123456Z';
    fake.state.publishAt = publishAt;
    // The statement ran and lost its reply: the target holds the 3 staged rows of that time.
    fake.loseReply.add(`INSERT INTO ${TARGET_SQL}`);
    expect((await fake.destination.publishStagedTable(unit({ rows: 3 }))).rowsAffected).toBe(3);
    expect(fake.state.target.filter((row) => row.at === publishAt)).toHaveLength(3);
    expect(fake.state.staging).toBeUndefined();
  });

  it('loads straight into the target when the principal cannot drop the staging table a try left', async () => {
    const fake = fakeDatabricks({ denyDrop: true });
    await fake.destination.initialize();
    await fake.destination.prepareStagingTable(ref, columns);
    const repeat = fake.restart();
    await repeat.initialize();
    const failure = await repeat.prepareStagingTable(ref, columns).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(StagingNotPermittedError);
    expect((failure as Error).message).toContain(`cannot drop the staging table ${STAGING}`);
  });

  it('publishes a staging table that holds the rows the run staged', async () => {
    const fake = await staged();
    expect((await fake.destination.publishStagedTable(unit({ rows: 3 }))).rowsAffected).toBe(3);
    expect(inserts(fake)).toHaveLength(1);
  });

  it('moves nothing from an empty staging table, and reports the rows the run staged', async () => {
    const fake = await staged();
    fake.state.stagingRows = [];
    const published = await fake.destination.publishStagedTable(
      unit({ strategy: 'full_refresh', rows: 3 })
    );
    expect(published.rowsAffected).toBe(3);
    // INSERT OVERWRITE of no rows would empty the target.
    expect(
      fake.statements.some(
        (sql) => sql.startsWith('INSERT OVERWRITE') || sql.startsWith(`INSERT INTO ${TARGET_SQL}`)
      )
    ).toBe(false);
    expect(fake.state.target.map((row) => row.id)).toEqual([9, 10]);
    expect(fake.state.staging).toBeUndefined();
  });

  it('does not send the insert again after an error that is not a write conflict', async () => {
    const fake = await staged();
    fake.failOnce.add(`INSERT INTO ${TARGET_SQL}`);
    await expect(fake.destination.publishStagedTable(unit())).rejects.toThrow('lost connection');
    expect(inserts(fake)).toHaveLength(1);
    expect(fake.state.staging).toBeDefined();
  });

  it('overwrites the target for a full refresh', async () => {
    const fake = await staged();
    await fake.destination.publishStagedTable(unit({ strategy: 'full_refresh' }));
    expect(
      fake.statements.some((sql) => sql.startsWith(`INSERT OVERWRITE ${TARGET_SQL} SELECT`))
    ).toBe(true);
    expect(fake.state.target.map((row) => row.id)).toEqual([1, 2, 3]);
  });

  it('changes nothing when staging is already gone and reports it', async () => {
    const fake = fakeDatabricks();
    await fake.destination.initialize();
    fake.statements.length = 0;
    expect(await fake.destination.publishStagedTable(unit({ rows: 3 }))).toEqual({
      rowsAffected: 0,
      alreadyPublished: true,
    });
    expect(fake.statements).toHaveLength(1);
    expect(fake.statements.every((sql) => sql.includes('information_schema.columns'))).toBe(true);
  });

  it('gives staging the columns a later schema added to the target', async () => {
    const fake = await staged();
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

  it('falls back to a direct load when the catalog does not list the staging table', async () => {
    const fake = fakeDatabricks({ hideCatalog: true });
    await fake.destination.initialize();
    await expect(fake.destination.prepareStagingTable(ref, columns)).rejects.toBeInstanceOf(
      StagingNotPermittedError
    );
    expect(fake.statements).toContain(`DROP TABLE IF EXISTS ${STAGING_SQL}`);
    expect(fake.state.staging).toBeUndefined();
  });

  it('says so when it cannot drop that staging table either', async () => {
    const fake = fakeDatabricks({ hideCatalog: true });
    await fake.destination.initialize();
    fake.failOnce.add('DROP TABLE IF EXISTS');
    const failure = await fake.destination
      .prepareStagingTable(ref, columns)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(StagingNotPermittedError);
    expect((failure as Error).message).toContain(`could not drop the staging table ${STAGING}`);
  });
});
