import { describe, expect, it } from 'vitest';

import {
  formatNextColumnLabel,
  formatVectorColumnLabel,
  MAX_VECTOR_LABEL_CHARACTERS,
  splitNextColumnLabel,
  VectorColumnInstructionSchema,
  vectorMoveEntry,
  type LoadStrategy,
  type VectorColumnInstruction,
  type VectorColumnRequest,
} from '@bobsled-inc/protocol';

import {
  VectorLabelStore,
  type ExistingColumn,
  type VectorColumnDialect,
  type VectorColumnSql,
} from '../../../src/runtime/vector-columns/labels.js';
import {
  decideVectorColumns,
  planVectorColumns,
} from '../../../src/runtime/vector-columns/plan.js';

const A = { model: 'acme/embed-1', dimensions: 3 };
const B = { model: 'acme/embed-2', dimensions: 4 };
const C = { model: 'acme/embed-9', dimensions: 3 };
const label = (value: { model: string; dimensions: number }) => formatVectorColumnLabel(value);
const withWatermark = (value: { model: string; dimensions: number }) =>
  formatNextColumnLabel(label(value), { order: '2026-12-01', key: [7] }).text;

/** A comment kind in the state tables: a label, no comment, other text, or no column. */
type Comment = string | null | 'absent';

const instruction = (
  overrides: Partial<VectorColumnInstruction> = {}
): VectorColumnInstruction => ({
  table: 'docs',
  column: 'body_embedding',
  ...A,
  move: { ...B, path: 'fill' },
  ...overrides,
});

const request = (
  overrides: Partial<VectorColumnInstruction> = {},
  extra: Partial<VectorColumnRequest> = {}
): VectorColumnRequest => ({
  formatVersion: 1,
  columns: [{ stream: 'docs', column: 'body_embedding', sourceColumn: 'body' }],
  instructions: [instruction(overrides)],
  requestedModel: null,
  ...extra,
});

function table(
  col: Comment,
  next: Comment,
  dialect: VectorColumnDialect = 'postgres',
  names = { col: 'body_embedding', next: 'body_embedding__next' }
): Map<string, Map<string, ExistingColumn>> {
  const columns = new Map<string, ExistingColumn>();
  const key = (name: string) => (dialect === 'postgres' ? name : name.toLowerCase());
  if (col !== 'absent') {
    columns.set(key(names.col), { table: 'docs', name: names.col, comment: col });
  }
  if (next !== 'absent') {
    columns.set(key(names.next), { table: 'docs', name: names.next, comment: next });
  }
  return new Map([['docs', columns]]);
}

interface DecideOptions {
  overrides?: Partial<VectorColumnInstruction>;
  extra?: Partial<VectorColumnRequest>;
  empty?: boolean;
  dialect?: VectorColumnDialect;
  destinationStrategy?: LoadStrategy | null;
}

const decide = (col: Comment, next: Comment, options: DecideOptions = {}) =>
  decideVectorColumns(
    request(options.overrides, options.extra),
    (stream) => stream,
    table(col, next, options.dialect),
    options.dialect ?? 'postgres',
    new Set(options.empty ? ['docs\u0000body_embedding'] : []),
    () => options.destinationStrategy ?? null
  ).columns;

/** The column's entry for a load that is a full refresh. */
const decideFull = (col: Comment, next: Comment, options: DecideOptions = {}) =>
  vectorMoveEntry(decide(col, next, options)[0]!, 'full_refresh');

describe('the move instruction', () => {
  it('needs another model or length than the column holds', () => {
    expect(VectorColumnInstructionSchema.safeParse(instruction()).success).toBe(true);
    expect(
      VectorColumnInstructionSchema.safeParse(instruction({ move: { ...A, path: 'fill' } })).success
    ).toBe(false);
    expect(
      VectorColumnInstructionSchema.safeParse(
        instruction({ move: { ...A, dimensions: 4, path: 'fill' } })
      ).success
    ).toBe(true);
  });

  it('takes only the fill path for now', () => {
    expect(
      VectorColumnInstructionSchema.safeParse({
        ...instruction(),
        move: { ...B, path: 'forced' },
      }).success
    ).toBe(false);
  });
});

describe('a fill move, by the labels of the column and its working column', () => {
  it('creates a new column with the target model', () => {
    const [base, ...rest] = decide('absent', 'absent');
    expect(rest).toEqual([]);
    expect(base).toMatchObject({ ...B, label: 'written' });
    expect(base!.move).toMatchObject({ phase: 'ready', actions: [], needsFullRefresh: false });
  });

  it('starts: adds the working column with the target model, and the column takes null', () => {
    const [base, next] = decide(label(A), 'absent');
    expect(base).toMatchObject({ ...A, label: 'matched' });
    expect(base!.move).toMatchObject({ phase: 'started', actions: [], needsFullRefresh: true });
    expect(next).toMatchObject({
      ...B,
      column: 'body_embedding__next',
      sourceColumn: 'body',
      role: 'next',
      baseColumn: 'body_embedding',
      label: 'written',
      nextLabel: null,
    });
  });

  it('keeps filling, and carries the working label with its watermark', () => {
    const [base, next] = decide(label(A), withWatermark(B));
    expect(base!.move).toMatchObject({ phase: 'filling', actions: [], needsFullRefresh: true });
    expect(next).toMatchObject({ ...B, label: 'matched', nextLabel: withWatermark(B) });
  });

  it('renames the working column when a swap stopped after its drop', () => {
    const [base, ...rest] = decide('absent', label(B));
    expect(rest).toEqual([]);
    expect(base).toMatchObject({ ...B, label: 'matched' });
    expect(base!.move).toMatchObject({
      phase: 'swapped',
      actions: ['rename_next'],
      needsFullRefresh: true,
    });
  });

  it('drops an empty column that a load re-added during a swap, then renames', () => {
    const [base] = decide(null, label(B), { empty: true });
    expect(base).toMatchObject({ ...B, label: 'matched' });
    expect(base!.move).toMatchObject({
      phase: 'swapped',
      actions: ['drop_empty_column', 'rename_next'],
    });
  });

  it('drops nothing when that re-added column holds vectors', () => {
    const [base, ...rest] = decide(null, label(B), { empty: false });
    expect(rest).toEqual([]);
    expect(base).toMatchObject({ ...A, label: 'missing' });
    expect(base!.move).toMatchObject({
      phase: 'conflict',
      reason: 'label_missing',
      actions: [],
      needsFullRefresh: false,
    });
  });

  it('is ready when the column already holds the target model', () => {
    const [base, ...rest] = decide(label(B), 'absent');
    expect(rest).toEqual([]);
    expect(base).toMatchObject({ ...B, label: 'matched' });
    expect(base!.move).toMatchObject({ phase: 'ready', actions: [], needsFullRefresh: false });
  });

  it.each([label(C), label(A)])(
    'restarts when the working column holds another target (%s)',
    (comment) => {
      const [base, next] = decide(label(A), comment);
      expect(base!.move).toMatchObject({
        phase: 'restarted',
        actions: ['drop_next'],
        needsFullRefresh: true,
      });
      expect(next).toMatchObject({ ...B, label: 'written' });
    }
  );

  it.each([
    ['no comment', null],
    ['a comment Dogsled did not write', 'kennel notes'],
  ])('leaves a working column with %s alone', (_label, comment) => {
    const [base, ...rest] = decide(label(A), comment);
    expect(rest).toEqual([]);
    expect(base).toMatchObject({ ...A, label: 'matched' });
    expect(base!.move).toMatchObject({
      phase: 'conflict',
      reason: 'working_column_taken',
      actions: [],
    });
  });

  it.each([label(B), label(C)])('drops a stray working column after a swap (%s)', (comment) => {
    const [base] = decide(label(B), comment);
    expect(base).toMatchObject({ ...B, label: 'matched' });
    expect(base!.move).toMatchObject({ phase: 'ready', actions: ['drop_next'] });
  });

  it.each([null, 'kennel notes'] as Comment[])(
    'never drops a working column without a Dogsled label beside the target (%s)',
    (comment) => {
      const [base, ...rest] = decide(label(B), comment);
      expect(rest).toEqual([]);
      expect(base).toMatchObject({ ...B, label: 'matched' });
      expect(base!.move).toMatchObject({ phase: 'ready', actions: [] });
    }
  );

  it('refuses a move when the run embeds another column under the working name', () => {
    const columns = decideVectorColumns(
      {
        ...request(),
        columns: [
          { stream: 'docs', column: 'body_embedding', sourceColumn: 'body' },
          { stream: 'docs', column: 'body_embedding__next', sourceColumn: 'title' },
        ],
        instructions: [
          instruction(),
          instruction({ column: 'body_embedding__next', move: undefined }),
        ],
      },
      (stream) => stream,
      table(label(A), label(A)),
      'postgres'
    ).columns;
    expect(columns[0]!.move).toMatchObject({
      phase: 'conflict',
      reason: 'working_column_taken',
      actions: [],
    });
    // A full refresh needs no working column, and never drops the one the run declares.
    expect(columns[0]!.fullRefresh!.move).toMatchObject({
      phase: 'ready',
      actions: ['drop_column'],
    });
    expect(columns[1]).toMatchObject({ column: 'body_embedding__next', label: 'matched' });
    expect(columns[1]!.cleanup).toBeUndefined();
  });

  it("records the destination side of the table's load strategy", () => {
    const [base] = decide(label(A), 'absent', { destinationStrategy: 'merge' });
    expect(base!.move!.destinationStrategy).toBe('merge');
    expect(base!.fullRefresh!.move!.destinationStrategy).toBe('merge');
    expect(decide(label(A), 'absent')[0]!.move!.destinationStrategy).toBeNull();
  });

  it.each(['absent', label(B), null] as Comment[])(
    'refuses a column with a third model (working column %s)',
    (next) => {
      const [base, ...rest] = decide(label(C), next);
      expect(rest).toEqual([]);
      expect(base).toMatchObject({ ...A, label: 'mismatch', foundLabel: C });
      expect(base!.move).toMatchObject({ phase: 'conflict', reason: 'model_mismatch' });
    }
  );

  it.each(['absent', label(C)] as Comment[])(
    'refuses a column without a label (working column %s)',
    (next) => {
      const [base] = decide(null, next);
      expect(base).toMatchObject({ ...A, label: 'missing' });
      expect(base!.move).toMatchObject({ phase: 'conflict', reason: 'label_missing' });
    }
  );

  it('refuses a column with a foreign comment', () => {
    const [base] = decide('kennel notes', label(B));
    expect(base).toMatchObject({ ...A, label: 'missing', foreignComment: true });
    expect(base!.move).toMatchObject({ phase: 'conflict', reason: 'foreign_comment' });
  });

  it.each([label(C), null, 'kennel notes'] as Comment[])(
    'refuses a working column without the column (%s)',
    (next) => {
      const [base] = decide('absent', next);
      expect(base!.move).toMatchObject({ phase: 'conflict', reason: 'working_column_taken' });
    }
  );

  it('refuses a PostgreSQL column whose working name would pass 63 bytes', () => {
    const column = 'c'.repeat(58);
    const [base, ...rest] = decideVectorColumns(
      {
        ...request({ column }),
        columns: [{ stream: 'docs', column, sourceColumn: 'body' }],
      },
      (stream) => stream,
      new Map([['docs', new Map([[column, { table: 'docs', name: column, comment: label(A) }]])]]),
      'postgres'
    ).columns;
    expect(rest).toEqual([]);
    expect(base!.move).toMatchObject({ phase: 'conflict', reason: 'name_too_long' });
    const fits = 'c'.repeat(57);
    expect(
      decideVectorColumns(
        {
          ...request({ column: fits }),
          columns: [{ stream: 'docs', column: fits, sourceColumn: 'body' }],
        },
        (stream) => stream,
        new Map([['docs', new Map([[fits, { table: 'docs', name: fits, comment: label(A) }]])]]),
        'postgres'
      ).columns[0]!.move
    ).toMatchObject({ phase: 'started' });
  });

  it('matches Snowflake and BigQuery working columns whatever their case', () => {
    for (const dialect of ['snowflake', 'bigquery'] as const) {
      const columns = decideVectorColumns(
        request(),
        (stream) => stream,
        table(label(A), label(B), dialect, {
          col: 'BODY_EMBEDDING',
          next: 'BODY_EMBEDDING__NEXT',
        }),
        dialect
      ).columns;
      expect(columns[0]!.move).toMatchObject({
        phase: 'filling',
        nextColumn: 'BODY_EMBEDDING__NEXT',
      });
    }
  });
});

describe('a full refresh with a move', () => {
  it('plans both decisions from the same labels', () => {
    const [base, next] = decide(label(A), withWatermark(B));
    expect(base).toMatchObject({ ...A, label: 'matched' });
    expect(base!.move).toMatchObject({ kind: 'fill', phase: 'filling' });
    expect(next).toMatchObject({ role: 'next' });
    expect(base!.fullRefresh).toMatchObject({ ...B, label: 'written' });
    expect(base!.fullRefresh!.move).toMatchObject({
      kind: 'full_refresh',
      phase: 'ready',
      actions: ['drop_next', 'drop_column'],
      needsFullRefresh: false,
    });
  });

  // COL by its label, crossed with NEXT: a Dogsled label (B or C), none, other text, or none.
  it.each([
    ['absent', 'absent', 'ready', []],
    ['absent', label(B), 'ready', ['drop_next']],
    ['absent', label(C), 'ready', ['drop_next']],
    ['absent', null, 'ready', []],
    ['absent', 'kennel notes', 'ready', []],
    [label(A), 'absent', 'ready', ['drop_column']],
    [label(A), label(B), 'ready', ['drop_next', 'drop_column']],
    [label(A), 'kennel notes', 'ready', ['drop_column']],
    [label(B), 'absent', 'ready', ['drop_column']],
    [label(B), label(C), 'ready', ['drop_next', 'drop_column']],
    [label(B), null, 'ready', ['drop_column']],
    // A column that the label check refuses is rebuilt: a full refresh replaces every row.
    [label(C), label(B), 'ready', ['drop_next', 'drop_column']],
    ['kennel notes', label(B), 'ready', ['drop_next', 'drop_column']],
    [null, 'absent', 'ready', ['drop_column']],
    [null, label(C), 'ready', ['drop_next', 'drop_column']],
    [null, 'kennel notes', 'ready', ['drop_column']],
  ] as Array<[Comment, Comment, string, string[]]>)(
    'COL %j, NEXT %j: %s %j',
    (col, next, phase, actions) => {
      const full = decideFull(col, next);
      expect(full.move).toMatchObject({ kind: 'full_refresh', phase, actions });
      expect(full).toMatchObject(phase === 'ready' ? { ...B, label: 'written' } : { ...A });
    }
  );

  it('drops the empty column of a stopped swap before its working column', () => {
    expect(decideFull(null, label(B), { empty: true })).toMatchObject({
      ...B,
      label: 'written',
      move: { phase: 'ready', actions: ['drop_empty_column', 'drop_next'] },
    });
    // The column of a stopped swap is no rebuild; any other unlabelled column is one.
    expect(decideFull(null, label(B), { empty: true }).rebuilt).toBeUndefined();
    expect(decideFull(null, label(B), { empty: false })).toMatchObject({
      ...B,
      label: 'written',
      rebuilt: 'label_missing',
      move: { phase: 'ready', actions: ['drop_next', 'drop_column'] },
    });
  });

  it('rebuilds a column with a third model or another comment, and says why', () => {
    expect(decideFull(label(C), 'absent')).toMatchObject({
      ...B,
      label: 'written',
      rebuilt: 'model_mismatch',
      move: { phase: 'ready', reason: null, actions: ['drop_column'] },
    });
    expect(decideFull('kennel notes', 'absent')).toMatchObject({
      ...B,
      label: 'written',
      rebuilt: 'foreign_comment',
      foreignComment: false,
      move: { phase: 'ready', reason: null, actions: ['drop_column'] },
    });
    // A column that holds the old or the target model is no rebuild.
    expect(decideFull(label(A), 'absent').rebuilt).toBeUndefined();
    expect(decideFull(label(B), 'absent').rebuilt).toBeUndefined();
  });
});

describe('a column without a move whose working column has a Dogsled label', () => {
  const noMove = { overrides: { move: undefined } };

  it.each([label(B), withWatermark(C)])('drops it: the host cancelled the move (%s)', (next) => {
    const [base] = decide(label(A), next, noMove);
    expect(base).toMatchObject({ ...A, label: 'matched', cleanup: 'drop_next' });
    expect(base!.move).toBeUndefined();
  });

  it.each([null, 'kennel notes'])('leaves one that is not ours (%s)', (next) => {
    expect(decide(label(A), next, noMove)[0]!.cleanup).toBeUndefined();
  });

  it.each([label(C), null, 'kennel notes', 'absent'] as Comment[])(
    'leaves it when the column holds another model or no label (column %j)',
    (col) => {
      expect(decide(col, label(B), noMove)[0]!.cleanup).toBeUndefined();
    }
  );

  it('leaves one whose long comment starts like a label, as the read keeps it', () => {
    const start = `${label(B)}\nfill-after={"order":"${'x'.repeat(420)}","key":null}`;
    const cut = `${start}${' notes'.repeat(20)}`.slice(0, MAX_VECTOR_LABEL_CHARACTERS + 1);
    expect(decide(label(A), cut, noMove)[0]!.cleanup).toBeUndefined();
    expect(decide(label(A), start, noMove)[0]!.cleanup).toBe('drop_next');
  });

  it('leaves a working column that holds another model when the column is missing', () => {
    expect(decide('absent', label(B), noMove)[0]!.cleanup).toBeUndefined();
  });

  describe('when the run declares a vector column of that name', () => {
    const both = (col: Comment, next: Comment) =>
      decideVectorColumns(
        {
          formatVersion: 1,
          columns: [
            { stream: 'docs', column: 'body_embedding', sourceColumn: 'body' },
            { stream: 'docs', column: 'body_embedding__next', sourceColumn: 'title' },
          ],
          instructions: [
            instruction({ move: undefined }),
            instruction({ column: 'body_embedding__next', move: undefined }),
          ],
          requestedModel: null,
        },
        (stream) => stream,
        table(col, next),
        'postgres'
      ).columns;

    it('never drops it', () => {
      const [base, other] = both(label(A), label(A));
      expect(base!.cleanup).toBeUndefined();
      expect(other).toMatchObject({ column: 'body_embedding__next', label: 'matched' });
    });

    it('never renames it onto a missing column, which is created as without a move', () => {
      const [base, other] = both('absent', label(A));
      expect(base).toMatchObject({ ...A, label: 'written' });
      expect(base!.cleanup).toBeUndefined();
      expect(other).toMatchObject({ label: 'matched' });
    });
  });

  it('finishes a rename that stopped, when the working column holds the model', () => {
    const [base] = decide('absent', label(A), noMove);
    expect(base).toMatchObject({ ...A, label: 'matched', cleanup: 'finish_rename' });
  });

  it('plans exactly as before without a working column', () => {
    const [base] = decide(label(A), 'absent', noMove);
    // Apart from what a full refresh does with it, which only checks the model.
    const { fullRefresh, destinationStrategy, ...before } = base!;
    expect(fullRefresh).toMatchObject({ ...A, label: 'matched' });
    expect(destinationStrategy).toBeNull();
    expect(before).toEqual({
      stream: 'docs',
      table: 'docs',
      column: 'body_embedding',
      sourceColumn: 'body',
      ...A,
      label: 'matched',
      foundLabel: null,
      foreignComment: false,
      requestedModel: null,
      columnDimensions: null,
    });
  });
});

describe('the emptiness check', () => {
  function store(dialect: VectorColumnDialect, comments: Comment[], count: number) {
    const calls: string[] = [];
    const sql: VectorColumnSql = {
      dialect,
      async query(statement) {
        calls.push(statement);
        if (/LIMIT 1$/.test(statement)) return count > 0 ? [{ n: 1 }] : [];
        const [col, next] = comments;
        return [
          ...(col === 'absent'
            ? []
            : [{ table_name: 'docs', column_name: 'body_embedding', comment: col }]),
          ...(next === 'absent'
            ? []
            : [{ table_name: 'docs', column_name: 'body_embedding__next', comment: next }]),
        ];
      },
    };
    return { store: new VectorLabelStore(sql), calls };
  }

  it('probes only an unlabelled column whose working column holds the target', async () => {
    const empty = store('postgres', [null, label(B)], 0);
    const plan = await planVectorColumns(empty.store, 'public', request(), (stream) => stream);
    expect(plan.columns[0]!.move).toMatchObject({ actions: ['drop_empty_column', 'rename_next'] });
    expect(plan.columns[0]!.fullRefresh!.move).toMatchObject({
      actions: ['drop_empty_column', 'drop_next'],
    });
    expect(empty.calls.filter((call) => call.includes('LIMIT 1'))).toEqual([
      'SELECT 1 AS n FROM "public"."docs" WHERE "body_embedding" IS NOT NULL LIMIT 1',
    ]);

    const filled = store('postgres', [null, label(B)], 2);
    const conflict = await planVectorColumns(filled.store, 'public', request(), (s) => s);
    expect(conflict.columns[0]!.move).toMatchObject({ phase: 'conflict' });
    expect(conflict.columns[0]!.fullRefresh!.move).toMatchObject({
      phase: 'ready',
      actions: ['drop_next', 'drop_column'],
    });
    expect(conflict.columns[0]!.fullRefresh!.rebuilt).toBe('label_missing');

    const moving = store('postgres', [label(A), label(B)], 0);
    await planVectorColumns(moving.store, 'public', request(), (s) => s);
    expect(moving.calls.some((call) => call.includes('LIMIT 1'))).toBe(false);
  });

  it('probes BigQuery vectors as non-empty arrays', async () => {
    const empty = store('bigquery', [null, label(B)], 0);
    await planVectorColumns(empty.store, 'ds', request(), (stream) => stream);
    expect(empty.calls.find((call) => call.includes('LIMIT 1'))).toBe(
      'SELECT 1 AS n FROM `ds`.`docs` WHERE ARRAY_LENGTH(`body_embedding`) > 0 LIMIT 1'
    );
  });
});

describe("the working column's label", () => {
  const line = label(B);

  it('keeps the whole watermark when it fits', () => {
    const { text, watermark } = formatNextColumnLabel(line, { order: '2026-12-01', key: ['a', 2] });
    expect(watermark).toBe('full');
    expect(text).toBe(`${line}\nfill-after={"order":"2026-12-01","key":["a",2]}`);
    expect(splitNextColumnLabel(text)).toEqual({
      labelLine: line,
      watermark: { order: '2026-12-01', key: ['a', 2] },
    });
  });

  it('keeps the order value only when the key would make it too long', () => {
    const { text, watermark } = formatNextColumnLabel(line, {
      order: '2026-12-01',
      key: ['k'.repeat(480)],
    });
    expect(watermark).toBe('order_only');
    expect(text.length).toBeLessThanOrEqual(MAX_VECTOR_LABEL_CHARACTERS);
    expect(splitNextColumnLabel(text)!.watermark).toEqual({ order: '2026-12-01', key: null });
  });

  it('writes only a watermark that its reader takes back, such as a key of at most 16 values', () => {
    const key = Array.from({ length: 17 }, (_, index) => index);
    const { text, watermark } = formatNextColumnLabel(line, { order: '2026-12-01', key });
    expect(watermark).toBe('order_only');
    expect(splitNextColumnLabel(text)!.watermark).toEqual({ order: '2026-12-01', key: null });
    const none = formatNextColumnLabel(line, { order: null, key });
    expect(none).toEqual({ text: line, watermark: 'none' });
  });

  it('keeps no watermark when even the order value would not fit', () => {
    const longLine = formatVectorColumnLabel({ model: 'm'.repeat(200), dimensions: 4 });
    const { text, watermark } = formatNextColumnLabel(longLine, {
      order: 'o'.repeat(300),
      key: ['k'],
    });
    expect(watermark).toBe('none');
    expect(text).toBe(longLine);
  });

  it('writes the watermark in printable ASCII', () => {
    const { text } = formatNextColumnLabel(line, { order: null, key: ['é\n'] });
    expect(text.split('\n')[1]).toBe('fill-after={"order":null,"key":["\\u00e9\\n"]}');
    expect(splitNextColumnLabel(text)!.watermark).toEqual({ order: null, key: ['é\n'] });
  });

  it.each([
    `${line}\nsomething else`,
    `${line}\nfill-after={"order":1}`,
    `${line}\nfill-after={}\nmore`,
    // Not Dogsled's own formatting of the same value.
    `${line}\nfill-after={"order":"2026-12-01","key":[7]} `,
    `${line}\nfill-after={"order": "2026-12-01", "key": [7]}`,
    `${line}\nfill-after={"key":[7],"order":"2026-12-01"}`,
  ])('reads %j as no label Dogsled wrote', (comment) => {
    expect(splitNextColumnLabel(comment)).toBeNull();
  });

  it('never reads a comment longer than a label as one, such as a cut one', () => {
    const prefix = `${line}\nfill-after={"order":"${'x'.repeat(400)}","key":null}`;
    expect(splitNextColumnLabel(prefix)).not.toBeNull();
    const long = `${prefix}${' notes'.repeat(10)}`;
    expect(long.length).toBeGreaterThan(MAX_VECTOR_LABEL_CHARACTERS);
    expect(splitNextColumnLabel(long)).toBeNull();
    expect(splitNextColumnLabel(long.slice(0, MAX_VECTOR_LABEL_CHARACTERS + 1))).toBeNull();
  });
});
