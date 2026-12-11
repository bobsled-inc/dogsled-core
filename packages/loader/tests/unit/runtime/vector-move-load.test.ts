import { describe, expect, it, vi } from 'vitest';

import {
  formatNextColumnLabel,
  formatVectorColumnLabel,
  type SchemaColumn,
  type VectorColumnInstruction,
  type VectorColumnLabel,
  type VectorColumnPlan,
  type LoadStrategy,
  type VectorColumnPrepared,
} from '@bobsled-inc/protocol';

import {
  VectorColumnGuard,
  guardFailure,
  type VectorStreamShape,
} from '../../../src/runtime/vector-columns/guard.js';
import {
  columnKey,
  loadDescriptionOf,
  type ExistingColumn,
  type MoveExpectation,
  type VectorColumnDialect,
  type VectorColumnSql,
  VectorLabelStore,
  VectorColumnReAddError,
  VectorMoveConflictError,
} from '../../../src/runtime/vector-columns/labels.js';
import { destinationStrategies } from '../../../src/commands/vector-labels.js';
import { decideVectorColumns } from '../../../src/runtime/vector-columns/plan.js';

const A = { model: 'acme/embed-1', dimensions: 3 };
const B = { model: 'acme/embed-2', dimensions: 4 };
const C = { model: 'acme/embed-9', dimensions: 3 };
const label = (value: VectorColumnLabel) => formatVectorColumnLabel(value);
const withWatermark = (value: VectorColumnLabel) =>
  formatNextColumnLabel(label(value), { order: '2026-12-01', key: [7] }).text;

const COL = 'body_embedding';
const NEXT = 'body_embedding__next';

/** A column in the fake warehouse: its comment, and whether it holds a vector. */
interface FakeColumn {
  comment: string | null;
  vectors?: number;
}

/** One table in a warehouse that the store reads and changes, with every statement recorded. */
function warehouse(columns: Record<string, FakeColumn>, dialect: VectorColumnDialect = 'postgres') {
  const state = new Map(Object.entries(columns));
  const ddl: string[] = [];
  const snapshot = () =>
    new Map(
      [...state].map(([name, column]): [string, ExistingColumn] => [
        columnKey(dialect, name),
        { table: 'docs', name, comment: column.comment },
      ])
    );
  /** Runs after each change, so a test can change the table between two of them. */
  const afterChange: Array<() => void> = [];
  const changed = () => afterChange.shift()?.();
  const store = {
    dialect,
    readColumns: vi.fn(async () => new Map([['docs', snapshot()]])),
    readTable: vi.fn(async () => snapshot()),
    vectorExtensionSchema: vi.fn(async () => undefined),
    holdsVector: vi.fn(async (_schema: string, _table: string, column: string) => {
      return (state.get(column)?.vectors ?? 0) > 0;
    }),
    dropColumn: vi.fn(
      async (_schema: string, _table: string, column: string, _expect: MoveExpectation) => {
        ddl.push(`drop ${column}`);
        state.delete(column);
        changed();
      }
    ),
    replaceColumn: vi.fn(
      async (
        _schema: string,
        _table: string,
        column: string,
        _sqlType: string,
        _expect: MoveExpectation
      ) => {
        ddl.push(`replace ${column}`);
        state.set(column, { comment: null });
        changed();
      }
    ),
    renameColumn: vi.fn(
      async (
        _schema: string,
        _table: string,
        from: string,
        to: string,
        _expect: MoveExpectation
      ) => {
        ddl.push(`rename ${from} ${to}`);
        state.set(to, state.get(from)!);
        state.delete(from);
        changed();
      }
    ),
    writeLabel: vi.fn(
      async (_schema: string, _table: string, column: string, value: VectorColumnLabel) => {
        state.set(column, { ...state.get(column), comment: label(value) });
      }
    ),
  };
  /** The load adds the SCHEMA's columns that the table lacks, without a comment. */
  const ensureTable = (names: string[]) => {
    for (const name of names) if (!state.has(name)) state.set(name, { comment: null });
  };
  return {
    store: store as unknown as VectorLabelStore,
    raw: store,
    state,
    ddl,
    ensureTable,
    afterChange,
  };
}

const instruction = (
  overrides: Partial<VectorColumnInstruction> = {}
): VectorColumnInstruction => ({
  table: 'docs',
  column: COL,
  ...A,
  move: { ...B, path: 'fill' },
  ...overrides,
});

function planFor(
  w: ReturnType<typeof warehouse>,
  overrides: Partial<VectorColumnInstruction> = {},
  options: { empty?: boolean; destinationStrategy?: LoadStrategy | null } = {}
): VectorColumnPlan {
  const dialect = w.store.dialect;
  const columns = new Map(
    [...w.state].map(([name, column]): [string, ExistingColumn] => [
      columnKey(dialect, name),
      { table: 'docs', name, comment: column.comment },
    ])
  );
  return decideVectorColumns(
    {
      formatVersion: 1,
      columns: [{ stream: 'docs', column: COL, sourceColumn: 'body' }],
      instructions: [instruction(overrides)],
      requestedModel: null,
    },
    (stream) => stream,
    new Map([['docs', columns]]),
    dialect,
    new Set(options.empty ? [`docs\u0000${COL}`] : []),
    () => options.destinationStrategy ?? null
  );
}

const vector = (name: string, model: VectorColumnLabel): SchemaColumn =>
  ({
    name,
    type: 'vector',
    dimension: model.dimensions,
    embedded_from: { column: 'body', provider: 'acme', model: model.model },
  }) as SchemaColumn;

const keyed: VectorStreamShape = {
  stream: 'docs',
  key_properties: ['id'],
  load_strategy: 'merge',
  destinationStrategy: null,
  fullRefresh: false,
};
/** A load that is a full refresh: the source sends no incremental cursor. */
const refreshed: VectorStreamShape = { ...keyed, load_strategy: 'full_refresh', fullRefresh: true };

/** The load stage's steps for one SCHEMA, as `load run` takes them. */
async function load(
  w: ReturnType<typeof warehouse>,
  plan: VectorColumnPlan,
  columns: SchemaColumn[],
  shape: VectorStreamShape = keyed
) {
  const prepared: Array<{ column: string; move?: VectorColumnPrepared['move'] }> = [];
  const guard = new VectorColumnGuard(plan, w.store, (entry, move) =>
    prepared.push({ column: entry.column, ...(move ? { move } : {}) })
  );
  guard.checkSchema('docs', columns, shape);
  await guard.applyMoves('analytics', 'docs');
  await guard.checkBeforeTableChange('analytics', 'docs');
  w.ensureTable(columns.map((column) => column.name));
  await guard.labelColumns('analytics', 'docs');
  return { guard, prepared };
}

describe('the load stage of a move', () => {
  it('adds and labels the working column when a move starts, and changes nothing else', async () => {
    const w = warehouse({ [COL]: { comment: label(A) } });
    const { prepared } = await load(w, planFor(w), [vector(COL, A), vector(NEXT, B)]);
    expect(w.ddl).toEqual([]);
    expect(w.state.get(COL)!.comment).toBe(label(A));
    expect(w.state.get(NEXT)!.comment).toBe(label(B));
    expect(prepared).toEqual([
      {
        column: COL,
        move: { kind: 'fill', phase: 'started', reason: null, needsFullRefresh: true },
      },
      { column: NEXT },
    ]);
  });

  it('drops a working column with another target before the table is prepared, then starts again', async () => {
    const w = warehouse({ [COL]: { comment: label(A) }, [NEXT]: { comment: label(C) } });
    const plan = planFor(w);
    const { prepared } = await load(w, plan, [vector(COL, A), vector(NEXT, B)]);
    expect(w.ddl).toEqual([`drop ${NEXT}`]);
    expect(w.state.get(NEXT)!.comment).toBe(label(B));
    expect(prepared[0]!.move!.phase).toBe('restarted');
  });

  it('makes the changes once per run', async () => {
    const w = warehouse({ [COL]: { comment: label(A) }, [NEXT]: { comment: label(C) } });
    const guard = new VectorColumnGuard(planFor(w), w.store);
    guard.checkSchema('docs', [vector(COL, A), vector(NEXT, B)], keyed);
    await guard.applyMoves('analytics', 'docs');
    await guard.applyMoves('analytics', 'docs');
    expect(w.ddl).toEqual([`drop ${NEXT}`]);
  });

  it('stops before any change when another run changed a label since the plan', async () => {
    const w = warehouse({ [COL]: { comment: label(A) }, [NEXT]: { comment: label(C) } });
    const plan = planFor(w);
    w.state.set(COL, { comment: label(C) });
    await expect(load(w, plan, [vector(COL, A), vector(NEXT, B)])).rejects.toThrow(
      /changed since the run read their labels: another run changed them\. Nothing from this SCHEMA on was loaded/
    );
    expect(w.ddl).toEqual([]);
  });

  it('renames a working column whose swap stopped after its drop', async () => {
    const w = warehouse({ [NEXT]: { comment: label(B) } });
    const { prepared } = await load(w, planFor(w), [vector(COL, B)]);
    expect(w.ddl).toEqual([`rename ${NEXT} ${COL}`]);
    expect(w.state.get(COL)!.comment).toBe(label(B));
    expect(w.raw.writeLabel).not.toHaveBeenCalled();
    expect(prepared).toEqual([
      {
        column: COL,
        move: { kind: 'fill', phase: 'swapped', reason: null, needsFullRefresh: true },
      },
    ]);
  });

  it('leaves the column only its label after renaming a working column whose label has a second line', async () => {
    const w = warehouse({ [NEXT]: { comment: withWatermark(B) } });
    await load(w, planFor(w), [vector(COL, B)]);
    expect(w.ddl).toEqual([`rename ${NEXT} ${COL}`]);
    expect(w.raw.writeLabel).toHaveBeenCalledWith('analytics', 'docs', COL, B, withWatermark(B));
    expect(w.state.get(COL)!.comment).toBe(label(B));
  });

  it('renames a Snowflake working column to the upper-case name the loader uses', async () => {
    const w = warehouse({ BODY_EMBEDDING__NEXT: { comment: label(B) } }, 'snowflake');
    await load(w, planFor(w), [vector(COL, B)]);
    expect(w.ddl).toEqual(['rename BODY_EMBEDDING__NEXT BODY_EMBEDDING']);
  });

  it('drops an empty column that a load re-added during a swap, probing again first', async () => {
    const w = warehouse({ [COL]: { comment: null }, [NEXT]: { comment: label(B) } });
    await load(w, planFor(w, {}, { empty: true }), [vector(COL, B)]);
    expect(w.ddl).toEqual([`drop ${COL}`, `rename ${NEXT} ${COL}`]);
    expect(w.raw.holdsVector).toHaveBeenCalledTimes(1);
    // Each change carries what the run read just before it, for PostgreSQL to check again.
    expect(w.raw.dropColumn.mock.calls[0]![3]).toEqual({
      columns: [
        { name: COL, comment: null },
        { name: NEXT, comment: label(B) },
      ],
      emptyColumn: COL,
    });
    expect(w.raw.renameColumn.mock.calls[0]![4]).toEqual({
      columns: [
        { name: COL, comment: undefined },
        { name: NEXT, comment: label(B) },
      ],
    });
  });

  it('stops between two changes when another run changed a label after the first', async () => {
    const w = warehouse({ [COL]: { comment: null }, [NEXT]: { comment: label(B) } });
    const plan = planFor(w, {}, { empty: true });
    w.afterChange.push(() => w.state.set(NEXT, { comment: label(C) }));
    await expect(load(w, plan, [vector(COL, B)])).rejects.toThrow(/changed since/);
    expect(w.ddl).toEqual([`drop ${COL}`]);
  });

  it('drops nothing when that column got vectors since the plan', async () => {
    const w = warehouse({ [COL]: { comment: null }, [NEXT]: { comment: label(B) } });
    const plan = planFor(w, {}, { empty: true });
    w.state.get(COL)!.vectors = 1;
    await expect(load(w, plan, [vector(COL, B)])).rejects.toThrow(/changed since/);
    expect(w.ddl).toEqual([]);
  });

  it('drops the working column of a cancelled move, and finishes a stopped rename', async () => {
    const cancelled = warehouse({ [COL]: { comment: label(A) }, [NEXT]: { comment: label(B) } });
    await load(cancelled, planFor(cancelled, { move: undefined }), [vector(COL, A)]);
    expect(cancelled.ddl).toEqual([`drop ${NEXT}`]);

    const stopped = warehouse({ [NEXT]: { comment: label(A) } });
    await load(stopped, planFor(stopped, { move: undefined }), [vector(COL, A)]);
    expect(stopped.ddl).toEqual([`rename ${NEXT} ${COL}`]);
  });

  it('finishes the move in a load that is a full refresh', async () => {
    const w = warehouse({ [COL]: { comment: label(A) }, [NEXT]: { comment: label(B) } });
    const { prepared } = await load(w, planFor(w), [vector(COL, B)], refreshed);
    expect(w.ddl).toEqual([`drop ${NEXT}`, `replace ${COL}`]);
    expect(w.state.get(COL)!.comment).toBe(label(B));
    expect(w.state.has(NEXT)).toBe(false);
    expect(prepared).toEqual([
      {
        column: COL,
        move: { kind: 'full_refresh', phase: 'ready', reason: null, needsFullRefresh: false },
      },
    ]);
  });

  it('keeps a column that already has the target label on a restart, and drops only the working column', async () => {
    const w = warehouse({ [COL]: { comment: label(B) }, [NEXT]: { comment: label(C) } });
    const { prepared } = await load(w, planFor(w), [vector(COL, B)], refreshed);
    expect(w.ddl).toEqual([`drop ${NEXT}`]);
    expect(w.state.get(COL)!.comment).toBe(label(B));
    expect(prepared[0]!.move).toMatchObject({ kind: 'full_refresh', phase: 'ready' });
  });

  it.each([
    [
      'the run sets it',
      { destinationStrategy: 'full_refresh' as const, load_strategy: 'merge' as const },
    ],
    ['the source sends no cursor', { load_strategy: 'full_refresh' as const }],
  ])('takes a load as a full refresh when %s', async (_case, shape) => {
    const w = warehouse({ [COL]: { comment: label(A) } });
    const plan = planFor(w, {}, { destinationStrategy: shape.destinationStrategy ?? null });
    const { prepared } = await load(w, plan, [vector(COL, B)], {
      ...keyed,
      ...shape,
      fullRefresh: true,
    });
    expect(prepared[0]!.move).toMatchObject({ kind: 'full_refresh', phase: 'ready' });
  });

  it('keeps the working column when a stream override makes the load no full refresh', async () => {
    // The run asks for a full refresh, but the stream's own strategy beats it.
    const w = warehouse({ [COL]: { comment: label(A) }, [NEXT]: { comment: label(B) } });
    const plan = planFor(w, {}, { destinationStrategy: 'merge' });
    const { prepared } = await load(w, plan, [vector(COL, A), vector(NEXT, B)], {
      ...keyed,
      destinationStrategy: 'merge',
    });
    expect(w.ddl).toEqual([]);
    expect(prepared[0]!.move).toEqual({
      kind: 'fill',
      phase: 'filling',
      reason: null,
      needsFullRefresh: true,
    });
  });

  it('refuses a SCHEMA that took the other choice, either way', async () => {
    const w = warehouse({ [COL]: { comment: label(A) }, [NEXT]: { comment: label(B) } });
    // The embed stage kept the working column, but the load is a full refresh.
    await expect(
      load(w, planFor(w), [vector(COL, A), vector(NEXT, B)], refreshed)
    ).rejects.toMatchObject({
      exitCode: 2,
    });
    // The embed stage finished the move, but the load is no full refresh.
    await expect(load(w, planFor(w), [vector(COL, B)], keyed)).rejects.toMatchObject({
      exitCode: 2,
    });
    expect(w.ddl).toEqual([]);
  });

  it('refuses a plan made with other load options than the load', async () => {
    const w = warehouse({ [COL]: { comment: label(A) } });
    const plan = planFor(w, {}, { destinationStrategy: 'full_refresh' });
    await expect(
      load(w, plan, [vector(COL, B)], { ...keyed, destinationStrategy: null, fullRefresh: false })
    ).rejects.toMatchObject({
      exitCode: 2,
      message: expect.stringContaining('was planned for load strategy "full_refresh"'),
    });
    expect(w.ddl).toEqual([]);
  });

  it('stops when the stream changes its load strategy between two SCHEMAs, and says that the rows sent before stay loaded', async () => {
    const w = warehouse({ [COL]: { comment: label(A) } });
    const guard = new VectorColumnGuard(planFor(w), w.store);
    guard.checkSchema('docs', [vector(COL, A), vector(NEXT, B)], keyed);
    expect(() => guard.checkSchema('docs', [vector(COL, B)], refreshed)).toThrow(
      expect.objectContaining({
        exitCode: 1,
        message: expect.stringMatching(
          /changed its load strategy or its key during the run.*Rows that it sent before this SCHEMA stay loaded/
        ),
      })
    );
    expect(() => guard.checkSchema('docs', [vector(COL, B)], refreshed)).toThrow(
      expect.objectContaining({
        message: expect.not.stringContaining('Nothing was loaded into this table'),
      })
    );
  });
});

describe("the SCHEMAs of a moving column's stream", () => {
  it.each([
    ['its key', { ...keyed, key_properties: ['title'] }],
    ['its load strategy', { ...keyed, load_strategy: 'append' as const }],
  ])('stops when the stream changes %s, whatever the mode', (_case, second) => {
    const w = warehouse({ [COL]: { comment: label(A) } });
    const guard = new VectorColumnGuard(planFor(w), w.store);
    guard.checkSchema('docs', [vector(COL, A), vector(NEXT, B)], keyed);
    expect(() => guard.checkSchema('docs', [vector(COL, A), vector(NEXT, B)], second)).toThrow(
      expect.objectContaining({ exitCode: 1 })
    );
  });

  it('takes the same SCHEMA again', () => {
    const w = warehouse({ [COL]: { comment: label(A) } });
    const guard = new VectorColumnGuard(planFor(w), w.store);
    guard.checkSchema('docs', [vector(COL, A), vector(NEXT, B)], keyed);
    expect(() => guard.checkSchema('docs', [vector(COL, A), vector(NEXT, B)], keyed)).not.toThrow();
  });

  it('refuses a SCHEMA without the moving column before any change', async () => {
    const w = warehouse({ [COL]: { comment: label(A) }, [NEXT]: { comment: label(B) } });
    const id = { name: 'id', type: 'integer' } as SchemaColumn;
    await expect(load(w, planFor(w), [id], refreshed)).rejects.toMatchObject({
      exitCode: 2,
      message: expect.stringContaining("the stream's SCHEMA doesn't carry it"),
    });
    // Without its working column, in a load that keeps one.
    await expect(load(w, planFor(w), [vector(COL, A)], keyed)).rejects.toMatchObject({
      exitCode: 2,
    });
    // Without a column whose working column a clean-up drops.
    await expect(load(w, planFor(w, { move: undefined }), [id], keyed)).rejects.toMatchObject({
      exitCode: 2,
      message: expect.stringContaining("the stream's SCHEMA doesn't carry it"),
    });
    expect(w.ddl).toEqual([]);
  });

  it('refuses a clean-up on a table with an ownership marker before any change', async () => {
    const owned: VectorStreamShape = { ...keyed, ownershipMarker: true };
    const w = warehouse({ [COL]: { comment: label(A) }, [NEXT]: { comment: label(B) } });
    await expect(
      load(w, planFor(w, { move: undefined }), [vector(COL, A)], owned)
    ).rejects.toMatchObject({
      exitCode: 2,
      message: expect.stringContaining(`working column "${NEXT}" left by an earlier move`),
    });
    expect(w.ddl).toEqual([]);
    // Without a planned change, the table loads as before.
    const plain = warehouse({ [COL]: { comment: label(A) } });
    await load(plain, planFor(plain, { move: undefined }), [vector(COL, A)], owned);
    expect(plain.ddl).toEqual([]);
  });
});

describe('a move of a keyless table', () => {
  const keyless: VectorStreamShape = {
    stream: 'docs',
    key_properties: [],
    load_strategy: 'append',
    destinationStrategy: null,
    fullRefresh: false,
  };

  it('makes no change, adds no working column, and reports that it needs a full refresh', async () => {
    const w = warehouse({ [COL]: { comment: label(A) }, [NEXT]: { comment: label(C) } });
    const { prepared } = await load(w, planFor(w), [vector(COL, A)], keyless);
    expect(w.ddl).toEqual([]);
    expect(prepared).toEqual([
      {
        column: COL,
        move: { kind: 'fill', phase: 'blocked', reason: null, needsFullRefresh: true },
      },
    ]);
  });

  it('finishes the move in a load that is a full refresh', async () => {
    const w = warehouse({ [COL]: { comment: label(A) }, [NEXT]: { comment: label(C) } });
    const { prepared } = await load(w, planFor(w), [vector(COL, B)], {
      ...keyless,
      load_strategy: 'full_refresh',
      fullRefresh: true,
    });
    expect(w.ddl).toEqual([`drop ${NEXT}`, `replace ${COL}`]);
    expect(prepared[0]!.move).toMatchObject({ kind: 'full_refresh', phase: 'ready' });
  });

  it('stops when the stream changes its key between two SCHEMAs', () => {
    const w = warehouse({ [COL]: { comment: label(A) } });
    const guard = new VectorColumnGuard(planFor(w), w.store);
    guard.checkSchema('docs', [vector(COL, A), vector(NEXT, B)], keyed);
    expect(() => guard.checkSchema('docs', [vector(COL, A)], keyless)).toThrow(
      expect.objectContaining({ exitCode: 1 })
    );
  });

  it('refuses a working column in the SCHEMA, which the embed stage would not have added', async () => {
    const w = warehouse({ [COL]: { comment: label(A) } });
    await expect(load(w, planFor(w), [vector(COL, A), vector(NEXT, B)], keyless)).rejects.toThrow(
      /has no host instruction/
    );
  });

  it("fills a document stream's chunks by their chunk_id", async () => {
    const w = warehouse({ [COL]: { comment: label(A) } });
    const columns = [{ name: 'chunk_id', type: 'string' } as SchemaColumn, vector(COL, A)];
    const plan = planFor(w);
    for (const entry of plan.columns) entry.stream = 'docs__chunks';
    const { prepared } = await load(w, plan, [...columns, vector(NEXT, B)], {
      stream: 'docs__chunks',
      key_properties: [],
      load_strategy: 'append',
      destinationStrategy: null,
      fullRefresh: false,
    });
    expect(prepared[0]!.move!.phase).toBe('started');
  });

  it("stops when a document stream's chunks get key_properties between two SCHEMAs", () => {
    const w = warehouse({ [COL]: { comment: label(A) } });
    const columns = [
      { name: 'chunk_id', type: 'string' } as SchemaColumn,
      vector(COL, A),
      vector(NEXT, B),
    ];
    const plan = planFor(w);
    for (const entry of plan.columns) entry.stream = 'docs__chunks';
    const chunks: VectorStreamShape = { ...keyless, stream: 'docs__chunks' };
    const guard = new VectorColumnGuard(plan, w.store);
    guard.checkSchema('docs', columns, chunks);
    expect(() =>
      guard.checkSchema('docs', columns, { ...chunks, key_properties: ['chunk_id'] })
    ).toThrow(
      expect.objectContaining({
        exitCode: 1,
        message: expect.stringContaining('changed its load strategy or its key during the run'),
      })
    );
  });
});

describe("a working column's label in the load", () => {
  it('reads only its first line, so a watermark is neither a conflict nor rewritten', async () => {
    const w = warehouse({ [COL]: { comment: label(A) }, [NEXT]: { comment: withWatermark(B) } });
    await load(w, planFor(w), [vector(COL, A), vector(NEXT, B)]);
    expect(w.raw.writeLabel).not.toHaveBeenCalled();
    expect(w.state.get(NEXT)!.comment).toBe(withWatermark(B));
  });

  it('stops when its first line names another model, watermark or not', async () => {
    const w = warehouse({ [COL]: { comment: label(A) }, [NEXT]: { comment: withWatermark(B) } });
    const plan = planFor(w);
    const guard = new VectorColumnGuard(plan, w.store);
    guard.checkSchema('docs', [vector(COL, A), vector(NEXT, B)], keyed);
    w.state.set(NEXT, { comment: withWatermark(C) });
    await expect(guard.labelColumns('analytics', 'docs')).rejects.toThrow(
      /"body_embedding__next" of table "docs" is now labelled with model "acme\/embed-9"/
    );
  });

  it('keeps its watermark in a BigQuery load, and the column keeps its plain label', () => {
    const w = warehouse(
      { [COL]: { comment: label(A) }, [NEXT]: { comment: withWatermark(B) } },
      'bigquery'
    );
    const columns = [vector(COL, A), vector(NEXT, B)];
    new VectorColumnGuard(planFor(w), w.store).checkSchema('docs', columns, keyed);
    expect(loadDescriptionOf(columns[0]!)).toBe(label(A));
    expect(loadDescriptionOf(columns[1]!)).toBe(withWatermark(B));
  });

  it('reads BigQuery labels from table metadata after it dropped or renamed a column', async () => {
    const w = warehouse({ [NEXT]: { comment: label(B) } }, 'bigquery');
    await load(w, planFor(w), [vector(COL, B)]);
    expect(w.raw.readColumns).not.toHaveBeenCalled();
    expect(w.raw.readTable).toHaveBeenCalled();
  });
});

describe('the statements of a move change', () => {
  function recorder(dialect: VectorColumnDialect, fail?: Error) {
    const calls: string[] = [];
    const sql: VectorColumnSql = {
      dialect,
      async query(statement) {
        calls.push(statement);
        if (fail) throw fail;
        return [];
      },
    };
    return { store: new VectorLabelStore(sql), calls };
  }
  const long = `${'x'.repeat(600)}`.slice(0, 513);

  it('checks the table again and changes it in one PostgreSQL transaction', async () => {
    const pg = recorder('postgres');
    await pg.store.dropColumn('analytics', 'docs', COL, {
      columns: [
        { name: COL, comment: null },
        { name: NEXT, comment: label(B) },
        { name: 'gone', comment: undefined },
        { name: 'notes', comment: long },
      ],
      emptyColumn: COL,
    });
    const read = (name: string) =>
      'present := false; existing := NULL; ' +
      'SELECT true, pg_catalog.col_description(a.attrelid, a.attnum) INTO present, existing ' +
      `FROM pg_catalog.pg_attribute a WHERE a.attrelid = E'"analytics"."docs"'::regclass ` +
      `AND a.attname = E'${name}' AND NOT a.attisdropped; `;
    const raise = "RAISE EXCEPTION 'dogsled vector column move conflict'; END IF; ";
    expect(pg.calls).toEqual([
      'SET TRANSACTION ISOLATION LEVEL READ COMMITTED; DO $dogsled_vector_label$ ' +
        'DECLARE present boolean; existing text; BEGIN ' +
        "PERFORM pg_catalog.set_config('lock_timeout', '5s', true); " +
        `PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(E'dogsled-vector-label:"analytics"."docs"')); ` +
        'LOCK TABLE "analytics"."docs" IN ACCESS EXCLUSIVE MODE; ' +
        read(COL) +
        `IF NOT coalesce(present, false) OR coalesce(existing, '') !~ E'^[ \\\\t\\\\n\\\\r\\\\f\\\\v]*$' THEN ${raise}` +
        read(NEXT) +
        `IF NOT coalesce(present, false) OR existing IS DISTINCT FROM E'${label(B)}' THEN ${raise}` +
        read('gone') +
        `IF coalesce(present, false) THEN ${raise}` +
        read('notes') +
        `IF NOT coalesce(present, false) OR coalesce(char_length(existing), 0) <= 512 THEN ${raise}` +
        `IF EXISTS (SELECT 1 FROM "analytics"."docs" WHERE "${COL}" IS NOT NULL) THEN ${raise}` +
        `ALTER TABLE "analytics"."docs" DROP COLUMN "${COL}"; END $dogsled_vector_label$`,
    ]);
  });

  it('checks a long comment that the read kept only part of by its length', async () => {
    // A comment of 600 blanks and a word, which the read keeps as one blank and the word.
    const notes = `${' '.repeat(600)}notes`;
    const calls: string[] = [];
    const sql: VectorColumnSql = {
      dialect: 'postgres',
      async query(statement) {
        calls.push(statement);
        return statement.startsWith('SELECT c.relname')
          ? [
              { table_name: 'docs', column_name: COL, comment: label(A), data_type: 'vector(3)' },
              { table_name: 'docs', column_name: NEXT, comment: notes, data_type: 'vector(4)' },
            ]
          : [];
      },
    };
    const store = new VectorLabelStore(sql);
    expect((await store.readTable('analytics', 'docs'))?.get(NEXT)).toMatchObject({
      comment: ' notes',
      commentCut: true,
    });
    const w = warehouse({ [COL]: { comment: label(A) }, [NEXT]: { comment: notes } });
    const guard = new VectorColumnGuard(planFor(w), store);
    guard.checkSchema('docs', [vector(COL, B)], refreshed);
    await guard.applyMoves('analytics', 'docs');
    const drop = calls.find((statement) => statement.includes('DROP COLUMN'))!;
    expect(drop).toContain(
      `AND a.attname = E'${NEXT}' AND NOT a.attisdropped; ` +
        'IF NOT coalesce(present, false) OR coalesce(char_length(existing), 0) <= 512 THEN'
    );
  });

  it('renames in the same kind of transaction', async () => {
    const pg = recorder('postgres');
    await pg.store.renameColumn('analytics', 'docs', NEXT, COL, {
      columns: [{ name: NEXT, comment: label(B) }],
    });
    expect(pg.calls[0]).toContain(
      `ALTER TABLE "analytics"."docs" RENAME COLUMN "${NEXT}" TO "${COL}"; END`
    );
  });

  it("reports PostgreSQL's refusal as a changed table", async () => {
    const pg = recorder('postgres', new Error('ERROR: dogsled vector column move conflict'));
    await expect(
      pg.store.dropColumn('analytics', 'docs', NEXT, {
        columns: [{ name: NEXT, comment: label(C) }],
      })
    ).rejects.toBeInstanceOf(VectorMoveConflictError);
  });

  it('stops the load when PostgreSQL refuses a change', async () => {
    const w = warehouse({ [COL]: { comment: label(A) }, [NEXT]: { comment: label(C) } });
    w.raw.dropColumn.mockRejectedValueOnce(new VectorMoveConflictError());
    await expect(load(w, planFor(w), [vector(COL, A), vector(NEXT, B)])).rejects.toMatchObject({
      exitCode: 1,
      message: expect.stringContaining('changed since the run read their labels'),
    });
  });

  it.each([
    ['snowflake', 'ALTER TABLE "ANALYTICS"."DOCS" DROP COLUMN "BODY_EMBEDDING__NEXT"'],
    ['bigquery', 'ALTER TABLE `analytics`.`docs` DROP COLUMN `body_embedding__next`'],
  ] as const)('drops a column on %s with one statement', async (dialect, statement) => {
    const w = recorder(dialect);
    const upper = dialect === 'snowflake';
    await w.store.dropColumn(
      'analytics',
      upper ? 'DOCS' : 'docs',
      upper ? 'BODY_EMBEDDING__NEXT' : NEXT,
      {
        columns: [],
      }
    );
    expect(w.calls).toEqual([statement]);
  });

  it('replaces a column on PostgreSQL in one checked statement that drops and adds it', async () => {
    const pg = recorder('postgres');
    await pg.store.replaceColumn('analytics', 'docs', COL, 'vector(4)', { columns: [] });
    expect(pg.calls).toHaveLength(1);
    expect(pg.calls[0]).toContain(
      'ALTER TABLE "analytics"."docs" DROP COLUMN "body_embedding", ADD COLUMN "body_embedding" vector(4); END'
    );
    expect(pg.calls[0]).toContain('LOCK TABLE "analytics"."docs" IN ACCESS EXCLUSIVE MODE');
  });

  it.each([
    [
      'snowflake',
      'VECTOR(FLOAT, 4)',
      'ALTER TABLE "ANALYTICS"."DOCS" DROP COLUMN "BODY_EMBEDDING"',
      'ALTER TABLE "ANALYTICS"."DOCS" ADD COLUMN "BODY_EMBEDDING" VECTOR(FLOAT, 4)',
    ],
    [
      'bigquery',
      'ARRAY<FLOAT64>',
      'ALTER TABLE `analytics`.`docs` DROP COLUMN `body_embedding`',
      'ALTER TABLE `analytics`.`docs` ADD COLUMN `body_embedding` ARRAY<FLOAT64>',
    ],
  ] as const)(
    'replaces a column on %s with a drop and then an add',
    async (dialect, type, drop, add) => {
      const w = recorder(dialect);
      const upper = dialect === 'snowflake';
      await w.store.replaceColumn(
        'analytics',
        upper ? 'DOCS' : 'docs',
        upper ? 'BODY_EMBEDDING' : COL,
        type,
        { columns: [] }
      );
      expect(w.calls).toEqual([drop, add]);
    }
  );

  it.each([
    ['its SQLSTATE, whatever the language', 'colonne utilisee par une vue', '2BP01'],
    [
      'its English text as a fallback',
      'cannot drop column because other objects depend on it',
      undefined,
    ],
  ])(
    'stops with a plain message when a PostgreSQL object depends on the column: %s',
    async (_case, text, code) => {
      const w = warehouse({ [COL]: { comment: 'kennel notes' } });
      w.raw.replaceColumn.mockRejectedValueOnce(
        Object.assign(new Error(text), code ? { code } : {})
      );
      const plan = planFor(w, { move: undefined });
      const guard = new VectorColumnGuard(plan, w.store);
      expect(plan.columns[0]!.fullRefresh?.rebuilt).toBe('foreign_comment');
      guard.checkSchema('docs', [vector(COL, A)], refreshed);
      await expect(guard.applyMoves('analytics', 'docs')).rejects.toMatchObject({
        exitCode: 1,
        message: expect.stringMatching(
          /another object depends on it, such as a view, so this column is unchanged\. Other columns/
        ),
      });
    }
  );

  it('names the leftover next column when a view depends on it and its drop fails', async () => {
    const w = warehouse({ [COL]: { comment: label(A) }, [NEXT]: { comment: label(C) } });
    w.raw.dropColumn.mockRejectedValueOnce(
      Object.assign(new Error('cannot drop column'), { code: '2BP01' })
    );
    const guard = new VectorColumnGuard(planFor(w), w.store);
    guard.checkSchema('docs', [vector(COL, A), vector(NEXT, B)], keyed);
    await expect(guard.applyMoves('analytics', 'docs')).rejects.toMatchObject({
      exitCode: 1,
      message: expect.stringContaining(`Column "${NEXT}" of table "docs" can't be dropped`),
    });
  });

  it.each(['snowflake', 'bigquery'] as const)(
    'says what to do when %s dropped the column and could not add it again',
    async (dialect) => {
      const w = warehouse({ [COL]: { comment: 'kennel notes' } }, dialect);
      w.raw.replaceColumn.mockRejectedValueOnce(
        new VectorColumnReAddError(COL, 'ARRAY<FLOAT64>', { cause: new Error('quota') })
      );
      const plan = planFor(w, { move: undefined });
      const guard = new VectorColumnGuard(plan, w.store);
      guard.checkSchema('docs', [vector(COL, A)], refreshed);
      const failure = await guard.applyMoves('analytics', 'docs').catch((error: unknown) => error);
      expect(failure).toMatchObject({
        exitCode: 1,
        message: expect.stringMatching(
          /was dropped, and adding it again as ARRAY<FLOAT64> failed: quota\..*schema behavior `evolve`/s
        ),
      });
      expect((failure as Error).cause).toMatchObject({ message: 'quota' });
    }
  );

  it('gives the first line of the warehouse error, at most 300 characters, and passes the whole error on', async () => {
    const w = warehouse({ [COL]: { comment: 'kennel notes' } }, 'bigquery');
    const long = `${'x'.repeat(400)}\nsecond line with detail`;
    const cause = new Error(long);
    w.raw.replaceColumn.mockRejectedValueOnce(
      new VectorColumnReAddError(COL, 'ARRAY<FLOAT64>', { cause })
    );
    const plan = planFor(w, { move: undefined });
    const guard = new VectorColumnGuard(plan, w.store);
    guard.checkSchema('docs', [vector(COL, A)], refreshed);
    const failure = await guard.applyMoves('analytics', 'docs').catch((error: unknown) => error);
    const message = (failure as Error).message;
    expect(message).toContain(`${'x'.repeat(297)}...`);
    expect(message).not.toContain('x'.repeat(298));
    expect(message).not.toContain('second line');
    const reported = guardFailure(failure, 'docs', 'bigquery') as Error;
    expect(reported.message).toContain('Failed to load stream "docs" to bigquery');
    expect(reported.cause).toBe(cause);
  });

  it('keeps the warehouse error as the cause when the add after a drop fails', async () => {
    const calls: string[] = [];
    const sql: VectorColumnSql = {
      dialect: 'snowflake',
      async query(statement) {
        calls.push(statement);
        if (statement.includes('ADD COLUMN')) throw new Error('add refused');
        return [];
      },
    };
    const failure = await new VectorLabelStore(sql)
      .replaceColumn('analytics', 'DOCS', 'BODY_EMBEDDING', 'VECTOR(FLOAT, 4)', { columns: [] })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(VectorColumnReAddError);
    expect((failure as Error).cause).toMatchObject({ message: 'add refused' });
    expect(calls).toHaveLength(2);
  });

  it('writes a label over the text a rename carried, on PostgreSQL only over that text', async () => {
    const pg = recorder('postgres');
    await pg.store.writeLabel('analytics', 'docs', COL, B, withWatermark(B));
    expect(pg.calls[0]).toContain(
      `AND existing <> E'${label(B)}' AND existing <> E'${withWatermark(B)}' THEN`
    );
  });

  it('probes Snowflake for a vector and stops at the first', async () => {
    const sf = recorder('snowflake');
    await expect(sf.store.holdsVector('analytics', 'DOCS', 'BODY_EMBEDDING')).resolves.toBe(false);
    expect(sf.calls).toEqual([
      'SELECT 1 AS n FROM "ANALYTICS"."DOCS" WHERE "BODY_EMBEDDING" IS NOT NULL LIMIT 1',
    ]);
  });
});

describe("the plan step's load strategies", () => {
  it('resolves them as load run does: the stream override by table, then the run strategy', () => {
    const strategyOf = destinationStrategies({
      tablePrefix: 'raw_',
      streamTables: { notes: 'kennel_notes' },
      loadStrategy: 'full_refresh',
      streamLoadStrategies: { docs: 'merge', notes: 'append' },
    });
    // A per-stream override beats a run's full refresh.
    expect(strategyOf('raw_docs')).toBe('merge');
    expect(strategyOf('kennel_notes')).toBe('append');
    expect(strategyOf('raw_other')).toBe('full_refresh');
    expect(destinationStrategies({})('raw_docs')).toBeNull();
  });
});

describe('a column change the warehouse cannot make, at load', () => {
  const rebuild = (dialect: 'databricks' | 'clickhouse') => {
    const w = warehouse({ [COL]: { comment: 'kennel notes' } }, dialect);
    const plan = planFor(w, { move: undefined });
    const guard = new VectorColumnGuard(plan, w.store);
    expect(plan.columns[0]!.fullRefresh?.rebuilt).toBe('foreign_comment');
    guard.checkSchema('docs', [vector(COL, A)], refreshed);
    return { w, guard };
  };

  it('stops on Databricks before it changes the table, and says so', async () => {
    const { w, guard } = rebuild('databricks');
    await expect(guard.applyMoves('analytics', 'docs')).rejects.toMatchObject({
      exitCode: 1,
      message: expect.stringMatching(
        /column mapping.*Nothing was changed in this table; streams loaded earlier in this run are loaded/s
      ),
    });
    expect(w.ddl).toEqual([]);
  });

  it('stops on a ClickHouse column that has a vector index, with the reason it was given', async () => {
    const { w, guard } = rebuild('clickhouse');
    const refusal = vi.fn(async () => 'it has a vector index');
    (w.store as unknown as { columnChangeRefusal: typeof refusal }).columnChangeRefusal = refusal;
    await expect(guard.applyMoves('analytics', 'docs')).rejects.toMatchObject({
      exitCode: 1,
      message: expect.stringContaining('it has a vector index. Nothing was changed in this table'),
    });
    expect(refusal).toHaveBeenCalledWith('analytics', 'docs', COL);
    expect(w.ddl).toEqual([]);
  });

  it('refuses every column of the table before it changes the first', async () => {
    const w = warehouse(
      { [COL]: { comment: 'kennel notes' }, other_embedding: { comment: 'more notes' } },
      'clickhouse'
    );
    const columns = new Map(
      [...w.state].map(([name, column]): [string, ExistingColumn] => [
        columnKey('clickhouse', name),
        { table: 'docs', name, comment: column.comment },
      ])
    );
    const plan = decideVectorColumns(
      {
        formatVersion: 1,
        columns: [
          { stream: 'docs', column: COL, sourceColumn: 'body' },
          { stream: 'docs', column: 'other_embedding', sourceColumn: 'title' },
        ],
        instructions: [
          instruction({ move: undefined }),
          instruction({ column: 'other_embedding', move: undefined }),
        ],
        requestedModel: null,
      },
      (stream) => stream,
      new Map([['docs', columns]]),
      'clickhouse',
      new Set(),
      () => null
    );
    const guard = new VectorColumnGuard(plan, w.store);
    guard.checkSchema('docs', [vector(COL, A), vector('other_embedding', A)], refreshed);
    (
      w.store as unknown as {
        columnChangeRefusal: (...args: string[]) => Promise<string | undefined>;
      }
    ).columnChangeRefusal = async (_schema, _table, column) =>
      column === 'other_embedding' ? 'it has a vector index' : undefined;
    await expect(guard.applyMoves('analytics', 'docs')).rejects.toMatchObject({ exitCode: 1 });
    expect(w.ddl).toEqual([]);
  });

  it('goes on on ClickHouse when the column has no vector index', async () => {
    const { w, guard } = rebuild('clickhouse');
    (w.store as unknown as { columnChangeRefusal: () => Promise<undefined> }).columnChangeRefusal =
      async () => undefined;
    await guard.applyMoves('analytics', 'docs');
    expect(w.ddl).toEqual([`replace ${COL}`]);
  });
});
