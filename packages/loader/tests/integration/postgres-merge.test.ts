/**
 * Merge loads and the schema step against a real PostgreSQL, as a role that can use its schema and
 * cannot create anything in the database. Set DOGSLED_LOADER_POSTGRES_URL to a superuser URL, for
 * example postgresql://postgres@127.0.0.1:5432/loader_test, to run it; without it the
 * suite skips. The suite makes its own database and role, and drops them.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  adminUrl,
  at,
  createIsolatedDatabase,
  stream,
  type IsolatedDatabase,
  type Row,
} from './postgres-test-support.js';

describe.skipIf(!adminUrl)(
  'PostgreSQL merge loads, as a role that cannot create in the database',
  () => {
    let db: IsolatedDatabase;
    const rows = async (table: string) =>
      (await db.admin.query(`SELECT id, body FROM "${db.schema}"."${table}" ORDER BY id`)).rows.map(
        (row) => [Number(row['id']), row['body']] as const
      );
    const merge = (table: string, list: Row[]) =>
      db.run(stream(table, 'merge', list, { vector: false }));

    beforeAll(async () => {
      db = await createIsolatedDatabase('merge');
    }, 60_000);
    afterAll(async () => {
      await db?.drop();
    }, 60_000);

    it('has no right to create a schema, and the schema exists', async () => {
      const can = await db.admin.query(
        `SELECT pg_catalog.has_database_privilege($1, $2, 'CREATE') AS can`,
        [db.role, db.database]
      );
      expect(can.rows[0]?.['can']).toBe(false);
      await db.run(stream('plain', 'append', [{ id: 1 }], { vector: false }));
      expect(await rows('plain')).toEqual([[1, 'note 1']]);
    }, 60_000);

    it('says what to ask for when the schema is missing', async () => {
      const error = await db
        .run(stream('plain', 'append', [{ id: 1 }], { vector: false }), undefined, {
          schema: 'not_made_yet',
        })
        .then(
          () => undefined,
          (failure: unknown) => failure as Error
        );
      expect(error?.message).toContain(
        'Schema "not_made_yet" does not exist, and the Postgres role cannot create it.'
      );
    }, 60_000);

    it('inserts every row with a NULL key, and still keeps the newest row of each complete key', async () => {
      const table = 'null_keys';
      const bodies = async () =>
        (
          await db.admin.query(`SELECT id, body FROM "${db.schema}"."${table}" ORDER BY body`)
        ).rows.map((row) => `${row['id'] === null ? 'null' : row['id']}:${row['body']}`);
      await merge(table, [
        { id: null, body: 'a', at: at(1) },
        { id: null, body: 'b', at: at(2) },
        { id: 1, body: 'one early', at: at(1) },
        { id: 1, body: 'one late', at: at(3) },
      ]);
      expect(await bodies()).toEqual(['null:a', 'null:b', '1:one late']);
      // A NULL key never matches the row of an earlier batch, so it lands again.
      await merge(table, [
        { id: null, body: 'a', at: at(5) },
        { id: 1, body: 'one newer', at: at(6) },
      ]);
      expect(await bodies()).toEqual(['null:a', 'null:a', 'null:b', '1:one newer']);
    }, 60_000);

    it('lets two runs create the same missing schema at the same moment', async () => {
      const rounds = 10;
      for (let round = 0; round < rounds; round += 1) {
        const schema = `raced_${round}`;
        // The role may create schemas only while the round runs.
        await db.admin.query(`GRANT CREATE ON DATABASE "${db.database}" TO "${db.role}"`);
        const runs = Array.from({ length: 4 }, (_, index) =>
          db.run(
            stream(`raced_${index}`, 'append', [{ id: round }], { vector: false }),
            undefined,
            {
              schema,
            }
          )
        );
        const results = await Promise.allSettled(runs);
        await db.admin.query(`REVOKE CREATE ON DATABASE "${db.database}" FROM "${db.role}"`);
        expect(results.filter((result) => result.status === 'rejected')).toEqual([]);
      }
    }, 120_000);

    it('inserts new keys, and updates a key only when the new row is not older', async () => {
      await merge('merged', [
        { id: 1, body: 'one', at: at(10) },
        { id: 2, body: 'two', at: at(10) },
        { id: 3, body: 'three', at: at(10) },
        { id: 4, body: 'four', at: at(10) },
      ]);
      expect(await rows('merged')).toHaveLength(4);
      // A row that was loaded without a time.
      await db.admin.query(
        `UPDATE "${db.schema}"."merged" SET _time_extracted = NULL WHERE id = 4`
      );

      await merge('merged', [
        { id: 1, body: 'one newer', at: at(20) },
        { id: 2, body: 'two older', at: at(5) },
        { id: 3, body: 'three equal', at: at(10) },
        { id: 4, body: 'four dated', at: at(1) },
        { id: 5, body: 'five new', at: at(10) },
      ]);
      expect(await rows('merged')).toEqual([
        [1, 'one newer'],
        [2, 'two'],
        [3, 'three equal'],
        [4, 'four dated'],
        [5, 'five new'],
      ]);

      // The same rows again change nothing that shows.
      await merge('merged', [{ id: 1, body: 'one newer', at: at(20) }]);
      expect(await rows('merged')).toHaveLength(5);

      // Of two rows with one key in one batch, the later one is kept.
      await merge('merged', [
        { id: 6, body: 'six early', at: at(1) },
        { id: 6, body: 'six late', at: at(3) },
        { id: 6, body: 'six middle', at: at(2) },
      ]);
      expect((await rows('merged')).find(([id]) => id === 6)?.[1]).toBe('six late');
    }, 60_000);
  }
);
