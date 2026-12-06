/**
 * Vector column labels against real warehouses. Each warehouse runs only when its variables are
 * set; without them the suite skips. Tables carry a random prefix and are dropped afterwards.
 *
 * - Postgres (with pgvector): DOGSLED_LOADER_POSTGRES_URL, for example
 *   postgresql://postgres@127.0.0.1:5432/loader_test. Each run uses its own schema.
 * - Snowflake (key pair): DOGSLED_LOADER_SNOWFLAKE_ACCOUNT, _USER, _ROLE, _WAREHOUSE, _DATABASE,
 *   _SCHEMA and _PRIVATE_KEY_PATH
 * - BigQuery (application default credentials): DOGSLED_LOADER_BIGQUERY_PROJECT, _DATASET and
 *   _LOCATION
 */

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  formatVectorColumnLabel,
  type VectorColumnInstruction,
  type VectorColumnPlan,
  type VectorColumnRequest,
} from '@bobsled-inc/protocol';

import { runDatabaseLoader } from '../../src/commands/run.js';
import {
  createDefaultDatabaseDestination,
  type DatabaseDestConfig,
} from '../../src/commands/run-database-destination.js';
import {
  databaseTargetSchema,
  destinationTableNamer,
  runVectorLabels,
  vectorLabelStore,
} from '../../src/commands/vector-labels.js';
import type { DatabaseDestination } from '../../src/runtime/destinations/database.js';
import { createLogger } from '../../src/runtime/logger.js';
import {
  VectorLabelConflictError,
  VectorLabelStore,
} from '../../src/runtime/vector-columns/labels.js';
import { BufferingWritable } from '../helpers/stream.js';

const env = process.env;
const prefix = `vlab_${randomBytes(3).toString('hex')}_`;

function postgresConfig(): DatabaseDestConfig | undefined {
  const raw = env['DOGSLED_LOADER_POSTGRES_URL'];
  if (!raw) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    // The message never repeats the value, which holds a password.
    throw new Error('The PostgreSQL URL for the live test is not a valid URL.');
  }
  return {
    dest: 'postgres',
    host: url.hostname,
    port: Number(url.port || 5432),
    database: url.pathname.slice(1),
    schema: `vlab_${randomBytes(3).toString('hex')}`,
    username: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    ssl: false,
    bufferSize: 1_000,
    logFormat: 'text',
    tablePrefix: prefix,
  } as DatabaseDestConfig;
}

function snowflakeConfig(): DatabaseDestConfig | undefined {
  const get = (name: string) => env[`DOGSLED_LOADER_SNOWFLAKE_${name}`];
  if (!get('ACCOUNT')) return undefined;
  return {
    dest: 'snowflake',
    account: get('ACCOUNT'),
    username: get('USER'),
    privateKeyPath: get('PRIVATE_KEY_PATH'),
    authenticator: 'SNOWFLAKE_JWT',
    warehouse: get('WAREHOUSE'),
    database: get('DATABASE'),
    targetSchema: get('SCHEMA'),
    role: get('ROLE'),
    bufferSize: 1_000,
    logFormat: 'text',
    tablePrefix: prefix,
  } as unknown as DatabaseDestConfig;
}

function bigqueryConfig(): DatabaseDestConfig | undefined {
  const get = (name: string) => env[`DOGSLED_LOADER_BIGQUERY_${name}`];
  if (!get('PROJECT')) return undefined;
  return {
    dest: 'bigquery',
    projectId: get('PROJECT'),
    datasetId: get('DATASET'),
    location: get('LOCATION'),
    bufferSize: 1_000,
    targetFileSizeMb: 256,
    logFormat: 'text',
    tablePrefix: prefix,
  } as unknown as DatabaseDestConfig;
}

const configs = [postgresConfig(), snowflakeConfig(), bigqueryConfig()].filter(
  (config): config is DatabaseDestConfig => config !== undefined
);

const at = '2026-12-01T00:00:00.000Z';
const line = (message: Record<string, unknown>) => `${JSON.stringify({ _v: 1, ...message })}\n`;

interface Batch {
  strategy?: 'append' | 'full_refresh';
  /** Adds a column, so the table's shape changes. */
  extraColumn?: boolean;
  /** The vector length in the SCHEMA; rows then carry null vectors. */
  dimension?: number;
  schemaBehavior?: 'evolve' | 'strict';
}

function lines(stream: string, model: string | undefined, batch: Batch = {}): string[] {
  return [
    line({
      type: 'SCHEMA',
      stream,
      schema: {
        columns: [
          { name: 'id', type: 'integer' },
          { name: 'body', type: 'string' },
          {
            name: 'body_embedding',
            type: 'vector',
            dimension: batch.dimension ?? 3,
            ...(model ? { embedded_from: { column: 'body', provider: 'acme', model } } : {}),
          },
          ...(batch.extraColumn ? [{ name: 'title', type: 'string' }] : []),
        ],
      },
      key_properties: [],
      load_strategy: batch.strategy ?? 'append',
    }),
    ...Array.from({ length: 2 }, (_, index) =>
      line({
        type: 'RECORD',
        stream,
        record: {
          id: index,
          body: `note ${index}`,
          body_embedding: batch.dimension ? null : [0.1, 0.2, index],
        },
        time_extracted: at,
      })
    ),
  ];
}

const LABEL_1 = formatVectorColumnLabel({ model: 'acme/embed-1', dimensions: 3 });
const LABEL_2 = formatVectorColumnLabel({ model: 'acme/embed-2', dimensions: 3 });

describe.skipIf(configs.length === 0)('vector column labels on warehouses', () => {
  describe.each(configs)('$dest', (config) => {
    let destination: DatabaseDestination;
    let store: VectorLabelStore;
    const schema = databaseTargetSchema(config);
    const table = destinationTableNamer(config);
    const created = new Set<string>();
    const sql = (statement: string, params?: string[]) =>
      destination.vectorColumnSql!().query(statement, params);
    const quoteTable = (name: string) =>
      config.dest === 'bigquery'
        ? `\`${schema}\`.\`${name}\``
        : config.dest === 'snowflake'
          ? `"${schema.toUpperCase()}"."${name.toUpperCase()}"`
          : `"${schema}"."${name}"`;

    const plan = async (stream: string, instruction: Partial<VectorColumnInstruction> = {}) => {
      const request: VectorColumnRequest = {
        formatVersion: 1,
        columns: [{ stream, column: 'body_embedding', sourceColumn: 'body' }],
        instructions: [
          {
            table: table(stream),
            column: 'body_embedding',
            model: 'acme/embed-1',
            dimensions: 3,
            ...instruction,
          },
        ],
        requestedModel: null,
      };
      return runVectorLabels(config, request, {
        stdout: new BufferingWritable(),
        stderr: new BufferingWritable(),
      });
    };
    const load = async (
      stream: string,
      model: string | undefined,
      vectorPlan?: VectorColumnPlan,
      batch: Batch = {}
    ) => {
      created.add(table(stream));
      const loadConfig = batch.schemaBehavior
        ? ({ ...config, schemaBehavior: batch.schemaBehavior } as DatabaseDestConfig)
        : config;
      await runDatabaseLoader(loadConfig, {
        input: Readable.from(lines(stream, model, batch)),
        stdout: new BufferingWritable(),
        stderr: new BufferingWritable(),
        ...(vectorPlan ? { vectorPlan } : {}),
      });
    };
    const columnsOf = async (name: string) =>
      (await store.readColumns(schema, [name])).get(name) ?? new Map();
    const labelOf = async (name: string) =>
      (await columnsOf(name)).get('body_embedding')?.comment ?? null;
    const commentOn = async (name: string, text: string) => {
      const column =
        config.dest === 'bigquery'
          ? '`body_embedding`'
          : config.dest === 'snowflake'
            ? '"BODY_EMBEDDING"'
            : '"body_embedding"';
      await sql(
        config.dest === 'bigquery'
          ? `ALTER TABLE ${quoteTable(name)} ALTER COLUMN ${column} SET OPTIONS (description = "${text}")`
          : `COMMENT ON COLUMN ${quoteTable(name)}.${column} IS '${text}'`
      );
    };
    const rowCount = async (name: string) => {
      const rows = await sql(`SELECT COUNT(*) AS n FROM ${quoteTable(name)}`);
      return Number(Object.values(rows[0] ?? {})[0]);
    };
    /** Wait until `ready` holds; a query that fails, such as on a table not made yet, waits. */
    const waitUntil = async (ready: () => Promise<boolean>, what: string) => {
      for (let tries = 0; !(await ready().catch(() => false)); tries += 1) {
        if (tries > 120) throw new Error(`Gave up waiting: ${what}.`);
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    };

    beforeAll(async () => {
      const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'loader-vector-labels-'));
      destination = await createDefaultDatabaseDestination(config, {
        tempDir,
        logger: createLogger(new BufferingWritable(), 'text'),
      });
      await destination.initialize();
      store = vectorLabelStore(config, destination);
    }, 300_000);

    afterAll(async () => {
      if (!destination) return;
      for (const name of created) await sql(`DROP TABLE IF EXISTS ${quoteTable(name)}`);
      if (config.dest === 'postgres') await sql(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await destination.close();
    }, 300_000);

    it('plans a new column without writing anything', async () => {
      const result = await plan('notes');
      expect(result.columns).toEqual([
        {
          stream: 'notes',
          table: table('notes'),
          column: 'body_embedding',
          sourceColumn: 'body',
          model: 'acme/embed-1',
          dimensions: 3,
          label: 'written',
          foundLabel: null,
          requestedModel: null,
          foreignComment: false,
          columnDimensions: null,
        },
      ]);
      expect((await columnsOf(table('notes'))).size).toBe(0);
    }, 300_000);

    it('labels a new column on its first load, and matches it on the next', async () => {
      await load('notes', 'acme/embed-1', await plan('notes'));
      expect(await labelOf(table('notes'))).toBe(LABEL_1);
      const second = await plan('notes');
      expect(second.columns[0]).toMatchObject({ label: 'matched', foundLabel: null });
      await load('notes', 'acme/embed-1', second);
      expect(await labelOf(table('notes'))).toBe(LABEL_1);
      expect(await rowCount(table('notes'))).toBe(4);
    }, 300_000);

    it('keeps the label through a full refresh, and one that changes the table', async () => {
      await load('notes', 'acme/embed-1', await plan('notes'), { strategy: 'full_refresh' });
      expect(await labelOf(table('notes'))).toBe(LABEL_1);
      expect(await rowCount(table('notes'))).toBe(2);
      await load('notes', 'acme/embed-1', await plan('notes'), {
        strategy: 'full_refresh',
        extraColumn: true,
      });
      expect(await labelOf(table('notes'))).toBe(LABEL_1);
      expect(await rowCount(table('notes'))).toBe(2);
    }, 300_000);

    it('reports another model or length as a mismatch and leaves the label alone', async () => {
      const other = await plan('notes', { model: 'acme/embed-2' });
      expect(other.columns[0]).toMatchObject({
        label: 'mismatch',
        foundLabel: { model: 'acme/embed-1', dimensions: 3 },
      });
      expect((await plan('notes', { dimensions: 4 })).columns[0]!.label).toBe('mismatch');
      expect((await plan('notes', { model: 'acme/embed-2', adopt: true })).columns[0]!.label).toBe(
        'mismatch'
      );
      await load('notes', 'acme/embed-2', other);
      expect(await labelOf(table('notes'))).toBe(LABEL_1);
    }, 300_000);

    it('keeps the label of a mismatched column through full refreshes that change the table', async () => {
      await load('drift', 'acme/embed-1', await plan('drift'));
      const other = await plan('drift', { model: 'acme/embed-2' });
      expect(other.columns[0]).toMatchObject({ label: 'mismatch' });
      await load('drift', 'acme/embed-2', other, { strategy: 'full_refresh', extraColumn: true });
      expect(await labelOf(table('drift'))).toBe(LABEL_1);
      await load('drift', 'acme/embed-2', other, { strategy: 'full_refresh' });
      expect(await labelOf(table('drift'))).toBe(LABEL_1);
      expect(await rowCount(table('drift'))).toBe(2);
      expect((await plan('drift', { model: 'acme/embed-2' })).columns[0]).toMatchObject({
        label: 'mismatch',
        foundLabel: { model: 'acme/embed-1', dimensions: 3 },
      });
    }, 300_000);

    it('keeps the label when a full refresh replaces the table under a SCHEMA it already checked', async () => {
      await load('replaced', 'acme/embed-1', await plan('replaced'), { extraColumn: true });
      const replacing = await plan('replaced');
      created.add(table('replaced'));
      // The table has a column the SCHEMA doesn't. The same SCHEMA comes first for an append,
      // then for a full refresh, which can replace the table.
      await runDatabaseLoader(config, {
        input: Readable.from([
          lines('replaced', 'acme/embed-1')[0]!,
          ...lines('replaced', 'acme/embed-1', { strategy: 'full_refresh' }),
        ]),
        stdout: new BufferingWritable(),
        stderr: new BufferingWritable(),
        vectorPlan: replacing,
      });
      expect(await labelOf(table('replaced'))).toBe(LABEL_1);
      expect(await rowCount(table('replaced'))).toBe(2);
    }, 300_000);

    it('writes no label without a plan, reports it missing, and labels it when adopted', async () => {
      await load('legacy', 'acme/old');
      expect(await labelOf(table('legacy'))).toBeNull();
      const missing = await plan('legacy');
      expect(missing.columns[0]).toMatchObject({ label: 'missing', foundLabel: null });
      await load('legacy', 'acme/embed-1', missing);
      expect(await labelOf(table('legacy'))).toBeNull();
      const adopted = await plan('legacy', { adopt: true });
      expect(adopted.columns[0]!.label).toBe('adopted');
      await load('legacy', 'acme/embed-1', adopted);
      expect(await labelOf(table('legacy'))).toBe(LABEL_1);
      expect((await plan('legacy')).columns[0]!.label).toBe('matched');
    }, 300_000);

    it('keeps the type of a column that takes no vectors, and loads its text', async () => {
      const other = await plan('notes', { dimensions: 4 });
      expect(other.columns[0]).toMatchObject({ label: 'mismatch', columnDimensions: 3 });
      const before = await rowCount(table('notes'));
      await load('notes', 'acme/embed-1', other, { dimension: 4 });
      expect(await labelOf(table('notes'))).toBe(LABEL_1);
      expect(await rowCount(table('notes'))).toBe(before + 2);

      await load('legacy_long', 'acme/old');
      const missing = await plan('legacy_long', { dimensions: 4 });
      expect(missing.columns[0]).toMatchObject({
        label: 'missing',
        columnDimensions: config.dest === 'bigquery' ? null : 3,
      });
      await load('legacy_long', 'acme/embed-1', missing, { dimension: 4 });
      expect(await labelOf(table('legacy_long'))).toBeNull();
      expect(await rowCount(table('legacy_long'))).toBe(4);
    }, 300_000);

    it.each(['evolve', 'strict'] as const)(
      'keeps a labelled column of length 3 as it is for another length or model under %s',
      async (schemaBehavior) => {
        const stream = `long_${schemaBehavior}`;
        await load(stream, 'acme/embed-1', await plan(stream));
        for (const instruction of [{ dimensions: 4 }, { model: 'acme/embed-2', dimensions: 4 }]) {
          const planned = await plan(stream, instruction);
          expect(planned.columns[0]).toMatchObject({ label: 'mismatch', columnDimensions: 3 });
          const before = await rowCount(table(stream));
          await load(stream, instruction.model ?? 'acme/embed-1', planned, {
            dimension: 4,
            schemaBehavior,
          });
          expect(await labelOf(table(stream))).toBe(LABEL_1);
          expect(await rowCount(table(stream))).toBe(before + 2);
          if (config.dest === 'postgres') {
            expect((await columnsOf(table(stream))).get('body_embedding')?.dimensions).toBe(3);
          }
          if (config.dest === 'snowflake') {
            const lengths = await store.readSnowflakeVectorLengths(
              schema,
              table(stream).toUpperCase()
            );
            expect(lengths.get('body_embedding')).toBe(3);
          }
        }
      },
      300_000
    );

    it('stops before a table change when another run labelled the column with another model', async () => {
      const planned = await plan('swapped');
      await load('swapped', 'acme/embed-2', await plan('swapped', { model: 'acme/embed-2' }));
      await expect(
        load('swapped', 'acme/embed-1', planned, { strategy: 'full_refresh', extraColumn: true })
      ).rejects.toThrow(/another run changed it/);
      expect(await labelOf(table('swapped'))).toBe(LABEL_2);
      expect(await rowCount(table('swapped'))).toBe(2);
    }, 300_000);

    it.skipIf(config.dest !== 'postgres')(
      'lets only one of two label writes with different models through on PostgreSQL',
      async () => {
        await load('pair', 'acme/old');
        const write = (model: string) =>
          store.writeLabel(schema, table('pair'), 'body_embedding', { model, dimensions: 3 });
        const results = await Promise.allSettled([write('acme/embed-1'), write('acme/embed-2')]);
        const won = results.findIndex((result) => result.status === 'fulfilled');
        expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
        expect(results[1 - won]).toMatchObject({ reason: expect.any(VectorLabelConflictError) });
        expect(await labelOf(table('pair'))).toBe(won === 0 ? LABEL_1 : LABEL_2);
        await write(won === 0 ? 'acme/embed-1' : 'acme/embed-2');
      },
      300_000
    );

    it.skipIf(config.dest !== 'postgres')(
      'writes PostgreSQL labels safely whatever the session settings',
      async () => {
        const { default: pg } = await import('pg');
        const connect = async (settings: string) => {
          const client = new pg.Client(env['DOGSLED_LOADER_POSTGRES_URL']);
          await client.connect();
          await client.query(settings);
          return client;
        };
        // Backslashes are escapes in plain literals, and each statement of a transaction
        // reads one snapshot taken before it waited for the lock.
        const session = await connect(
          "SET standard_conforming_strings = off; SET default_transaction_isolation = 'repeatable read'"
        );
        const holder = await connect('SELECT 1');
        try {
          const sessionStore = new VectorLabelStore({
            dialect: 'postgres',
            query: async (statement, params = []) => {
              const result = (await session.query(statement, [...params])) as unknown;
              const last = Array.isArray(result) ? result.at(-1) : result;
              return (last as { rows: Record<string, unknown>[] }).rows;
            },
          });
          const name = table('settings');
          created.add(name);
          const odd = "odd\\'name";
          await sql(
            `CREATE TABLE ${quoteTable(name)} ("body_embedding" vector(3), "${odd}" vector(3), "tabbed" vector(3))`
          );
          const commentsOf = async () => await columnsOf(name);
          // A name with a backslash and a quote stays inside its literal.
          await sessionStore.writeLabel(schema, name, odd, {
            model: 'acme/embed-1',
            dimensions: 3,
          });
          expect((await commentsOf()).get(odd)?.comment).toBe(LABEL_1);
          // A comment of blanks other than spaces is blank on both sides.
          await sql(`COMMENT ON COLUMN ${quoteTable(name)}."tabbed" IS E'\\t\\n'`);
          await sessionStore.writeLabel(schema, name, 'tabbed', {
            model: 'acme/embed-1',
            dimensions: 3,
          });
          expect((await commentsOf()).get('tabbed')?.comment).toBe(LABEL_1);
          // Another run holds the lock and labels the column while this write waits.
          await holder.query('BEGIN');
          await holder.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
            `dogsled-vector-label:${quoteTable(name)}`,
          ]);
          const waiting = sessionStore.writeLabel(schema, name, 'body_embedding', {
            model: 'acme/embed-1',
            dimensions: 3,
          });
          const outcome = waiting.then(
            () => 'written',
            (error: unknown) => error
          );
          await waitUntil(async () => {
            const [row] = (
              await holder.query(
                "SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted"
              )
            ).rows as { n: string }[];
            return Number(row?.n) > 0;
          }, 'the label write waiting for the lock');
          await holder.query(
            `COMMENT ON COLUMN ${quoteTable(name)}."body_embedding" IS '${LABEL_2}'`
          );
          await holder.query('COMMIT');
          expect(await outcome).toBeInstanceOf(VectorLabelConflictError);
          expect(await labelOf(name)).toBe(LABEL_2);
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined);
          await holder.end();
          await session.end();
        }
      },
      300_000
    );

    it.skipIf(config.dest === 'postgres')(
      'fails the run when another model labels a column after its rows load, at a STATE of another stream or at the end',
      async () => {
        for (const [stream, withState] of [
          ['late_state', true],
          ['late_end', false],
        ] as const) {
          const planned = await plan(stream);
          created.add(table(stream));
          // Rows load into this stream's table, but the STATE names the resource, as for the
          // chunks of a document resource; or there is no STATE at all.
          async function* input(): AsyncGenerator<string> {
            yield* lines(stream, 'acme/embed-1');
            // One row per batch: rows show only after the run wrote its label and read it back.
            await waitUntil(async () => (await rowCount(table(stream))) === 2, 'rows loaded');
            await commentOn(table(stream), LABEL_2);
            if (withState) {
              yield line({ type: 'STATE', stream: 'resource', value: { record_count: 2 } });
            }
          }
          const stdout = new BufferingWritable();
          await expect(
            runDatabaseLoader({ ...config, bufferSize: 1 } as DatabaseDestConfig, {
              input: Readable.from(input()),
              stdout,
              stderr: new BufferingWritable(),
              vectorPlan: planned,
            })
          ).rejects.toThrow(/acme\/embed-2.*saved no state/);
          expect(stdout.toString()).not.toContain('"STATE"');
          expect(await rowCount(table(stream))).toBe(2);
        }
      },
      300_000
    );

    it.skipIf(config.dest !== 'bigquery')(
      'stops before any row on BigQuery when another model labels the column after a state save read it',
      async () => {
        const stream = 'late_load';
        const side = 'late_side';
        const planned = await plan(stream);
        created.add(table(stream));
        created.add(table(side));
        async function* input(): AsyncGenerator<string> {
          const [schemaLine, ...records] = lines(stream, 'acme/embed-1');
          yield schemaLine!;
          // A STATE of another stream reads the label back while this table has no rows.
          yield line({
            type: 'SCHEMA',
            stream: side,
            schema: { columns: [{ name: 'note', type: 'string' }] },
            key_properties: [],
            load_strategy: 'append',
          });
          yield line({ type: 'RECORD', stream: side, record: { note: 'a' }, time_extracted: at });
          yield line({ type: 'STATE', stream: side, value: { record_count: 1 } });
          // The run forwards that STATE only after it read the labels.
          await waitUntil(async () => stdout.toString().includes('"STATE"'), 'the state saved');
          await commentOn(table(stream), LABEL_2);
          // BigQuery's column metadata can lag a moment behind the change.
          await waitUntil(async () => (await labelOf(table(stream))) === LABEL_2, 'label visible');
          yield* records;
        }
        const stdout = new BufferingWritable();
        await expect(
          runDatabaseLoader({ ...config, bufferSize: 1 } as DatabaseDestConfig, {
            input: Readable.from(input()),
            stdout,
            stderr: new BufferingWritable(),
            vectorPlan: planned,
          })
        ).rejects.toThrow(/acme\/embed-2.*Nothing was loaded/);
        expect(await rowCount(table(stream))).toBe(0);
      },
      300_000
    );

    it('never adopts a column whose comment it did not write, and loads its text', async () => {
      await load('commented', 'acme/old');
      await commentOn(table('commented'), 'Vectors from the old search index');
      const planned = await plan('commented', { adopt: true });
      expect(planned.columns[0]).toMatchObject({ label: 'missing', foreignComment: true });
      await load('commented', 'acme/embed-1', planned);
      expect(await labelOf(table('commented'))).toBe('Vectors from the old search index');
      expect(await rowCount(table('commented'))).toBe(4);
    }, 300_000);

    it('refuses a SCHEMA whose model differs from the plan, before the table changes', async () => {
      const planned = await plan('other_model');
      await expect(load('other_model', 'acme/embed-2', planned)).rejects.toThrow(
        /carries model "acme\/embed-2" with 3 dimensions, but its instruction names "acme\/embed-1"/
      );
      expect((await columnsOf(table('other_model'))).size).toBe(0);
    }, 300_000);

    it('stops before any row when another run labelled the column with another model first', async () => {
      const planned = await plan('raced');
      await load('raced', 'acme/embed-2', await plan('raced', { model: 'acme/embed-2' }));
      expect(await labelOf(table('raced'))).toBe(LABEL_2);
      await expect(load('raced', 'acme/embed-1', planned)).rejects.toThrow(
        /another run changed it/
      );
      expect(await labelOf(table('raced'))).toBe(LABEL_2);
      expect(await rowCount(table('raced'))).toBe(2);
    }, 300_000);
  });
});
