/**
 * Vector columns on a real PostgreSQL where pgvector is in another schema than the role's search
 * path shows, and where it is missing. Set DOGSLED_LOADER_POSTGRES_URL to a superuser URL, for
 * example postgresql://postgres@127.0.0.1:5432/loader_test, to run it; without it the
 * suite skips. Each suite makes its own database and role, and drops them.
 */

import { Readable } from 'node:stream';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { formatVectorColumnLabel } from '@bobsled-inc/protocol';
import type { VectorColumnPlan } from '@bobsled-inc/protocol';

import { runDatabaseLoader } from '../../src/commands/run.js';
import { runVectorLabels } from '../../src/commands/vector-labels.js';
import { BufferingWritable } from '../helpers/stream.js';
import {
  adminUrl,
  at,
  createIsolatedDatabase,
  stream,
  type IsolatedDatabase,
} from './postgres-test-support.js';

describe.skipIf(!adminUrl)('vector columns with the pgvector extension in another schema', () => {
  let db: IsolatedDatabase;
  const rows = async (table: string, columns = 'id, body') =>
    (await db.admin.query(`SELECT ${columns} FROM "${db.schema}"."${table}" ORDER BY id`)).rows;
  const columnType = async (table: string) =>
    (
      await db.admin.query(
        `SELECT pg_catalog.format_type(atttypid, atttypmod) AS type FROM pg_catalog.pg_attribute
         WHERE attrelid = '"${db.schema}"."${table}"'::regclass AND attname = 'body_embedding'`
      )
    ).rows[0]?.['type'];

  beforeAll(async () => {
    db = await createIsolatedDatabase('ext', { extensionSchema: 'extensions' });
  }, 60_000);
  afterAll(async () => {
    await db?.drop();
  }, 60_000);

  it('does not see the extension on the role search path', async () => {
    const asRole = await db.connectAsRole();
    await expect(asRole.query('SELECT NULL::vector(3)')).rejects.toThrow(
      /type "vector" does not exist/
    );
    await asRole.end();
  });

  it('makes a table, appends, and replaces its rows in a full refresh', async () => {
    await db.run(stream('docs_a', 'append', [{ id: 1 }, { id: 2 }]));
    await db.run(stream('docs_a', 'append', [{ id: 3 }]));
    expect(await rows('docs_a')).toHaveLength(3);
    await db.run(stream('docs_a', 'full_refresh', [{ id: 7 }, { id: 8 }]));
    expect((await rows('docs_a')).map((row) => Number(row['id']))).toEqual([7, 8]);
    expect(await columnType('docs_a')).toBe('extensions.vector(3)');
    expect((await rows('docs_a', 'id, body_embedding::text AS v'))[0]?.['v']).toBe('[7,0.5,0.25]');
  }, 60_000);

  it('adds a vector column to an existing table', async () => {
    await db.run(stream('docs_b', 'append', [{ id: 1 }], { vector: false }));
    await db.run(stream('docs_b', 'append', [{ id: 2 }], { vector: 3 }));
    expect(await rows('docs_b')).toHaveLength(2);
    expect((await rows('docs_b', 'id, body_embedding::text AS v'))[1]?.['v']).toBe('[2,0.5,0.25]');
  }, 60_000);

  it('does not take the table for a type change when it is loaded again', async () => {
    await db.run(stream('docs_c', 'append', [{ id: 1 }]), undefined, { schemaBehavior: 'strict' });
    await db.run(stream('docs_c', 'append', [{ id: 2 }]), undefined, { schemaBehavior: 'strict' });
    expect(await rows('docs_c')).toHaveLength(2);
  }, 60_000);

  it('merges rows with vectors, which move with their rows', async () => {
    const merge = (list: Parameters<typeof stream>[2]) => db.run(stream('docs_m', 'merge', list));
    await merge([
      { id: 1, at: at(10) },
      { id: 2, at: at(10) },
    ]);
    await merge([
      { id: 1, at: at(20), vector: [9, 9, 9] },
      { id: 2, at: at(5), vector: [8, 8, 8] },
      { id: 3, at: at(10) },
    ]);
    const vectors = await rows('docs_m', 'id, body_embedding::text AS v');
    expect(vectors.map((row) => row['v'])).toEqual(['[9,9,9]', '[2,0.5,0.25]', '[3,0.5,0.25]']);
  }, 60_000);

  it('rebuilds a vector column in a full refresh', async () => {
    const name = 'docs_r';
    await db.run(stream(name, 'append', [{ id: 1 }, { id: 2 }], { model: 'acme/old' }));
    const target = { model: 'acme/embed-2', dimensions: 4 };
    const plan = await runVectorLabels(
      db.config,
      {
        formatVersion: 1,
        columns: [{ stream: name, column: 'body_embedding', sourceColumn: 'body' }],
        instructions: [{ table: name, column: 'body_embedding', ...target }],
        requestedModel: null,
      },
      { stdout: new BufferingWritable(), stderr: new BufferingWritable() }
    );
    await db.run(
      stream(
        name,
        'full_refresh',
        [
          { id: 1, vector: [1, 2, 3, 4] },
          { id: 2, vector: [1, 2, 3, 5] },
        ],
        { vector: 4, model: target.model }
      ),
      plan
    );
    expect(await columnType(name)).toBe('extensions.vector(4)');
    const label = await db.admin.query(
      `SELECT pg_catalog.col_description(attrelid, attnum) AS label FROM pg_catalog.pg_attribute
       WHERE attrelid = '"${db.schema}"."${name}"'::regclass AND attname = 'body_embedding'`
    );
    expect(label.rows[0]?.['label']).toBe(formatVectorColumnLabel(target));
    expect(await rows(name)).toHaveLength(2);
  }, 60_000);
});

describe.skipIf(!adminUrl)('vector columns in a database without the pgvector extension', () => {
  let db: IsolatedDatabase;

  beforeAll(async () => {
    db = await createIsolatedDatabase('none');
  }, 60_000);
  afterAll(async () => {
    await db?.drop();
  }, 60_000);

  it('stops before it makes any table, and says what an administrator has to do', async () => {
    const plan: VectorColumnPlan = {
      formatVersion: 1,
      columns: [
        {
          stream: 'embedded_second',
          table: 'embedded_second',
          column: 'body_embedding',
          sourceColumn: 'body',
          model: 'acme/embed-1',
          dimensions: 3,
          label: 'written',
          foundLabel: null,
          foreignComment: false,
          requestedModel: null,
          columnDimensions: null,
        },
      ],
    };
    const failure = await runDatabaseLoader(db.config, {
      input: Readable.from([
        ...stream('plain_first', 'append', [{ id: 1 }], { vector: false }),
        ...stream('embedded_second', 'append', [{ id: 1 }]),
      ]),
      stdout: new BufferingWritable(),
      stderr: new BufferingWritable(),
      vectorPlan: plan,
    }).then(
      () => undefined,
      (error: unknown) => error as Error
    );
    expect(failure?.message).toMatch(/CREATE EXTENSION vector;/);
    expect(failure?.message).toMatch(/available on this server/);
    const tables = await db.admin.query(
      'SELECT table_name FROM information_schema.tables WHERE table_schema = $1',
      [db.schema]
    );
    expect(tables.rows).toEqual([]);
  }, 60_000);
});
