import { describe, expect, it, vi } from 'vitest';

import {
  formatVectorColumnLabel,
  vectorMoveEntry,
  vectorMoveLoadShape,
  vectorMoveMode,
  type LoadStrategy,
  type SchemaColumn,
  type VectorColumnInstruction,
  type VectorColumnLabel,
  type VectorColumnPlan,
  type VectorColumnPrepared,
} from '@bobsled-inc/protocol';

import {
  VectorColumnGuard,
  type VectorStreamShape,
} from '../../../src/runtime/vector-columns/guard.js';
import {
  columnKey,
  loadDescriptionOf,
  type ExistingColumn,
  type MoveExpectation,
  type VectorColumnDialect,
  type VectorLabelStore,
} from '../../../src/runtime/vector-columns/labels.js';
import { decideVectorColumns } from '../../../src/runtime/vector-columns/plan.js';

const OLD = { model: 'acme/embed-1', dimensions: 3 };
const NEW = { model: 'acme/embed-2', dimensions: 4 };
const label = (value: VectorColumnLabel) => formatVectorColumnLabel(value);
const COL = 'body_embedding';

type Comment = string | null | 'absent';
const DIALECTS: VectorColumnDialect[] = ['postgres', 'snowflake', 'bigquery'];

const instruction = (
  overrides: Partial<VectorColumnInstruction> = {}
): VectorColumnInstruction => ({
  table: 'docs',
  column: COL,
  ...NEW,
  ...overrides,
});

const nameFor = (dialect: VectorColumnDialect, name: string) =>
  dialect === 'snowflake' ? name.toUpperCase() : name;

function columnsFor(
  comment: Comment,
  dialect: VectorColumnDialect
): Map<string, Map<string, ExistingColumn>> {
  const columns = new Map<string, ExistingColumn>();
  if (comment !== 'absent') {
    const name = nameFor(dialect, COL);
    columns.set(columnKey(dialect, name), { table: 'docs', name, comment });
  }
  return new Map([['docs', columns]]);
}

function decide(
  comment: Comment,
  options: {
    dialect?: VectorColumnDialect;
    overrides?: Partial<VectorColumnInstruction>;
    destinationStrategy?: LoadStrategy | null;
    owned?: boolean;
  } = {}
) {
  const dialect = options.dialect ?? 'postgres';
  return decideVectorColumns(
    {
      formatVersion: 1,
      columns: [{ stream: 'docs', column: COL, sourceColumn: 'body' }],
      instructions: [instruction(options.overrides)],
      requestedModel: null,
    },
    (stream) => stream,
    columnsFor(comment, dialect),
    dialect,
    new Set(),
    () => options.destinationStrategy ?? null,
    () => options.owned === true
  ).columns[0]!;
}

describe('the plan of an instructed column that has no move', () => {
  it.each(DIALECTS)(
    'plans a rebuild for a column without a label, with another model or with another comment (%s)',
    (dialect) => {
      const cases: Array<[Comment, string, string]> = [
        [null, 'missing', 'label_missing'],
        [label(OLD), 'mismatch', 'model_mismatch'],
        ['kennel notes', 'missing', 'foreign_comment'],
      ];
      for (const [comment, state, reason] of cases) {
        const entry = decide(comment, { dialect });
        // What a load that is no full refresh does is what it did before.
        expect(entry).toMatchObject({ ...NEW, label: state });
        expect(entry.rebuilt).toBeUndefined();
        expect(entry.move).toBeUndefined();
        expect(entry.fullRefresh).toMatchObject({
          ...NEW,
          label: 'written',
          foundLabel: null,
          foreignComment: false,
          columnDimensions: null,
          rebuilt: reason,
        });
        expect(vectorMoveEntry(entry, 'full_refresh')).toMatchObject({
          label: 'written',
          rebuilt: reason,
        });
        expect(vectorMoveEntry(entry, 'fill').rebuilt).toBeUndefined();
      }
    }
  );

  it('keeps a matched column, and only marks it for the model check', () => {
    const matched = decide(label(NEW));
    expect(matched.label).toBe('matched');
    expect(matched.fullRefresh).toMatchObject({ ...NEW, label: 'matched' });
    expect(matched.fullRefresh!.rebuilt).toBeUndefined();
    // Adopting means nothing in a full refresh: an unlabelled column is always rebuilt, and so
    // is one with another comment.
    const adopted = decide(null, { overrides: { adopt: true } });
    expect(adopted.label).toBe('adopted');
    expect(adopted.fullRefresh).toMatchObject({ label: 'written', rebuilt: 'label_missing' });
    expect(decide('kennel notes', { overrides: { adopt: true } }).fullRefresh!.rebuilt).toBe(
      'foreign_comment'
    );
  });

  it('has no alternative when there is no column to lose, or for a table with an ownership marker', () => {
    const absent = decide('absent');
    expect(absent).toMatchObject({ label: 'written' });
    expect(absent.fullRefresh).toBeUndefined();
    expect(decide(null, { owned: true }).fullRefresh).toBeUndefined();
    expect(decide(label(OLD), { owned: true })).toMatchObject({ label: 'mismatch' });
  });

  it('records the destination strategy the full refresh is decided from', () => {
    const entry = decide(null, { destinationStrategy: 'full_refresh' });
    const schema = { stream: 'docs', key_properties: ['id'], load_strategy: 'merge' as const };
    expect(vectorMoveMode(entry, { ...schema, columns: [] })).toBe('full_refresh');
    expect(vectorMoveMode(decide(null), { ...schema, columns: [] })).toBe('fill');
    expect(
      vectorMoveMode(decide(null), { ...schema, load_strategy: 'full_refresh', columns: [] })
    ).toBe('full_refresh');
    // A column without an alternative never changes its mode.
    expect(
      vectorMoveMode(decide('absent'), { ...schema, load_strategy: 'full_refresh', columns: [] })
    ).toBe('fill');
    expect(vectorMoveLoadShape(entry, { ...schema, columns: [] })).toContain('full_refresh');
  });
});

describe('a full refresh with a move rebuilds what the check refused before', () => {
  const move = { ...{ model: 'acme/embed-3', dimensions: 5 }, path: 'fill' as const };
  const moving = (comment: Comment) =>
    decide(comment, { overrides: { ...OLD, move } as Partial<VectorColumnInstruction> });

  it.each([
    [null, 'label_missing'],
    [label({ model: 'acme/embed-9', dimensions: 3 }), 'model_mismatch'],
    ['kennel notes', 'foreign_comment'],
  ] as Array<[Comment, string]>)(
    'ends ready with the target model for COL %j',
    (comment, reason) => {
      const entry = moving(comment);
      // A load that is no full refresh still stops with a conflict.
      expect(entry.move).toMatchObject({ kind: 'fill', phase: 'conflict' });
      expect(entry.fullRefresh).toMatchObject({
        model: 'acme/embed-3',
        label: 'written',
        rebuilt: reason,
        move: { kind: 'full_refresh', phase: 'ready', actions: ['drop_column'] },
      });
    }
  );

  it('does not call a column that holds the old or the target model a rebuild', () => {
    expect(moving(label(OLD)).fullRefresh!.rebuilt).toBeUndefined();
    expect(
      moving(label({ model: 'acme/embed-3', dimensions: 5 })).fullRefresh!.rebuilt
    ).toBeUndefined();
  });

  it('needs no working column, so a long name is no obstacle', () => {
    const long = 'x'.repeat(62);
    const entry = decideVectorColumns(
      {
        formatVersion: 1,
        columns: [{ stream: 'docs', column: long, sourceColumn: 'body' }],
        instructions: [instruction({ column: long, ...OLD, move })],
        requestedModel: null,
      },
      (stream) => stream,
      new Map([['docs', new Map([[long, { table: 'docs', name: long, comment: label(OLD) }]])]]),
      'postgres'
    ).columns[0]!;
    expect(entry.move).toMatchObject({ phase: 'conflict', reason: 'name_too_long' });
    expect(entry.fullRefresh!.move).toMatchObject({ phase: 'ready', actions: ['drop_column'] });
  });

  it('never drops a column that the run declares itself', () => {
    const entry = decideVectorColumns(
      {
        formatVersion: 1,
        columns: [
          { stream: 'docs', column: COL, sourceColumn: 'body' },
          { stream: 'docs', column: `${COL}__next`, sourceColumn: 'body' },
        ],
        instructions: [
          instruction({ ...OLD, move }),
          instruction({ column: `${COL}__next`, ...OLD }),
        ],
        requestedModel: null,
      },
      (stream) => stream,
      new Map([
        [
          'docs',
          new Map([
            [COL, { table: 'docs', name: COL, comment: label(OLD) }],
            [
              `${COL}__next`,
              {
                table: 'docs',
                name: `${COL}__next`,
                comment: label({ model: 'acme/embed-3', dimensions: 5 }),
              },
            ],
          ]),
        ],
      ]),
      'postgres'
    ).columns[0]!;
    expect(entry.move).toMatchObject({ phase: 'conflict', reason: 'working_column_taken' });
    expect(entry.fullRefresh!.move).toMatchObject({ phase: 'ready', actions: ['drop_column'] });
  });
});

/** One table in a warehouse that the store reads and changes, with every statement recorded. */
function warehouse(
  comment: Comment,
  dialect: VectorColumnDialect = 'postgres',
  extensionSchema?: string
) {
  const state = new Map<string, string | null>();
  if (comment !== 'absent') state.set(nameFor(dialect, COL), comment);
  const log: string[] = [];
  const snapshot = () =>
    new Map(
      [...state].map(([name, value]): [string, ExistingColumn] => [
        columnKey(dialect, name),
        { table: 'docs', name, comment: value },
      ])
    );
  const store = {
    dialect,
    readColumns: vi.fn(async () => new Map([['docs', snapshot()]])),
    readTable: vi.fn(async () => snapshot()),
    vectorExtensionSchema: vi.fn(async () => extensionSchema),
    holdsVector: vi.fn(async () => true),
    dropColumn: vi.fn(
      async (_schema: string, _table: string, column: string, _expect: MoveExpectation) => {
        log.push(`drop ${column}`);
        state.delete(column);
      }
    ),
    replaceColumn: vi.fn(
      async (
        _schema: string,
        _table: string,
        column: string,
        sqlType: string,
        _expect: MoveExpectation
      ) => {
        // One statement on PostgreSQL, drop and add on the others: either way, the column
        // is back at once, without a comment.
        log.push(`replace ${column} ${sqlType}`);
        state.set(column, null);
      }
    ),
    renameColumn: vi.fn(),
    writeLabel: vi.fn(
      async (_schema: string, _table: string, column: string, value: VectorColumnLabel) => {
        // The old column must be gone before the new label is written.
        log.push(`label ${column} ${value.model}`);
        state.set(column, label(value));
      }
    ),
  };
  return {
    store: store as unknown as VectorLabelStore,
    raw: store,
    state,
    log,
    ensureTable(names: string[], behavior: 'evolve' | 'strict' | 'freeze' = 'evolve') {
      for (const name of names) {
        if (state.has(name)) continue;
        // `strict` refuses a column that the table lacks, and `freeze` adds none.
        if (behavior !== 'evolve') throw new Error(`${behavior}: table lacks column ${name}`);
        state.set(name, null);
      }
      log.push('ensureTable');
    },
  };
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
const refreshed: VectorStreamShape = { ...keyed, load_strategy: 'full_refresh', fullRefresh: true };

function planFor(
  w: ReturnType<typeof warehouse>,
  options: { owned?: boolean } = {}
): VectorColumnPlan {
  const dialect = w.store.dialect;
  return decideVectorColumns(
    {
      formatVersion: 1,
      columns: [{ stream: 'docs', column: COL, sourceColumn: 'body' }],
      instructions: [instruction()],
      requestedModel: null,
    },
    (stream) => stream,
    new Map([
      [
        'docs',
        new Map(
          [...w.state].map(([name, comment]): [string, ExistingColumn] => [
            columnKey(dialect, name),
            { table: 'docs', name, comment },
          ])
        ),
      ],
    ]),
    dialect,
    new Set(),
    () => null,
    () => options.owned === true
  );
}

async function load(
  w: ReturnType<typeof warehouse>,
  plan: VectorColumnPlan,
  shape: VectorStreamShape,
  extra: { replaced?: boolean; behavior?: 'evolve' | 'strict' | 'freeze' } = {}
) {
  const prepared: Array<{ column: string; fullRefresh?: boolean }> = [];
  const guard = new VectorColumnGuard(
    plan,
    w.store,
    (entry, _move: VectorColumnPrepared['move'], fullRefresh) =>
      prepared.push({
        column: entry.column,
        ...(fullRefresh === undefined ? {} : { fullRefresh }),
      }),
    () => extra.replaced === true
  );
  const columns = [vector(COL, NEW)];
  guard.checkSchema('docs', columns, shape);
  await guard.applyMoves('analytics', 'docs');
  await guard.checkBeforeTableChange('analytics', 'docs');
  w.ensureTable(
    columns.map((column) => nameFor(w.store.dialect, column.name)),
    extra.behavior
  );
  await guard.labelColumns('analytics', 'docs');
  return { guard, prepared, columns };
}

const TYPE_OF: Record<VectorColumnDialect, string> = {
  postgres: 'vector(4)',
  snowflake: 'VECTOR(FLOAT, 4)',
  bigquery: 'ARRAY<FLOAT64>',
};

describe.each(DIALECTS)('the load stage of a rebuild on %s', (dialect) => {
  const name = nameFor(dialect, COL);
  const replaced = `replace ${name} ${TYPE_OF[dialect]}`;

  it.each([
    [null, 'label_missing'],
    [label(OLD), 'model_mismatch'],
    ['kennel notes', 'foreign_comment'],
  ] as Array<[Comment, string]>)(
    'drops COL %j, adds it again and only then writes the new label',
    async (comment) => {
      const w = warehouse(comment, dialect);
      const { columns, prepared } = await load(w, planFor(w), refreshed);
      expect(w.log).toEqual([replaced, 'ensureTable', `label ${name} ${NEW.model}`]);
      expect(w.state.get(name)).toBe(label(NEW));
      // The column that was added again has the instructed length, and BigQuery's load job keeps
      // the new label on it.
      expect(columns[0]!.dimension).toBe(NEW.dimensions);
      if (dialect === 'bigquery') expect(loadDescriptionOf(columns[0]!)).toBe(label(NEW));
      expect(prepared).toEqual([{ column: COL, fullRefresh: true }]);
    }
  );

  it.each(['evolve', 'strict', 'freeze'] as const)(
    'puts the column back before the table is prepared under schema behavior %s, with the new length',
    async (behavior) => {
      const w = warehouse(label(OLD), dialect);
      await load(w, planFor(w), refreshed, { behavior });
      expect(w.log).toEqual([replaced, 'ensureTable', `label ${name} ${NEW.model}`]);
      expect(w.state.get(name)).toBe(label(NEW));
    }
  );

  if (dialect === 'postgres') {
    it('puts the column back with the schema of the extension, when it is not on the search path', async () => {
      const w = warehouse(label(OLD), dialect, 'extensions');
      await load(w, planFor(w), refreshed);
      expect(w.log).toEqual([
        `replace ${name} "extensions".vector(4)`,
        'ensureTable',
        `label ${name} ${NEW.model}`,
      ]);
    });
  }

  it('hands the column as it read it to the drop, for PostgreSQL to check again', async () => {
    const w = warehouse('kennel notes', dialect);
    await load(w, planFor(w), refreshed);
    expect(w.raw.replaceColumn.mock.calls[0]![4]).toEqual({
      columns: [
        { name, comment: 'kennel notes' },
        { name: `${COL}__next`, comment: undefined },
      ],
    });
  });

  it('changes nothing for a load that is no full refresh, and confirms it as such', async () => {
    const w = warehouse(null, dialect);
    const { prepared } = await load(w, planFor(w), keyed);
    expect(w.log).toEqual(['ensureTable']);
    expect(w.state.get(name)).toBeNull();
    expect(prepared).toEqual([{ column: COL, fullRefresh: false }]);
  });

  it('leaves a column that already holds the instructed model as it is', async () => {
    const w = warehouse(label(NEW), dialect);
    await load(w, planFor(w), refreshed);
    expect(w.log).toEqual(['ensureTable']);
  });

  it('creates a new column as before when the table has none', async () => {
    const w = warehouse('absent', dialect);
    await load(w, planFor(w), refreshed);
    expect(w.log).toEqual(['ensureTable', `label ${name} ${NEW.model}`]);
  });

  it.each([
    ['an unlabelled column that got a label', label(OLD), 'null'],
    ['a label column that was unlabelled', null, label(OLD)],
    ['another comment', 'kennel notes', null],
  ] as Array<[string, Comment, Comment]>)(
    'stops before any change when %s since the plan',
    async (_case, nowComment, plannedComment) => {
      const planned = plannedComment === 'null' ? null : plannedComment;
      const w = warehouse(planned, dialect);
      const plan = planFor(w);
      w.state.set(name, nowComment as string | null);
      await expect(load(w, plan, refreshed)).rejects.toThrow(
        /changed since the run read their labels: another run changed them\./
      );
      expect(w.log).toEqual([]);
    }
  );

  it('stops without a change when the plan was made for a table with another load strategy', async () => {
    const w = warehouse(null, dialect);
    const plan = planFor(w);
    await expect(load(w, plan, { ...refreshed, destinationStrategy: 'append' })).rejects.toThrow(
      /was planned for load strategy/
    );
    expect(w.log).toEqual([]);
  });

  it('does not drop a column again when the restart finds the table already replaced', async () => {
    const w = warehouse(null, dialect);
    await expect(load(w, planFor(w), refreshed, { replaced: true })).rejects.toThrow(
      /already replaced the rows of this table earlier in this run.*clear it for this table/s
    );
    expect(w.log).toEqual([]);
  });

  it('refuses a plan with a rebuild for a table that has an ownership marker', async () => {
    const w = warehouse(null, dialect);
    const guard = new VectorColumnGuard(planFor(w), w.store);
    expect(() =>
      guard.checkSchema('docs', [vector(COL, NEW)], { ...refreshed, ownershipMarker: true })
    ).toThrow(/ownership marker/);
    // The plan of such a table has no rebuild, so the same load behaves as it did.
    const owned = planFor(w, { owned: true });
    const same = new VectorColumnGuard(owned, w.store);
    expect(() =>
      same.checkSchema('docs', [vector(COL, NEW)], { ...refreshed, ownershipMarker: true })
    ).not.toThrow();
  });
});

describe('a restart after a rebuild', () => {
  it('finds a label that matches, so it neither drops nor changes anything', async () => {
    const first = warehouse(null);
    await load(first, planFor(first), refreshed);
    const again = planFor(first);
    expect(again.columns[0]!).toMatchObject({ label: 'matched' });
    expect(again.columns[0]!.fullRefresh!.rebuilt).toBeUndefined();
    first.log.length = 0;
    await load(first, again, refreshed, { replaced: true });
    expect(first.log).toEqual(['ensureTable']);
  });

  it('leaves a working column of an earlier move to the next run, which drops it', async () => {
    const w = warehouse(label(OLD));
    w.state.set(`${COL}__next`, label(NEW));
    await load(w, planFor(w), refreshed);
    expect(w.state.has(`${COL}__next`)).toBe(true);
    // The rebuilt column carries the instructed model, so the next run's clean-up drops it.
    expect(planFor(w).columns[0]!.cleanup).toBe('drop_next');
  });

  it('plans a new column when a run stopped between the drop and the label', async () => {
    const w = warehouse(null);
    const plan = planFor(w);
    w.state.delete(COL);
    const again = planFor(w);
    expect(again.columns[0]!).toMatchObject({ label: 'written' });
    expect(again.columns[0]!.fullRefresh).toBeUndefined();
    expect(plan.columns[0]!.fullRefresh!.rebuilt).toBe('label_missing');
  });
});
