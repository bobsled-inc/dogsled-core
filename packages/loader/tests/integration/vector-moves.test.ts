/**
 * Moving a vector column to another model, against real warehouses: the load stage's changes
 * to a moving column's table and its working column's label. Each warehouse runs only when its
 * variables are set (vector-warehouses.ts); without them the suite skips. Tables carry a random
 * prefix and are dropped afterwards. Rows are tiny and their vectors made up.
 */

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  formatNextColumnLabel,
  formatVectorColumnLabel,
  type VectorColumnInstruction,
  type VectorColumnPlan,
} from '@bobsled-inc/protocol';

import { runDatabaseLoader } from '../../src/commands/run.js';
import { createDefaultDatabaseDestination } from '../../src/commands/run-database-destination.js';
import {
  databaseTargetSchema,
  destinationTableNamer,
  runVectorLabels,
  vectorLabelStore,
} from '../../src/commands/vector-labels.js';
import type { DatabaseDestination } from '../../src/runtime/destinations/database.js';
import { createLogger } from '../../src/runtime/logger.js';
import {
  VectorMoveConflictError,
  type VectorLabelStore,
} from '../../src/runtime/vector-columns/labels.js';
import { BufferingWritable } from '../helpers/stream.js';
import { liveVectorConfigs } from './vector-warehouses.js';

const prefix = `vmov_${randomBytes(3).toString('hex')}_`;
const configs = liveVectorConfigs(prefix);

const A = { model: 'acme/embed-1', dimensions: 3 };
const B = { model: 'acme/embed-2', dimensions: 4 };
const C = { model: 'acme/embed-9', dimensions: 3 };
const label = formatVectorColumnLabel;
const at = '2026-12-01T00:00:00.000Z';
const line = (message: Record<string, unknown>) => `${JSON.stringify({ _v: 1, ...message })}\n`;

interface Batch {
  /** The models of the SCHEMA's vector columns, by name; null rows for `null`. */
  vectors: Record<string, { model: string; dimensions: number }>;
  /** Vector columns that get a vector in each row; the others get null. */
  filled?: string[];
  keyless?: boolean;
  strategy?: 'append' | 'full_refresh';
  ids?: number[];
}

let lastId = 100;

function lines(stream: string, batch: Batch): string[] {
  // Rows keep distinct ids across loads, so a keyed table never meets one twice.
  const ids = batch.ids ?? [(lastId += 1), (lastId += 1)];
  return [
    line({
      type: 'SCHEMA',
      stream,
      schema: {
        columns: [
          { name: 'id', type: 'integer' },
          { name: 'body', type: 'string' },
          ...Object.entries(batch.vectors).map(([name, model]) => ({
            name,
            type: 'vector',
            dimension: model.dimensions,
            embedded_from: { column: 'body', provider: 'acme', model: model.model },
          })),
        ],
      },
      key_properties: batch.keyless ? [] : ['id'],
      load_strategy: batch.strategy ?? 'append',
    }),
    ...ids.map((id) =>
      line({
        type: 'RECORD',
        stream,
        record: {
          id,
          body: `note ${id}`,
          ...Object.fromEntries(
            Object.entries(batch.vectors).map(([name, model]) => [
              name,
              batch.filled?.includes(name)
                ? Array.from({ length: model.dimensions }, (_, index) => index / 10 + id)
                : null,
            ])
          ),
        },
        time_extracted: at,
      })
    ),
  ];
}

const COL = 'body_embedding';
const NEXT = 'body_embedding__next';

describe.skipIf(configs.length === 0)('vector column moves on warehouses', () => {
  describe.each(configs)('$dest', (config) => {
    let destination: DatabaseDestination;
    let store: VectorLabelStore;
    const schema = databaseTargetSchema(config);
    const table = destinationTableNamer(config);
    const created = new Set<string>();
    const sql = (statement: string) => destination.vectorColumnSql!().query(statement);
    const ticks = config.dest === 'bigquery' || config.dest === 'clickhouse';
    const quoteTable = (name: string) =>
      ticks
        ? `\`${schema}\`.\`${name}\``
        : config.dest === 'snowflake'
          ? `"${schema.toUpperCase()}"."${name.toUpperCase()}"`
          : `"${schema}"."${name}"`;
    const quoteColumn = (name: string) =>
      ticks ? `\`${name}\`` : config.dest === 'snowflake' ? `"${name.toUpperCase()}"` : `"${name}"`;

    /** The run's options; `loadStrategy` is the destination side of the load strategy. */
    const options = (loadStrategy?: 'full_refresh') =>
      loadStrategy ? { ...config, loadStrategy } : config;
    const plan = async (
      stream: string,
      instruction: Partial<VectorColumnInstruction> = { move: { ...B, path: 'fill' } },
      loadStrategy?: 'full_refresh'
    ) =>
      runVectorLabels(
        options(loadStrategy),
        {
          formatVersion: 1,
          columns: [{ stream, column: COL, sourceColumn: 'body' }],
          instructions: [{ table: table(stream), column: COL, ...A, ...instruction }],
          requestedModel: null,
        },
        { stdout: new BufferingWritable(), stderr: new BufferingWritable() }
      );
    /** Load a batch; returns the load's confirmations of the planned columns. */
    const load = async (
      stream: string,
      batch: Batch,
      vectorPlan?: VectorColumnPlan,
      loadStrategy?: 'full_refresh',
      schemaBehavior?: 'strict' | 'freeze'
    ) => {
      created.add(table(stream));
      const stderr = new BufferingWritable();
      await runDatabaseLoader(
        {
          ...options(loadStrategy),
          ...(schemaBehavior ? { schemaBehavior } : {}),
        } as typeof config,
        {
          input: Readable.from(lines(stream, batch)),
          stdout: new BufferingWritable(),
          stderr,
          ...(vectorPlan ? { vectorPlan } : {}),
        }
      );
      return stderr
        .toString()
        .split('\n')
        .filter((entry) => entry.includes('embedding.vector_column_prepared'))
        .map((entry) => (JSON.parse(entry) as { attributes: Record<string, unknown> }).attributes);
    };
    const commentsOf = async (name: string) => {
      const columns = (await store.readTable(schema, name)) ?? new Map();
      const of = (column: string) =>
        columns.get(
          config.dest === 'postgres' || config.dest === 'clickhouse' ? column : column.toLowerCase()
        );
      return {
        col: of(COL) ? (of(COL)!.comment ?? null) : 'absent',
        next: of(NEXT) ? (of(NEXT)!.comment ?? null) : 'absent',
      };
    };
    const setComment = async (name: string, column: string, text: string) => {
      const literal =
        config.dest === 'bigquery'
          ? `"${text.replace(/[\\"]/g, '\\$&').replace(/\n/g, '\\n')}"`
          : `'${text.replace(/'/g, "''")}'`;
      await sql(
        config.dest === 'bigquery'
          ? `ALTER TABLE ${quoteTable(name)} ALTER COLUMN ${quoteColumn(column)} SET OPTIONS (description = ${literal})`
          : config.dest === 'clickhouse'
            ? `ALTER TABLE ${quoteTable(name)} COMMENT COLUMN ${quoteColumn(column)} ${literal}`
            : `COMMENT ON COLUMN ${quoteTable(name)}.${quoteColumn(column)} IS ${literal}`
      );
    };
    const vectorRows = async (name: string, column: string) => {
      const holds =
        config.dest === 'bigquery'
          ? `ARRAY_LENGTH(${quoteColumn(column)}) > 0`
          : config.dest === 'clickhouse'
            ? `length(${quoteColumn(column)}) > 0`
            : `${quoteColumn(column)} IS NOT NULL`;
      const rows = await sql(`SELECT COUNT(*) AS n FROM ${quoteTable(name)} WHERE ${holds}`);
      return Number(Object.values(rows[0] ?? {})[0]);
    };
    /** A table whose column holds model A's vectors and is labelled A. */
    const startWithA = async (stream: string) => {
      await load(stream, { vectors: { [COL]: A }, filled: [COL] }, await plan(stream, {}));
      expect((await commentsOf(table(stream))).col).toBe(label(A));
    };

    beforeAll(async () => {
      const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'loader-vector-moves-'));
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

    it('starts a move, keeps filling, and restarts when the target changed', async () => {
      await startWithA('moving');
      const moving = { vectors: { [COL]: A, [NEXT]: B }, filled: [NEXT], ids: [2, 3] };

      const started = await plan('moving');
      expect(started.columns.map((entry) => [entry.column, entry.label])).toEqual([
        [COL, 'matched'],
        [NEXT, 'written'],
      ]);
      expect(await load('moving', moving, started)).toEqual([
        {
          table: table('moving'),
          column: COL,
          move: { kind: 'fill', phase: 'started', reason: null, needsFullRefresh: true },
        },
        { table: table('moving'), column: NEXT },
      ]);
      expect(await commentsOf(table('moving'))).toEqual({ col: label(A), next: label(B) });
      expect(await vectorRows(table('moving'), COL)).toBe(2);
      expect(await vectorRows(table('moving'), NEXT)).toBe(2);

      const filling = await plan('moving');
      expect(filling.columns[0]!.move).toMatchObject({ phase: 'filling', actions: [] });
      await load('moving', { ...moving, ids: [4] }, filling);
      expect(await vectorRows(table('moving'), NEXT)).toBe(3);

      await setComment(table('moving'), NEXT, label(C));
      const restarted = await plan('moving');
      expect(restarted.columns[0]!.move).toMatchObject({
        phase: 'restarted',
        actions: ['drop_next'],
      });
      await load('moving', { ...moving, ids: [5] }, restarted);
      // The working column was dropped and added again, so only this load's row holds B.
      expect(await commentsOf(table('moving'))).toEqual({ col: label(A), next: label(B) });
      expect(await vectorRows(table('moving'), NEXT)).toBe(1);
    }, 600_000);

    it('keeps a watermark on the working column through loads', async () => {
      await startWithA('marked');
      await load(
        'marked',
        { vectors: { [COL]: A, [NEXT]: B }, filled: [NEXT] },
        await plan('marked')
      );
      const marked = formatNextColumnLabel(label(B), { order: at, key: [1] }).text;
      await setComment(table('marked'), NEXT, marked);
      const filling = await plan('marked');
      expect(filling.columns[1]).toMatchObject({ label: 'matched', nextLabel: marked });
      await load('marked', { vectors: { [COL]: A, [NEXT]: B }, filled: [NEXT], ids: [7] }, filling);
      expect(await commentsOf(table('marked'))).toEqual({ col: label(A), next: marked });
    }, 600_000);

    it('renames the working column when a swap stopped after its drop', async () => {
      await startWithA('swap');
      await load('swap', { vectors: { [COL]: A, [NEXT]: B }, filled: [NEXT] }, await plan('swap'));
      await sql(`ALTER TABLE ${quoteTable(table('swap'))} DROP COLUMN ${quoteColumn(COL)}`);
      const swapped = await plan('swap');
      expect(swapped.columns).toEqual([
        expect.objectContaining({
          ...B,
          label: 'matched',
          move: expect.objectContaining({ phase: 'swapped', actions: ['rename_next'] }),
        }),
      ]);
      expect(
        await load('swap', { vectors: { [COL]: B }, filled: [COL], ids: [8] }, swapped)
      ).toEqual([
        {
          table: table('swap'),
          column: COL,
          move: { kind: 'fill', phase: 'swapped', reason: null, needsFullRefresh: true },
        },
      ]);
      expect(await commentsOf(table('swap'))).toEqual({ col: label(B), next: 'absent' });
      if (config.dest === 'snowflake') {
        // The rename gives the upper-case name the loader uses, so no case-only twin is left.
        const names = await sql(
          `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = '${schema.toUpperCase()}' ` +
            `AND TABLE_NAME = '${table('swap').toUpperCase()}' AND UPPER(COLUMN_NAME) LIKE 'BODY\\_EMBEDDING%'`
        );
        expect(names.map((row) => row['COLUMN_NAME'])).toEqual(['BODY_EMBEDDING']);
      }
      // The working column's two rows and this load's row.
      expect(await vectorRows(table('swap'), COL)).toBe(3);
    }, 600_000);

    it('drops the working column when the host cancels the move', async () => {
      await startWithA('cancel');
      await load(
        'cancel',
        { vectors: { [COL]: A, [NEXT]: B }, filled: [NEXT] },
        await plan('cancel')
      );
      const cancelled = await plan('cancel', {});
      expect(cancelled.columns).toEqual([expect.objectContaining({ cleanup: 'drop_next' })]);
      await load('cancel', { vectors: { [COL]: A }, filled: [COL], ids: [9] }, cancelled);
      expect(await commentsOf(table('cancel'))).toEqual({ col: label(A), next: 'absent' });
    }, 600_000);

    it('finishes a move in a load that the SCHEMA makes a full refresh', async () => {
      await startWithA('refresh');
      await load(
        'refresh',
        { vectors: { [COL]: A, [NEXT]: B }, filled: [NEXT] },
        await plan('refresh')
      );
      const refresh = await plan('refresh');
      // The plan holds both decisions; the load's SCHEMA picks one.
      expect(refresh.columns[0]).toMatchObject({
        ...A,
        move: { kind: 'fill', phase: 'filling', needsFullRefresh: true },
        fullRefresh: {
          ...B,
          label: 'written',
          move: { kind: 'full_refresh', phase: 'ready', actions: ['drop_next', 'drop_column'] },
        },
      });
      expect(
        await load(
          'refresh',
          { vectors: { [COL]: B }, filled: [COL], strategy: 'full_refresh', ids: [10] },
          refresh
        )
      ).toEqual([
        {
          table: table('refresh'),
          column: COL,
          move: { kind: 'full_refresh', phase: 'ready', reason: null, needsFullRefresh: false },
        },
      ]);
      expect(await commentsOf(table('refresh'))).toEqual({ col: label(B), next: 'absent' });
      expect(await vectorRows(table('refresh'), COL)).toBe(1);
    }, 600_000);

    it.each(['strict', 'freeze'] as const)(
      'finishes a move to another length in a full refresh under schema behavior %s',
      async (behavior) => {
        const stream = `behave_${behavior}`;
        await startWithA(stream);
        const refresh = await plan(stream);
        await load(
          stream,
          { vectors: { [COL]: B }, filled: [COL], strategy: 'full_refresh', ids: [10] },
          refresh,
          undefined,
          behavior
        );
        expect(await commentsOf(table(stream))).toEqual({ col: label(B), next: 'absent' });
        expect(await vectorRows(table(stream), COL)).toBe(1);
      },
      600_000
    );

    it('keeps a column that has the target label when a full refresh runs again', async () => {
      await startWithA('again');
      const first = await plan('again');
      await load(
        'again',
        { vectors: { [COL]: B }, filled: [COL], strategy: 'full_refresh', ids: [10] },
        first
      );
      const second = await plan('again');
      expect(second.columns[0]).toMatchObject({
        ...B,
        fullRefresh: { move: { actions: [] } },
      });
      await load(
        'again',
        { vectors: { [COL]: B }, filled: [COL], strategy: 'full_refresh', ids: [11] },
        second
      );
      expect(await commentsOf(table('again'))).toEqual({ col: label(B), next: 'absent' });
      expect(await vectorRows(table('again'), COL)).toBe(1);
    }, 600_000);

    it('finishes a move of a column that has no label in a full refresh, and reports a rebuild', async () => {
      await startWithA('unlabelled');
      await setComment(table('unlabelled'), COL, '');
      const refresh = await plan('unlabelled');
      // Without a full refresh the move stays in conflict, as before.
      expect(refresh.columns[0]).toMatchObject({
        move: { kind: 'fill', phase: 'conflict', reason: 'label_missing' },
        fullRefresh: { ...B, label: 'written', rebuilt: 'label_missing' },
      });
      expect(
        await load(
          'unlabelled',
          { vectors: { [COL]: B }, filled: [COL], strategy: 'full_refresh', ids: [10] },
          refresh
        )
      ).toEqual([
        {
          table: table('unlabelled'),
          column: COL,
          move: { kind: 'full_refresh', phase: 'ready', reason: null, needsFullRefresh: false },
        },
      ]);
      expect(await commentsOf(table('unlabelled'))).toEqual({ col: label(B), next: 'absent' });
      expect(await vectorRows(table('unlabelled'), COL)).toBe(1);
    }, 600_000);

    it("finishes a move in a load that the run's load strategy makes a full refresh", async () => {
      await startWithA('runrefresh');
      const refresh = await plan('runrefresh', undefined, 'full_refresh');
      expect(refresh.columns[0]!.move).toMatchObject({ destinationStrategy: 'full_refresh' });
      expect(
        await load(
          'runrefresh',
          { vectors: { [COL]: B }, filled: [COL], ids: [12] },
          refresh,
          'full_refresh'
        )
      ).toEqual([
        {
          table: table('runrefresh'),
          column: COL,
          move: { kind: 'full_refresh', phase: 'ready', reason: null, needsFullRefresh: false },
        },
      ]);
      expect(await commentsOf(table('runrefresh'))).toEqual({ col: label(B), next: 'absent' });
    }, 600_000);

    it('finishes a move in a full refresh of a keyless table', async () => {
      await load(
        'keylessrefresh',
        { vectors: { [COL]: A }, filled: [COL], keyless: true },
        await plan('keylessrefresh', {})
      );
      const refresh = await plan('keylessrefresh');
      await load(
        'keylessrefresh',
        {
          vectors: { [COL]: B },
          filled: [COL],
          keyless: true,
          strategy: 'full_refresh',
          ids: [13],
        },
        refresh
      );
      expect(await commentsOf(table('keylessrefresh'))).toEqual({ col: label(B), next: 'absent' });
    }, 600_000);

    if (config.dest === 'postgres') {
      it('refuses a change when a comment changed since the run read it', async () => {
        await startWithA('raced');
        await load(
          'raced',
          { vectors: { [COL]: A, [NEXT]: B }, filled: [NEXT] },
          await plan('raced')
        );
        // The run read the working column labelled B; then someone relabels it.
        const expectation = {
          columns: [
            { name: COL, comment: label(A) },
            { name: NEXT, comment: label(B) },
          ],
        };
        await setComment(table('raced'), NEXT, label(C));
        await expect(store.dropColumn(schema, table('raced'), NEXT, expectation)).rejects.toThrow(
          VectorMoveConflictError
        );
        expect(await commentsOf(table('raced'))).toEqual({ col: label(A), next: label(C) });
        expect(await vectorRows(table('raced'), NEXT)).toBe(2);
        // A column that took a vector after the probe is never dropped as empty.
        await setComment(table('raced'), COL, '');
        await expect(
          store.dropColumn(schema, table('raced'), COL, {
            columns: [{ name: COL, comment: null }],
            emptyColumn: COL,
          })
        ).rejects.toThrow(VectorMoveConflictError);
        expect(await vectorRows(table('raced'), COL)).toBe(2);
      }, 600_000);
    }

    it('makes no change to a keyless table and reports that it needs a full refresh', async () => {
      await load(
        'keyless',
        { vectors: { [COL]: A }, filled: [COL], keyless: true },
        await plan('keyless', {})
      );
      const blocked = await plan('keyless');
      expect(
        await load(
          'keyless',
          { vectors: { [COL]: A }, filled: [COL], keyless: true, ids: [11] },
          blocked
        )
      ).toEqual([
        {
          table: table('keyless'),
          column: COL,
          move: { kind: 'fill', phase: 'blocked', reason: null, needsFullRefresh: true },
        },
      ]);
      expect(await commentsOf(table('keyless'))).toEqual({ col: label(A), next: 'absent' });
    }, 600_000);
  });
});
