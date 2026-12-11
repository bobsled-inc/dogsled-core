import { Readable } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';

import {
  formatVectorColumnLabel,
  parseVectorColumnLabel,
  VectorColumnInstructionSchema,
  type SchemaColumn,
  type VectorColumnLabel,
  type VectorColumnPlan,
  type VectorColumnPlanEntry,
  type VectorColumnRequest,
} from '@bobsled-inc/protocol';

import { runDatabaseLoader } from '../../../src/commands/run.js';
import type { DatabaseDestConfig } from '../../../src/commands/run-database-destination.js';
import {
  destinationStrategies,
  destinationTableNamer,
  runVectorLabels,
} from '../../../src/commands/vector-labels.js';
import { buildBigQuerySchemaField } from '../../../src/runtime/destinations/bigquery-type-mapping.js';
import type {
  DatabaseDestination,
  EnsureTableOptions,
} from '../../../src/runtime/destinations/database.js';
import { mapPostgresType } from '../../../src/runtime/destinations/postgres.js';
import { VectorColumnGuard } from '../../../src/runtime/vector-columns/guard.js';
import {
  hasText,
  VectorLabelConflictError,
  VectorLabelStore,
  type ExistingColumn,
  type VectorColumnDialect,
  type VectorColumnSql,
} from '../../../src/runtime/vector-columns/labels.js';
import {
  decideVectorColumns,
  planVectorColumns,
} from '../../../src/runtime/vector-columns/plan.js';
import { BufferingWritable } from '../../helpers/stream.js';

type Reply = (sql: string, params: readonly string[]) => Record<string, unknown>[] | Error;

/** Records each statement and answers with `reply`. */
function fakeSql(dialect: VectorColumnDialect, reply: Reply = () => []) {
  const calls: Array<{ sql: string; params: readonly string[] }> = [];
  const sql: VectorColumnSql = {
    dialect,
    async query(statement, params = []) {
      calls.push({ sql: statement, params });
      const answer = reply(statement, params);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  return { sql, calls };
}

const LABEL_1 = formatVectorColumnLabel({ model: 'acme/embed-1', dimensions: 3 });

describe('the label text', () => {
  it('names the model and the length, and reads back', () => {
    expect(LABEL_1).toBe('dogsled-embed v1: model=acme/embed-1, dims=3');
    expect(parseVectorColumnLabel(LABEL_1)).toEqual({ model: 'acme/embed-1', dimensions: 3 });
    expect(parseVectorColumnLabel('dogsled-embed v1: model=a, b, dims=7, dims=12')).toEqual({
      model: 'a, b, dims=7',
      dimensions: 12,
    });
  });

  it.each([
    null,
    '',
    'a column of notes',
    'dogsled-embed v2: model=a, dims=3',
    'dogsled-embed v1: model=a, dims=0',
    'dogsled-embed v1: model=a, dims=99999',
    "dogsled-embed v1: model=it's, dims=3",
    'dogsled-embed v1: model=a"b, dims=3',
    'dogsled-embed v1: model=a\\b, dims=3',
    'dogsled-embed v1: model=a`b, dims=3',
  ])('reads %j as no label', (comment) => {
    expect(parseVectorColumnLabel(comment)).toBeNull();
  });

  it.each(["it's", 'a"b', 'a\\b', 'a`b'])('refuses the model id %j in an instruction', (model) => {
    const instruction = { table: 'docs', column: 'body_embedding', model, dimensions: 3 };
    expect(VectorColumnInstructionSchema.safeParse(instruction).success).toBe(false);
    expect(
      VectorColumnInstructionSchema.safeParse({ ...instruction, model: 'acme/embed-1 v2' }).success
    ).toBe(true);
  });
});

describe('VectorLabelStore', () => {
  it.each([
    [
      'postgres',
      /col_description\(a\.attrelid, a\.attnum\) AS comment, pg_catalog\.format_type\(a\.atttypid, a\.atttypmod\) AS data_type .* WHERE n\.nspname = \$1 AND c\.relname IN \(\$2, \$3\)/,
      ['analytics', 'docs', 'notes'],
    ],
    [
      'snowflake',
      /^SELECT TABLE_NAME, COLUMN_NAME, COMMENT FROM INFORMATION_SCHEMA\.COLUMNS WHERE TABLE_SCHEMA = \? AND UPPER\(TABLE_NAME\) IN \(\?, \?\)$/,
      ['ANALYTICS', 'DOCS', 'NOTES'],
    ],
    [
      'bigquery',
      /^SELECT table_name, column_name, description AS comment FROM `analytics`\.INFORMATION_SCHEMA\.COLUMN_FIELD_PATHS WHERE table_name IN \(@p0, @p1\) AND field_path = column_name$/,
      ['docs', 'notes'],
    ],
  ] as const)(
    'reads every table of a run in one query on %s',
    async (dialect, statement, params) => {
      const upper = dialect === 'snowflake';
      const name = (value: string) => (upper ? value.toUpperCase() : value);
      const fake = fakeSql(dialect, () => [
        {
          TABLE_NAME: name('docs'),
          COLUMN_NAME: name('body_embedding'),
          COMMENT: LABEL_1,
          DATA_TYPE: 'vector(3)',
        },
        { TABLE_NAME: name('docs'), COLUMN_NAME: name('body'), COMMENT: null, DATA_TYPE: 'text' },
      ]);
      const columns = await new VectorLabelStore(fake.sql).readColumns('analytics', [
        'docs',
        'notes',
      ]);
      expect(fake.calls).toHaveLength(1);
      expect(fake.calls[0]!.sql).toMatch(statement);
      expect(fake.calls[0]!.params).toEqual(params);
      const lengths = dialect === 'postgres';
      expect(columns).toEqual(
        new Map([
          [
            'docs',
            new Map<string, ExistingColumn>([
              [
                'body_embedding',
                {
                  table: name('docs'),
                  name: name('body_embedding'),
                  comment: LABEL_1,
                  ...(lengths ? { dimensions: 3 } : {}),
                },
              ],
              [
                'body',
                {
                  table: name('docs'),
                  name: name('body'),
                  comment: null,
                  ...(lengths ? { dimensions: null } : {}),
                },
              ],
            ]),
          ],
        ])
      );
    }
  );

  it('keeps names apart as each warehouse does', async () => {
    const rows = [
      { table_name: 'Docs', column_name: 'Body_Embedding', comment: 'upper' },
      { table_name: 'docs', column_name: 'body_embedding', comment: 'lower' },
    ];
    const pg = await new VectorLabelStore(fakeSql('postgres', () => rows).sql).readColumns('s', [
      'docs',
      'Docs',
    ]);
    expect(pg.get('docs')?.get('body_embedding')?.comment).toBe('lower');
    expect(pg.get('Docs')?.get('Body_Embedding')?.comment).toBe('upper');
    expect(pg.get('docs')?.has('Body_Embedding')).toBe(false);
    const bq = await new VectorLabelStore(fakeSql('bigquery', () => rows).sql).readColumns('s', [
      'docs',
    ]);
    expect([...bq.keys()]).toEqual(['docs']);
    expect(bq.get('docs')?.get('body_embedding')?.comment).toBe('lower');
    const sf = await new VectorLabelStore(fakeSql('snowflake', () => [rows[0]!]).sql).readColumns(
      's',
      ['docs']
    );
    expect(sf.get('docs')?.get('body_embedding')?.comment).toBe('upper');
  });

  it('reads many tables in queries of at most 1,000, and keeps only the start of a long comment', async () => {
    const tables = Array.from({ length: 1_001 }, (_, index) => `t${index}`);
    const fake = fakeSql('postgres', (_sql, params) =>
      params.includes('t1000')
        ? [{ table_name: 't1000', column_name: 'c', comment: 'x'.repeat(10_000) }]
        : []
    );
    const columns = await new VectorLabelStore(fake.sql).readColumns('s', tables);
    expect(fake.calls.map((call) => call.params.length)).toEqual([1_001, 2]);
    expect(columns.get('t1000')?.get('c')?.comment).toHaveLength(513);
  });

  it('keeps that a long comment holds text when it starts with blanks', async () => {
    const label = formatVectorColumnLabel({ model: 'acme/embed-1', dimensions: 3 });
    const fake = fakeSql('postgres', () => [
      { table_name: 'docs', column_name: 'note', comment: `${' '.repeat(513)}people wrote this` },
      { table_name: 'docs', column_name: 'blank', comment: ' '.repeat(10_000) },
      { table_name: 'docs', column_name: 'label', comment: `${' '.repeat(600)}${label}` },
    ]);
    const columns = (await new VectorLabelStore(fake.sql).readColumns('s', ['docs'])).get('docs');
    expect(hasText(columns?.get('note')?.comment ?? null)).toBe(true);
    expect(hasText(columns?.get('blank')?.comment ?? null)).toBe(false);
    expect(columns?.get('label')?.comment).toHaveLength(label.length + 1);
    expect(parseVectorColumnLabel(columns?.get('label')?.comment)).toBeNull();
    // Blank means ASCII whitespace only, as in the PostgreSQL label write.
    expect(hasText('\t\n\r\f\v ')).toBe(false);
    expect(hasText('\u00a0')).toBe(true);
  });

  it('writes a PostgreSQL label only over an empty comment or the same label', async () => {
    const fake = fakeSql('postgres', () => new Error('dogsled vector column label conflict'));
    await expect(
      new VectorLabelStore(fake.sql).writeLabel('s', 'docs', 'body_embedding', {
        model: 'acme/embed-1',
        dimensions: 3,
      })
    ).rejects.toBeInstanceOf(VectorLabelConflictError);
  });

  it('ends a PostgreSQL label block with a quote that no name or label in it contains', async () => {
    const fake = fakeSql('postgres');
    await new VectorLabelStore(fake.sql).writeLabel('s', 'docs', 'a$dogsled_vector_label$b', {
      model: 'acme/$dogsled_vector_label_1$',
      dimensions: 3,
    });
    expect(fake.calls).toHaveLength(1);
    const statement = fake.calls[0]!.sql;
    expect(statement).toMatch(/^SET TRANSACTION [^;]*; DO \$dogsled_vector_label_2\$ DECLARE/);
    expect(statement.endsWith('END $dogsled_vector_label_2$')).toBe(true);
    expect(statement.split('$dogsled_vector_label_2$')).toHaveLength(3);
  });

  it('reads a Postgres vector column without a declared length as length 0', async () => {
    const fake = fakeSql('postgres', () => [
      { TABLE_NAME: 'docs', COLUMN_NAME: 'body_embedding', COMMENT: null, DATA_TYPE: 'vector' },
    ]);
    const columns = await new VectorLabelStore(fake.sql).readColumns('analytics', ['docs']);
    expect(columns.get('docs')?.get('body_embedding')).toMatchObject({ dimensions: 0 });
  });

  it('reads Snowflake vector lengths from DESCRIBE TABLE', async () => {
    const fake = fakeSql('snowflake', () => [
      { name: 'BODY_EMBEDDING', type: 'VECTOR(FLOAT, 1536)' },
      { name: 'BODY', type: 'VARCHAR(16777216)' },
    ]);
    const lengths = await new VectorLabelStore(fake.sql).readVectorLengths('analytics', 'DOCS');
    expect(fake.calls).toEqual([{ sql: 'DESCRIBE TABLE "ANALYTICS"."DOCS"', params: [] }]);
    expect(lengths).toEqual(new Map([['body_embedding', 1536]]));
  });

  it('treats a missing BigQuery dataset as no columns', async () => {
    const fake = fakeSql('bigquery', () => new Error('Not found: Dataset demo:analytics'));
    await expect(
      new VectorLabelStore(fake.sql).readColumns('analytics', ['docs'])
    ).resolves.toEqual(new Map());
  });

  it.each([
    [
      'postgres',
      'SET TRANSACTION ISOLATION LEVEL READ COMMITTED; ' +
        'DO $dogsled_vector_label$ DECLARE existing text; BEGIN ' +
        `PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(E'dogsled-vector-label:"analytics"."docs"')); ` +
        'SELECT pg_catalog.col_description(a.attrelid, a.attnum) INTO existing FROM pg_catalog.pg_attribute a ' +
        `WHERE a.attrelid = E'"analytics"."docs"'::regclass AND a.attname = E'body_embedding' AND NOT a.attisdropped; ` +
        `IF coalesce(existing, '') !~ E'^[ \\\\t\\\\n\\\\r\\\\f\\\\v]*$' AND existing <> E'dogsled-embed v1: model=it''s, dims=3' THEN ` +
        "RAISE EXCEPTION 'dogsled vector column label conflict'; END IF; " +
        `COMMENT ON COLUMN "analytics"."docs"."body_embedding" IS E'dogsled-embed v1: model=it''s, dims=3'; END $dogsled_vector_label$`,
    ],
    [
      'snowflake',
      `COMMENT ON COLUMN "ANALYTICS"."DOCS"."BODY_EMBEDDING" IS 'dogsled-embed v1: model=it''s, dims=3'`,
    ],
    [
      'bigquery',
      'ALTER TABLE `analytics`.`docs` ALTER COLUMN `body_embedding` SET OPTIONS (description = "dogsled-embed v1: model=it\'s, dims=3")',
    ],
  ] as const)('writes a label with a quoted literal on %s', async (dialect, statement) => {
    const fake = fakeSql(dialect);
    const upper = dialect === 'snowflake';
    await new VectorLabelStore(fake.sql).writeLabel(
      'analytics',
      upper ? 'DOCS' : 'docs',
      upper ? 'BODY_EMBEDDING' : 'body_embedding',
      { model: "it's", dimensions: 3 }
    );
    expect(fake.calls).toEqual([{ sql: statement, params: [] }]);
  });

  it('escapes backslashes and double quotes where the dialect needs it', async () => {
    const bq = fakeSql('bigquery');
    await new VectorLabelStore(bq.sql).writeLabel('d', 't', 'c', {
      model: 'a"b\\c',
      dimensions: 3,
    });
    expect(bq.calls[0]!.sql).toContain(
      '(description = "dogsled-embed v1: model=a\\"b\\\\c, dims=3")'
    );
    const sf = fakeSql('snowflake');
    await new VectorLabelStore(sf.sql).writeLabel('d', 'T', 'C', { model: 'a\\b', dimensions: 3 });
    expect(sf.calls[0]!.sql).toContain(`IS 'dogsled-embed v1: model=a\\\\b, dims=3'`);
    const pg = fakeSql('postgres');
    await new VectorLabelStore(pg.sql).writeLabel('d', 't', "c\\'x", {
      model: 'a\\b',
      dimensions: 3,
    });
    expect(pg.calls[0]!.sql).toContain(`a.attname = E'c\\\\''x'`);
    expect(pg.calls[0]!.sql).toContain(`IS E'dogsled-embed v1: model=a\\\\b, dims=3'`);
  });

  it('retries a BigQuery label write that met a concurrent table update', async () => {
    let attempts = 0;
    const wait = vi.fn(async () => {});
    const fake = fakeSql('bigquery', () =>
      ++attempts < 3 ? new Error('Exceeded rate limits: too many table update operations') : []
    );
    await new VectorLabelStore(fake.sql, wait).writeLabel('d', 't', 'c', {
      model: 'm',
      dimensions: 3,
    });
    expect(attempts).toBe(3);
    expect(wait).toHaveBeenCalledTimes(2);
  });
});

const request = (overrides: Partial<VectorColumnRequest> = {}): VectorColumnRequest => ({
  formatVersion: 1,
  columns: [{ stream: 'docs', column: 'body_embedding', sourceColumn: 'body' }],
  instructions: [{ table: 'docs', column: 'body_embedding', model: 'acme/embed-1', dimensions: 3 }],
  requestedModel: null,
  ...overrides,
});

const sameName = (stream: string) => stream;
const tableWith = (comment: string | null) =>
  new Map([
    [
      'docs',
      new Map<string, ExistingColumn>([
        ['body_embedding', { table: 'docs', name: 'body_embedding', comment }],
      ]),
    ],
  ]);

describe('decideVectorColumns', () => {
  const decide = (existing: Map<string, Map<string, ExistingColumn>>, overrides = {}) =>
    decideVectorColumns(request(overrides), sameName, existing).columns[0]!;

  it('writes a label on a new column', () => {
    expect(decide(new Map())).toEqual({
      stream: 'docs',
      table: 'docs',
      column: 'body_embedding',
      sourceColumn: 'body',
      model: 'acme/embed-1',
      dimensions: 3,
      label: 'written',
      foundLabel: null,
      requestedModel: null,
      foreignComment: false,
      columnDimensions: null,
    });
  });

  it('matches the same model and length, and nothing else', () => {
    expect(decide(tableWith(LABEL_1)).label).toBe('matched');
    const other = formatVectorColumnLabel({ model: 'acme/embed-1', dimensions: 4 });
    expect(decide(tableWith(other))).toMatchObject({
      label: 'mismatch',
      foundLabel: { model: 'acme/embed-1', dimensions: 4 },
    });
  });

  it('reports a column without a Dogsled label as missing unless the host adopts it', () => {
    expect(decide(tableWith(null)).label).toBe('missing');
    expect(decide(tableWith('notes written by people')).label).toBe('missing');
    const adopt = {
      instructions: [
        {
          table: 'docs',
          column: 'body_embedding',
          model: 'acme/embed-1',
          dimensions: 3,
          adopt: true,
        },
      ],
    };
    expect(decide(tableWith(null), adopt).label).toBe('adopted');
    // Adopting never overrides another model's label.
    const other = formatVectorColumnLabel({ model: 'acme/old', dimensions: 3 });
    expect(decide(tableWith(other), adopt).label).toBe('mismatch');
  });

  it('never adopts a column whose comment is text Dogsled did not write', () => {
    const adopt = {
      instructions: [
        {
          table: 'docs',
          column: 'body_embedding',
          model: 'acme/embed-1',
          dimensions: 3,
          adopt: true,
        },
      ],
    };
    expect(decide(tableWith('notes written by people'), adopt)).toMatchObject({
      label: 'missing',
      foreignComment: true,
    });
    expect(decide(tableWith('notes written by people'))).toMatchObject({
      label: 'missing',
      foreignComment: true,
    });
    expect(decide(tableWith('  '), adopt)).toMatchObject({
      label: 'adopted',
      foreignComment: false,
    });
    expect(decide(tableWith(null))).toMatchObject({ label: 'missing', foreignComment: false });
    expect(decide(tableWith(LABEL_1)).foreignComment).toBe(false);
    expect(decide(new Map()).foreignComment).toBe(false);
  });

  it('reports the embed block model when it differs from the instruction', () => {
    expect(decide(new Map(), { requestedModel: 'acme/embed-2' }).requestedModel).toBe(
      'acme/embed-2'
    );
    expect(decide(new Map(), { requestedModel: 'acme/embed-1' }).requestedModel).toBeNull();
  });

  it('refuses a vector column without an instruction', () => {
    expect(() => decide(new Map(), { instructions: [] })).toThrow(
      'The host gave no instruction for vector column "body_embedding" of table "docs"'
    );
  });

  it('keeps the length of a column that takes no vectors', () => {
    const other = formatVectorColumnLabel({ model: 'acme/embed-1', dimensions: 4 });
    expect(decide(tableWith(other)).columnDimensions).toBe(4);
    const legacy = new Map([
      [
        'docs',
        new Map<string, ExistingColumn>([
          [
            'body_embedding',
            { table: 'docs', name: 'body_embedding', comment: null, dimensions: 1536 },
          ],
        ]),
      ],
    ]);
    expect(decide(legacy)).toMatchObject({ label: 'missing', columnDimensions: 1536 });
    const unlengthed = new Map([
      [
        'docs',
        new Map<string, ExistingColumn>([
          [
            'body_embedding',
            { table: 'docs', name: 'body_embedding', comment: null, dimensions: 0 },
          ],
        ]),
      ],
    ]);
    expect(decide(unlengthed)).toMatchObject({ label: 'missing', columnDimensions: 0 });
    expect(decide(tableWith(null)).columnDimensions).toBeNull();
    expect(decide(tableWith(LABEL_1)).columnDimensions).toBeNull();
  });

  it('reads the Snowflake length of an unlabelled column, and only then', async () => {
    const calls: string[] = [];
    const sql: VectorColumnSql = {
      dialect: 'snowflake',
      async query(statement) {
        calls.push(statement.split(' ')[0]!);
        return statement.startsWith('DESCRIBE')
          ? [{ name: 'BODY_EMBEDDING', type: 'VECTOR(FLOAT, 1536)' }]
          : [{ TABLE_NAME: 'DOCS', COLUMN_NAME: 'BODY_EMBEDDING', COMMENT: null }];
      },
    };
    const plan = await planVectorColumns(
      new VectorLabelStore(sql),
      'analytics',
      request(),
      sameName
    );
    expect(plan.columns[0]).toMatchObject({ label: 'missing', columnDimensions: 1536 });
    expect(calls).toEqual(['SELECT', 'DESCRIBE']);
    calls.length = 0;
    await planVectorColumns(
      new VectorLabelStore({ ...sql, query: async (statement) => (calls.push(statement), []) }),
      'analytics',
      request(),
      sameName
    );
    expect(calls).toHaveLength(1);
  });

  it('reads the Snowflake length of a mismatched column instead of trusting its label', async () => {
    const stale = formatVectorColumnLabel({ model: 'acme/embed-2', dimensions: 3 });
    const sql: VectorColumnSql = {
      dialect: 'snowflake',
      async query(statement) {
        return statement.startsWith('DESCRIBE')
          ? [{ name: 'BODY_EMBEDDING', type: 'VECTOR(FLOAT, 4)' }]
          : [{ TABLE_NAME: 'DOCS', COLUMN_NAME: 'BODY_EMBEDDING', COMMENT: stale }];
      },
    };
    const plan = await planVectorColumns(
      new VectorLabelStore(sql),
      'analytics',
      request(),
      sameName
    );
    expect(plan.columns[0]).toMatchObject({ label: 'mismatch', columnDimensions: 4 });
  });

  it('names tables as the loader does', () => {
    const table = destinationTableNamer({
      tablePrefix: 'raw_',
      streamTables: { docs: 'Documents' },
    });
    expect(table('docs')).toBe('Documents');
    expect(table('notes')).toBe('raw_notes');
  });
});

const vectorColumn = (model = 'acme/embed-1', dimension = 3): SchemaColumn =>
  ({
    name: 'body_embedding',
    type: 'vector',
    dimension,
    embedded_from: { column: 'body', provider: 'acme', model },
  }) as SchemaColumn;

const planEntry = (overrides: Partial<VectorColumnPlanEntry> = {}): VectorColumnPlanEntry => ({
  stream: 'docs',
  table: 'docs',
  column: 'body_embedding',
  sourceColumn: 'body',
  model: 'acme/embed-1',
  dimensions: 3,
  label: 'written',
  foundLabel: null,
  requestedModel: null,
  foreignComment: false,
  columnDimensions: null,
  ...overrides,
});

const planOf = (...columns: VectorColumnPlanEntry[]): VectorColumnPlan => ({
  formatVersion: 1,
  columns,
});

/** A label store whose column holds `comment`. */
function storeWith(comment: string | null, dialect: VectorColumnDialect = 'postgres') {
  let current = comment;
  /** A table replacement that removes the column's comment. */
  const replaceTable = () => {
    current = null;
  };
  /** Another writer sets the column's comment. */
  const setComment = (value: string | null) => {
    current = value;
  };
  const writeLabel = vi.fn(
    async (_schema: string, _table: string, _column: string, label: VectorColumnLabel) => {
      current = formatVectorColumnLabel(label);
    }
  );
  const readColumns = vi.fn(async () => tableWith(current));
  return {
    store: { dialect, readColumns, writeLabel } as unknown as VectorLabelStore,
    readColumns,
    writeLabel,
    replaceTable,
    setComment,
  };
}

describe('VectorColumnGuard', () => {
  it.each(['written', 'adopted'] as const)('labels a %s column once', async (label) => {
    const { store, writeLabel, readColumns } = storeWith(null);
    const guard = new VectorColumnGuard(planOf(planEntry({ label })), store);
    guard.checkSchema('docs', [vectorColumn()]);
    await guard.labelColumns('analytics', 'docs');
    await guard.labelColumns('analytics', 'docs');
    expect(readColumns).toHaveBeenCalledTimes(1);
    expect(writeLabel).toHaveBeenCalledWith(
      'analytics',
      'docs',
      'body_embedding',
      expect.objectContaining({ model: 'acme/embed-1', dimensions: 3 })
    );
  });

  it('writes nothing for a matched column that keeps its label', async () => {
    const { store, writeLabel } = storeWith(LABEL_1);
    await new VectorColumnGuard(planOf(planEntry({ label: 'matched' })), store).labelColumns(
      'analytics',
      'docs'
    );
    expect(writeLabel).not.toHaveBeenCalled();
  });

  it('labels a matched column again after a full refresh dropped its label', async () => {
    const { store, writeLabel } = storeWith(null);
    await new VectorColumnGuard(planOf(planEntry({ label: 'matched' })), store).labelColumns(
      'analytics',
      'docs'
    );
    expect(writeLabel).toHaveBeenCalledTimes(1);
  });

  it.each(['mismatch', 'missing'] as const)(
    'reads and writes nothing for a %s column',
    async (label) => {
      const { store, writeLabel, readColumns } = storeWith(null);
      await new VectorColumnGuard(planOf(planEntry({ label })), store).labelColumns(
        'analytics',
        'docs'
      );
      expect(readColumns).not.toHaveBeenCalled();
      expect(writeLabel).not.toHaveBeenCalled();
    }
  );

  it('puts back the label of a mismatched column that lost it, and nothing else', async () => {
    const foundLabel = { model: 'acme/old', dimensions: 4 };
    const entry = planEntry({ label: 'mismatch', foundLabel, columnDimensions: 4 });
    const emptied = storeWith(null, 'snowflake');
    await new VectorColumnGuard(planOf(entry), emptied.store).labelColumns('ANALYTICS', 'docs');
    expect(emptied.writeLabel).toHaveBeenCalledWith(
      'ANALYTICS',
      'docs',
      'body_embedding',
      foundLabel
    );
    for (const comment of [formatVectorColumnLabel(foundLabel), 'notes written by people']) {
      const kept = storeWith(comment, 'snowflake');
      await new VectorColumnGuard(planOf(entry), kept.store).labelColumns('ANALYTICS', 'docs');
      expect(kept.writeLabel).not.toHaveBeenCalled();
    }
  });

  it('confirms each planned column once, after its table is prepared', async () => {
    const { store } = storeWith(null);
    const prepared: string[] = [];
    const guard = new VectorColumnGuard(
      planOf(
        planEntry(),
        planEntry({ column: 'title_embedding', label: 'missing' }),
        planEntry({ column: 'summary_embedding', label: 'mismatch' }),
        planEntry({ table: 'notes', stream: 'notes' })
      ),
      store,
      (entry) => prepared.push(`${entry.table}.${entry.column}`)
    );
    guard.checkSchema('docs', [
      vectorColumn(),
      { ...vectorColumn(), name: 'title_embedding' } as SchemaColumn,
      { ...vectorColumn(), name: 'summary_embedding' } as SchemaColumn,
    ]);
    expect(prepared).toEqual([]);
    await guard.labelColumns('analytics', 'docs');
    await guard.labelColumns('analytics', 'docs');
    expect(prepared).toEqual([
      'docs.body_embedding',
      'docs.title_embedding',
      'docs.summary_embedding',
    ]);
  });

  it('keeps a Postgres vector column without a declared length as it is', () => {
    const { store } = storeWith(null);
    const column = vectorColumn();
    new VectorColumnGuard(
      planOf(planEntry({ label: 'missing', columnDimensions: 0 })),
      store
    ).checkSchema('docs', [column]);
    expect(column).toMatchObject({ dimension: 0 });
    expect(mapPostgresType(column)).toBe('vector');
    expect(mapPostgresType(vectorColumn())).toBe('vector(3)');
  });

  it('stops before any row when another run labelled the column with another model', async () => {
    const other = formatVectorColumnLabel({ model: 'acme/embed-2', dimensions: 3 });
    const { store, writeLabel } = storeWith(other);
    await expect(
      new VectorColumnGuard(planOf(planEntry()), store).labelColumns('analytics', 'docs')
    ).rejects.toMatchObject({
      exitCode: 1,
      message: expect.stringContaining('another run changed it'),
    });
    expect(writeLabel).not.toHaveBeenCalled();
  });

  it.each(['written', 'adopted', 'matched'] as const)(
    'never overwrites a comment that appeared on a %s column, and stops before any row',
    async (label) => {
      const { store, writeLabel } = storeWith('notes written by people');
      await expect(
        new VectorColumnGuard(planOf(planEntry({ label })), store).labelColumns('analytics', 'docs')
      ).rejects.toMatchObject({
        exitCode: 1,
        message: expect.stringContaining("comment that Dogsled didn't write"),
      });
      expect(writeLabel).not.toHaveBeenCalled();
    }
  );

  it('refuses a SCHEMA that differs from the plan, or a vector column without an instruction', () => {
    const { store } = storeWith(null);
    const guard = new VectorColumnGuard(planOf(planEntry()), store);
    expect(() => guard.checkSchema('docs', [vectorColumn('acme/embed-2')])).toThrow(
      'carries model "acme/embed-2" with 3 dimensions, but its instruction names "acme/embed-1" with 3'
    );
    expect(() => guard.checkSchema('docs', [vectorColumn('acme/embed-1', 4)])).toThrow(
      'with 4 dimensions'
    );
    expect(() => guard.checkSchema('other', [vectorColumn()])).toThrow('has no host instruction');
  });

  it('keeps the label in the BigQuery load schema of a column that takes vectors', () => {
    const { store } = storeWith(null, 'bigquery');
    const column = vectorColumn();
    const skipped = { ...vectorColumn(), name: 'title_embedding' } as SchemaColumn;
    new VectorColumnGuard(
      planOf(planEntry(), planEntry({ column: 'title_embedding', label: 'missing' })),
      store
    ).checkSchema('docs', [column, skipped]);
    expect(buildBigQuerySchemaField(column)).toEqual({
      name: 'body_embedding',
      type: 'FLOAT64',
      mode: 'REPEATED',
      description: LABEL_1,
    });
    expect(buildBigQuerySchemaField(skipped)).not.toHaveProperty('description');
    expect(buildBigQuerySchemaField(vectorColumn())).not.toHaveProperty('description');
  });

  it('keeps the length and the BigQuery label of a column that takes no vectors', () => {
    const { store } = storeWith(null, 'bigquery');
    const mismatched = vectorColumn();
    const unlabelled = { ...vectorColumn(), name: 'title_embedding' } as SchemaColumn;
    const unknown = { ...vectorColumn(), name: 'summary_embedding' } as SchemaColumn;
    new VectorColumnGuard(
      planOf(
        planEntry({
          label: 'mismatch',
          foundLabel: { model: 'acme/old', dimensions: 4 },
          columnDimensions: 4,
        }),
        planEntry({ column: 'title_embedding', label: 'missing', columnDimensions: 1536 }),
        planEntry({ column: 'summary_embedding', label: 'missing' })
      ),
      store
    ).checkSchema('docs', [mismatched, unlabelled, unknown]);
    expect(mismatched).toMatchObject({ dimension: 4 });
    expect(unlabelled).toMatchObject({ dimension: 1536 });
    expect(unknown).toMatchObject({ dimension: 3 });
    expect(buildBigQuerySchemaField(mismatched)).toMatchObject({
      description: 'dogsled-embed v1: model=acme/old, dims=4',
    });
    expect(buildBigQuerySchemaField(unlabelled)).not.toHaveProperty('description');
  });

  it('reads Snowflake labels before a table change and stops on another model', async () => {
    const other = formatVectorColumnLabel({ model: 'acme/embed-2', dimensions: 3 });
    const snowflake = storeWith(other, 'snowflake');
    const guard = new VectorColumnGuard(planOf(planEntry()), snowflake.store);
    guard.checkSchema('docs', [vectorColumn()]);
    await expect(guard.checkBeforeTableChange('analytics', 'docs')).rejects.toMatchObject({
      exitCode: 1,
      message: expect.stringContaining('another run changed it'),
    });
    const postgres = storeWith(other);
    const pgGuard = new VectorColumnGuard(planOf(planEntry()), postgres.store);
    pgGuard.checkSchema('docs', [vectorColumn()]);
    await pgGuard.checkBeforeTableChange('analytics', 'docs');
    expect(postgres.readColumns).not.toHaveBeenCalled();
  });

  it('reads a Snowflake label table once before a change to a table it already checked', async () => {
    const { store, readColumns } = storeWith(LABEL_1, 'snowflake');
    const guard = new VectorColumnGuard(planOf(planEntry()), store);
    guard.checkSchema('docs', [vectorColumn()]);
    await guard.checkBeforeTableChange('analytics', 'docs');
    await guard.labelColumns('analytics', 'docs');
    guard.checkSchema('docs', [vectorColumn()]);
    await guard.checkBeforeTableChange('analytics', 'docs');
    expect(readColumns).toHaveBeenCalledTimes(2);
  });

  it('reads a Snowflake table again under the same SCHEMA only when a full refresh can replace it', async () => {
    const { store, readColumns } = storeWith(null, 'snowflake');
    const guard = new VectorColumnGuard(planOf(planEntry()), store);
    const prepare = async (options: EnsureTableOptions) => {
      guard.checkSchema('docs', [vectorColumn()]);
      await guard.checkBeforeTableChange('analytics', 'docs', options);
      await guard.labelColumns('analytics', 'docs');
    };
    // Read before the change, read to label, read back after the write.
    await prepare({ loadStrategy: 'append' });
    expect(readColumns).toHaveBeenCalledTimes(3);
    await prepare({ loadStrategy: 'full_refresh', schemaBehavior: 'strict' });
    expect(readColumns).toHaveBeenCalledTimes(3);
    await prepare({ loadStrategy: 'full_refresh' });
    expect(readColumns).toHaveBeenCalledTimes(5);
  });

  it('stops when a PostgreSQL label write meets a label another run wrote', async () => {
    const { store } = storeWith(null);
    vi.mocked(store.writeLabel).mockRejectedValueOnce(new VectorLabelConflictError());
    await expect(
      new VectorColumnGuard(planOf(planEntry()), store).labelColumns('analytics', 'docs')
    ).rejects.toMatchObject({
      exitCode: 1,
      message: expect.stringContaining('another run changed it'),
    });
  });

  it.each(['snowflake', 'bigquery'] as const)(
    'reads a %s label back after writing it and before the state save',
    async (dialect) => {
      const other = formatVectorColumnLabel({ model: 'acme/embed-2', dimensions: 3 });
      const raced = storeWith(null, dialect);
      // Another run writes its label right after this one.
      raced.writeLabel.mockImplementationOnce(async () => raced.setComment(other));
      await expect(
        new VectorColumnGuard(planOf(planEntry()), raced.store).labelColumns('analytics', 'docs')
      ).rejects.toThrow('Nothing from this SCHEMA on was loaded into this table');

      const later = storeWith(null, dialect);
      const guard = new VectorColumnGuard(planOf(planEntry()), later.store);
      await guard.labelColumns('analytics', 'docs');
      expect(later.readColumns).toHaveBeenCalledTimes(2);
      await guard.checkBeforeState('analytics', 'docs');
      later.setComment(other);
      await guard.checkBeforeState('analytics', 'docs');
      expect(later.readColumns).toHaveBeenCalledTimes(3);

      const lost = storeWith(null, dialect);
      const lostGuard = new VectorColumnGuard(planOf(planEntry()), lost.store);
      await lostGuard.labelColumns('analytics', 'docs');
      lost.setComment(other);
      await expect(lostGuard.checkBeforeState('analytics', 'docs')).rejects.toThrow(
        'saved no state'
      );
    }
  );

  it('reads a BigQuery label back before the first load into its table, and only there', async () => {
    const other = formatVectorColumnLabel({ model: 'acme/embed-2', dimensions: 3 });
    const bigquery = storeWith(null, 'bigquery');
    const guard = new VectorColumnGuard(planOf(planEntry()), bigquery.store);
    await guard.labelColumns('analytics', 'docs');
    bigquery.setComment(other);
    await expect(guard.checkBeforeLoad('analytics', 'docs')).rejects.toThrow(
      'Nothing from this SCHEMA on was loaded into this table'
    );
    const snowflake = storeWith(null, 'snowflake');
    const sfGuard = new VectorColumnGuard(planOf(planEntry()), snowflake.store);
    await sfGuard.labelColumns('analytics', 'docs');
    await sfGuard.checkBeforeLoad('analytics', 'docs');
    expect(snowflake.readColumns).toHaveBeenCalledTimes(2);
    expect(sfGuard.tablesToCheck()).toEqual(['docs']);
  });

  it('reads a BigQuery label back before the first load even after a state save read it', async () => {
    const other = formatVectorColumnLabel({ model: 'acme/embed-2', dimensions: 3 });
    const { store, setComment } = storeWith(null, 'bigquery');
    const guard = new VectorColumnGuard(planOf(planEntry()), store);
    await guard.labelColumns('analytics', 'docs');
    // A STATE of another stream reads the labels while the table has no rows yet.
    await guard.checkBeforeState('analytics', 'docs');
    setComment(other);
    await expect(guard.checkBeforeLoad('analytics', 'docs')).rejects.toThrow(
      'Nothing from this SCHEMA on was loaded into this table'
    );
  });

  it('reads nothing more on PostgreSQL after a label write or before a state save', async () => {
    const { store, readColumns } = storeWith(null);
    const guard = new VectorColumnGuard(planOf(planEntry()), store);
    await guard.labelColumns('analytics', 'docs');
    await guard.checkBeforeState('analytics', 'docs');
    expect(readColumns).toHaveBeenCalledTimes(1);
  });

  it('checks the labels again after a SCHEMA with other columns', async () => {
    const { store, readColumns, writeLabel, replaceTable } = storeWith(null);
    const guard = new VectorColumnGuard(planOf(planEntry()), store);
    guard.checkSchema('docs', [vectorColumn()]);
    await guard.labelColumns('analytics', 'docs');
    guard.checkSchema('docs', [vectorColumn()]);
    await guard.labelColumns('analytics', 'docs');
    expect(readColumns).toHaveBeenCalledTimes(1);
    guard.checkSchema('docs', [vectorColumn(), { name: 'title', type: 'string' } as SchemaColumn]);
    replaceTable();
    await guard.labelColumns('analytics', 'docs');
    expect(readColumns).toHaveBeenCalledTimes(2);
    expect(writeLabel).toHaveBeenCalledTimes(2);
  });
});

const config = {
  dest: 'postgres',
  host: '127.0.0.1',
  port: 5432,
  database: 'warehouse',
  schema: 'analytics',
  username: 'loader',
  password: 'synthetic-password',
  ssl: false,
  bufferSize: 1_000,
  logFormat: 'text',
} as DatabaseDestConfig;

function destination(reply?: Reply, dialect: VectorColumnDialect = 'postgres') {
  const fake = fakeSql(dialect, reply);
  const order: string[] = [];
  const vectorColumnSql = vi.fn(() => fake.sql);
  const dest = {
    async initialize() {
      order.push('initialize');
    },
    async ensureTable() {
      order.push('ensureTable');
    },
    async loadAndFinalize() {
      order.push('load');
      return { rowsAffected: 1 };
    },
    async deleteRows() {},
    async close() {},
    getTruncatedTables: () => new Set(),
    setTruncatedTables() {},
    vectorColumnSql,
  } as unknown as DatabaseDestination;
  return { dest, fake, order, vectorColumnSql };
}

const schemaLine = (model: string, loadStrategy = 'append') =>
  `${JSON.stringify({
    _v: 1,
    type: 'SCHEMA',
    stream: 'docs',
    schema: { columns: [{ name: 'body', type: 'string' }, vectorColumn(model)] },
    key_properties: [],
    load_strategy: loadStrategy,
  })}\n`;

describe('load run with and without a vector plan', () => {
  it('reads and writes no label without a plan', async () => {
    const { dest, vectorColumnSql, order } = destination();
    await runDatabaseLoader(config, {
      createDatabaseDestination: () => dest,
      input: Readable.from([schemaLine('acme/embed-1')]),
      stdout: new BufferingWritable(),
      stderr: new BufferingWritable(),
    });
    expect(vectorColumnSql).not.toHaveBeenCalled();
    expect(order).toEqual(['initialize', 'ensureTable']);
  });

  it('checks that the destination can hold vectors before the first table, only with a plan', async () => {
    const run = async (vectorPlan?: VectorColumnPlan) => {
      const { dest, order } = destination((sql) => {
        order.push(sql.split(' ')[0]!);
        return sql.startsWith('SELECT')
          ? [{ table_name: 'docs', column_name: 'body_embedding', comment: null }]
          : [];
      });
      (dest as { ensureVectorSupport?: () => Promise<void> }).ensureVectorSupport = async () => {
        order.push('ensureVectorSupport');
      };
      await runDatabaseLoader(config, {
        createDatabaseDestination: () => dest,
        input: Readable.from([schemaLine('acme/embed-1')]),
        stdout: new BufferingWritable(),
        stderr: new BufferingWritable(),
        ...(vectorPlan ? { vectorPlan } : {}),
      });
      return order;
    };
    expect(await run()).toEqual(['initialize', 'ensureTable']);
    expect(await run(planOf(planEntry()))).toEqual([
      'initialize',
      'ensureVectorSupport',
      'ensureTable',
      'SELECT',
      'SET',
    ]);
  });

  it('labels a new column after its table is prepared', async () => {
    const { dest, fake, order } = destination((sql) => {
      order.push(sql.split(' ')[0]!);
      return sql.startsWith('SELECT')
        ? [{ table_name: 'docs', column_name: 'body_embedding', comment: null }]
        : [];
    });
    await runDatabaseLoader(config, {
      createDatabaseDestination: () => dest,
      input: Readable.from([schemaLine('acme/embed-1')]),
      stdout: new BufferingWritable(),
      stderr: new BufferingWritable(),
      vectorPlan: planOf(planEntry()),
    });
    expect(order).toEqual(['initialize', 'ensureTable', 'SELECT', 'SET']);
    expect(fake.calls[1]!.sql).toContain(
      `COMMENT ON COLUMN "analytics"."docs"."body_embedding" IS E'${LABEL_1}'`
    );
  });

  it("keeps a moving column's working column when the stream's own strategy beats the run's full refresh", async () => {
    const LABEL_2 = formatVectorColumnLabel({ model: 'acme/embed-2', dimensions: 4 });
    const { dest, fake } = destination((sql) =>
      sql.startsWith('SELECT c.relname')
        ? [
            {
              table_name: 'docs',
              column_name: 'body_embedding',
              comment: LABEL_1,
              data_type: 'vector(3)',
            },
            {
              table_name: 'docs',
              column_name: 'body_embedding__next',
              comment: LABEL_2,
              data_type: 'vector(4)',
            },
          ]
        : []
    );
    const overridden = {
      ...config,
      loadStrategy: 'full_refresh',
      streamLoadStrategies: { docs: 'merge' },
    } as DatabaseDestConfig;
    const plan = await planVectorColumns(
      new VectorLabelStore(fake.sql),
      'analytics',
      {
        formatVersion: 1,
        columns: [{ stream: 'docs', column: 'body_embedding', sourceColumn: 'body' }],
        instructions: [
          {
            table: 'docs',
            column: 'body_embedding',
            model: 'acme/embed-1',
            dimensions: 3,
            move: { model: 'acme/embed-2', dimensions: 4, path: 'fill' },
          },
        ],
        requestedModel: null,
      },
      destinationTableNamer(overridden),
      destinationStrategies(overridden)
    );
    const stderr = new BufferingWritable();
    await runDatabaseLoader(overridden, {
      createDatabaseDestination: () => dest,
      input: Readable.from([
        `${JSON.stringify({
          _v: 1,
          type: 'SCHEMA',
          stream: 'docs',
          schema: {
            columns: [
              { name: 'id', type: 'integer' },
              { name: 'body', type: 'string' },
              vectorColumn(),
              { ...vectorColumn('acme/embed-2', 4), name: 'body_embedding__next' },
            ],
          },
          key_properties: ['id'],
          load_strategy: 'append',
        })}\n`,
      ]),
      stdout: new BufferingWritable(),
      stderr,
      vectorPlan: plan,
    });
    expect(fake.calls.some((call) => call.sql.includes('DROP COLUMN'))).toBe(false);
    const prepared = stderr
      .toString()
      .split('\n')
      .filter((line) => line.includes('embedding.vector_column_prepared'))
      .map((line) => (JSON.parse(line) as { attributes: Record<string, unknown> }).attributes);
    expect(prepared[0]).toMatchObject({
      column: 'body_embedding',
      move: { kind: 'fill', phase: 'filling', needsFullRefresh: true },
    });
  });

  it('refuses a move on a table with an ownership marker before any change, and loads it without one', async () => {
    const owned = {
      ...config,
      streamTableOwnershipMarkers: { docs: 'synthetic-owner' },
    } as DatabaseDestConfig;
    // A working column for another target, which a move drops before the table is prepared.
    const LABEL_3 = formatVectorColumnLabel({ model: 'acme/embed-3', dimensions: 5 });
    const run = async (move: boolean) => {
      const { dest, fake, order } = destination((sql) =>
        sql.startsWith('SELECT c.relname')
          ? [
              { table_name: 'docs', column_name: 'body_embedding', comment: LABEL_1 },
              ...(move
                ? [{ table_name: 'docs', column_name: 'body_embedding__next', comment: LABEL_3 }]
                : []),
            ]
          : []
      );
      const plan = await planVectorColumns(
        new VectorLabelStore(fake.sql),
        'analytics',
        {
          formatVersion: 1,
          columns: [{ stream: 'docs', column: 'body_embedding', sourceColumn: 'body' }],
          instructions: [
            {
              table: 'docs',
              column: 'body_embedding',
              model: 'acme/embed-1',
              dimensions: 3,
              ...(move ? { move: { model: 'acme/embed-2', dimensions: 4, path: 'fill' } } : {}),
            },
          ],
          requestedModel: null,
        },
        destinationTableNamer(owned),
        destinationStrategies(owned)
      );
      const columns = [
        { name: 'id', type: 'integer' },
        { name: 'body', type: 'string' },
        vectorColumn(),
        ...(move ? [{ ...vectorColumn('acme/embed-2', 4), name: 'body_embedding__next' }] : []),
      ];
      const error: unknown = await runDatabaseLoader(owned, {
        createDatabaseDestination: () => dest,
        input: Readable.from([
          `${JSON.stringify({
            _v: 1,
            type: 'SCHEMA',
            stream: 'docs',
            schema: { columns },
            key_properties: ['id'],
            load_strategy: 'append',
          })}\n`,
        ]),
        stdout: new BufferingWritable(),
        stderr: new BufferingWritable(),
        vectorPlan: plan,
      }).then(
        () => null,
        (thrown: unknown) => thrown
      );
      const changes = fake.calls.filter((call) => !call.sql.startsWith('SELECT'));
      return { error, changes, order };
    };

    const refused = await run(true);
    expect(refused.changes).toEqual([]);
    expect(refused.error).toMatchObject({ exitCode: 2 });
    expect((refused.error as Error).message).toContain(
      "moves aren't supported yet on a table with an ownership marker"
    );
    expect(refused.order).not.toContain('ensureTable');

    // Without a move, the same table loads as before.
    const loaded = await run(false);
    expect(loaded.error).toBeNull();
    expect(loaded.order).toContain('ensureTable');
  });

  it('reports a guard refusal as a stream failure without connection advice', async () => {
    const { dest } = destination();
    const error: unknown = await runDatabaseLoader(config, {
      createDatabaseDestination: () => dest,
      input: Readable.from([schemaLine('acme/embed-2')]),
      stdout: new BufferingWritable(),
      stderr: new BufferingWritable(),
      vectorPlan: planOf(planEntry()),
    }).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ exitCode: 2 });
    expect((error as Error).message).toMatch(
      /^Failed to load stream "docs" to postgres: Vector column "body_embedding" .* so nothing from this SCHEMA on was loaded into this table\.$/
    );
  });

  it("stops at a later SCHEMA that finds another run's label, and says that nothing from that SCHEMA on was loaded", async () => {
    const other = formatVectorColumnLabel({ model: 'acme/embed-2', dimensions: 3 });
    let comment: string | null = null;
    const { dest, order } = destination((sql) => {
      if (sql.includes('COMMENT ON COLUMN')) comment = LABEL_1;
      return sql.startsWith('SELECT')
        ? [{ table_name: 'docs', column_name: 'body_embedding', comment }]
        : [];
    });
    dest.loadAndFinalize = async () => {
      order.push('load');
      // Another run labels the column with another model once this run's first rows are in.
      comment = other;
      return { rowsAffected: 1 };
    };
    const message = (value: Record<string, unknown>) => `${JSON.stringify({ _v: 1, ...value })}\n`;
    const error: unknown = await runDatabaseLoader(config, {
      createDatabaseDestination: () => dest,
      input: Readable.from([
        schemaLine('acme/embed-1'),
        message({
          type: 'RECORD',
          stream: 'docs',
          record: { body: 'a', body_embedding: [0.1, 0.2, 0.3] },
          time_extracted: '2026-12-01T00:00:00.000Z',
        }),
        // Other columns, so the load reads the labels again.
        message({
          type: 'SCHEMA',
          stream: 'docs',
          schema: {
            columns: [
              { name: 'body', type: 'string' },
              vectorColumn(),
              { name: 'title', type: 'string' },
            ],
          },
          key_properties: [],
          load_strategy: 'append',
        }),
      ]),
      stdout: new BufferingWritable(),
      stderr: new BufferingWritable(),
      vectorPlan: planOf(planEntry()),
    }).catch((thrown: unknown) => thrown);
    expect(order).toEqual(['initialize', 'ensureTable', 'load', 'ensureTable']);
    expect(error).toMatchObject({ exitCode: 1 });
    expect((error as Error).message).toMatch(
      /another run changed it\. Nothing from this SCHEMA on was loaded into this table; run the pipeline again\.$/
    );
    expect((error as Error).message).not.toContain('Nothing was loaded into this table');
  });

  it('reads Snowflake labels before the table changes, and again before the state save', async () => {
    const order: string[] = [];
    const { dest } = destination((sql) => {
      order.push(sql.split(' ')[0]!);
      return sql.startsWith('SELECT')
        ? [
            {
              TABLE_NAME: 'DOCS',
              COLUMN_NAME: 'BODY_EMBEDDING',
              COMMENT: order.includes('COMMENT') ? LABEL_1 : null,
            },
          ]
        : [];
    }, 'snowflake');
    const ensureTable = dest.ensureTable.bind(dest);
    dest.ensureTable = async (...args) => {
      order.push('ensureTable');
      return ensureTable(...args);
    };
    const state = `${JSON.stringify({ _v: 1, type: 'STATE', stream: 'docs', value: { record_count: 0 } })}\n`;
    await runDatabaseLoader(
      { ...config, dest: 'snowflake', targetSchema: 'analytics' } as DatabaseDestConfig,
      {
        createDatabaseDestination: () => dest,
        input: Readable.from([schemaLine('acme/embed-1'), state]),
        stdout: new BufferingWritable(),
        stderr: new BufferingWritable(),
        vectorPlan: planOf(planEntry()),
      }
    );
    expect(order).toEqual(['SELECT', 'ensureTable', 'SELECT', 'COMMENT', 'SELECT', 'SELECT']);
  });

  it.each([
    ['at the STATE of a document resource, whose chunks have their own table', true],
    ['at the end of input, for a stream without a STATE', false],
  ])('reads Snowflake labels back %s', async (_case, withState) => {
    const other = formatVectorColumnLabel({ model: 'acme/embed-2', dimensions: 3 });
    let comment: string | null = null;
    const { dest } = destination((sql) => {
      if (sql.startsWith('COMMENT')) comment = LABEL_1;
      if (!sql.startsWith('SELECT')) return [];
      const read = comment;
      // Another run labels the column right after this run read its own label back.
      if (comment === LABEL_1) comment = other;
      return [{ TABLE_NAME: 'DOCS__CHUNKS', COLUMN_NAME: 'BODY_EMBEDDING', COMMENT: read }];
    }, 'snowflake');
    const chunks = `${JSON.stringify({
      _v: 1,
      type: 'SCHEMA',
      stream: 'docs__chunks',
      schema: { columns: [{ name: 'body', type: 'string' }, vectorColumn()] },
      key_properties: [],
      load_strategy: 'append',
    })}\n`;
    const state = `${JSON.stringify({ _v: 1, type: 'STATE', stream: 'docs', value: { record_count: 0 } })}\n`;
    const stdout = new BufferingWritable();
    const error: unknown = await runDatabaseLoader(
      { ...config, dest: 'snowflake', targetSchema: 'analytics' } as DatabaseDestConfig,
      {
        createDatabaseDestination: () => dest,
        input: Readable.from(withState ? [chunks, state] : [chunks]),
        stdout,
        stderr: new BufferingWritable(),
        vectorPlan: planOf(planEntry({ stream: 'docs__chunks', table: 'docs__chunks' })),
      }
    ).catch((thrown: unknown) => thrown);
    expect((error as Error).message).toMatch(
      /^Failed to load stream "docs__chunks" to snowflake: .*acme\/embed-2.*saved no state/
    );
    expect(stdout.toString()).not.toContain('STATE');
  });

  it('labels a Snowflake column again when a full refresh replaced its table under the same SCHEMA', async () => {
    let comment: string | null = null;
    const { dest, fake } = destination((sql) => {
      if (sql.startsWith('COMMENT')) comment = LABEL_1;
      return sql.startsWith('SELECT')
        ? [{ TABLE_NAME: 'DOCS', COLUMN_NAME: 'BODY_EMBEDDING', COMMENT: comment }]
        : [];
    }, 'snowflake');
    dest.ensureTable = async (_schema, _table, _columns, options) => {
      // The table has a column the SCHEMA doesn't, so a full refresh replaces it.
      if (options?.loadStrategy === 'full_refresh') comment = null;
    };
    await runDatabaseLoader(
      { ...config, dest: 'snowflake', targetSchema: 'analytics' } as DatabaseDestConfig,
      {
        createDatabaseDestination: () => dest,
        input: Readable.from([
          schemaLine('acme/embed-1'),
          schemaLine('acme/embed-1', 'full_refresh'),
        ]),
        stdout: new BufferingWritable(),
        stderr: new BufferingWritable(),
        vectorPlan: planOf(planEntry()),
      }
    );
    expect(fake.calls.filter((call) => call.sql.startsWith('COMMENT'))).toHaveLength(2);
    expect(comment).toBe(LABEL_1);
  });

  it('reads a BigQuery label back before it deletes the old rows of a replaced slice', async () => {
    const other = formatVectorColumnLabel({ model: 'acme/embed-2', dimensions: 3 });
    let comment: string | null = null;
    const { dest, order } = destination((sql) => {
      if (sql.startsWith('ALTER')) comment = LABEL_1;
      if (!sql.startsWith('SELECT')) return [];
      const read = comment;
      // Another run labels the column right after this run read its own label back.
      if (comment === LABEL_1) comment = other;
      return [{ table_name: 'docs', column_name: 'body_embedding', comment: read }];
    }, 'bigquery');
    dest.deleteRows = async () => {
      order.push('deleteRows');
    };
    const message = (value: Record<string, unknown>) => `${JSON.stringify({ _v: 1, ...value })}\n`;
    const error: unknown = await runDatabaseLoader(
      {
        dest: 'bigquery',
        projectId: 'demo',
        datasetId: 'analytics',
        location: 'US',
        bufferSize: 1_000,
        logFormat: 'text',
      } as unknown as DatabaseDestConfig,
      {
        createDatabaseDestination: () => dest,
        input: Readable.from([
          schemaLine('acme/embed-1'),
          message({ type: 'REPLACE', stream: 'docs', key: 'body', values: ['a'] }),
          message({
            type: 'RECORD',
            stream: 'docs',
            record: { body: 'a', body_embedding: [0.1, 0.2, 0.3] },
            time_extracted: '2026-12-01T00:00:00.000Z',
          }),
          message({ type: 'STATE', stream: 'docs', value: { record_count: 1 } }),
        ]),
        stdout: new BufferingWritable(),
        stderr: new BufferingWritable(),
        vectorPlan: planOf(planEntry()),
      }
    ).catch((thrown: unknown) => thrown);
    expect((error as Error).message).toContain(
      'Nothing from this SCHEMA on was loaded into this table'
    );
    expect(order).not.toContain('deleteRows');
    expect(order).not.toContain('load');
  });

  it('finishes a running load but starts no queued one when a label check fails', async () => {
    const other = formatVectorColumnLabel({ model: 'acme/embed-2', dimensions: 3 });
    let markLoadStarted!: () => void;
    const loadStarted = new Promise<void>((resolve) => (markLoadStarted = resolve));
    let releaseLoad!: () => void;
    const loadReleased = new Promise<void>((resolve) => (releaseLoad = resolve));
    let comment: string | null = null;
    const { dest, order } = destination((sql) => {
      if (sql.startsWith('COMMENT')) comment = LABEL_1;
      if (!sql.startsWith('SELECT')) return [];
      const read = comment;
      if (comment === LABEL_1) comment = other;
      // The read at the STATE finds the other label. The run reaches its failure handler
      // without waiting on I/O, so the held load goes on only after the handler has started.
      else if (read === other) setImmediate(releaseLoad);
      return [{ TABLE_NAME: 'DOCS', COLUMN_NAME: 'BODY_EMBEDDING', COMMENT: read }];
    }, 'snowflake');
    dest.deleteRows = async (_schema, table) => {
      order.push(`deleted ${table}`);
    };
    let loads = 0;
    dest.loadAndFinalize = async (_schema, table) => {
      loads += 1;
      markLoadStarted();
      await loadReleased;
      order.push(`loaded ${table}`);
      return { rowsAffected: 1 };
    };
    dest.close = async () => {
      order.push('close');
    };
    const message = (value: Record<string, unknown>) => `${JSON.stringify({ _v: 1, ...value })}\n`;
    const record = (note: string) =>
      message({
        type: 'RECORD',
        stream: 'side',
        record: { note },
        time_extracted: '2026-12-01T00:00:00.000Z',
      });
    const error: unknown = await runDatabaseLoader(
      {
        ...config,
        dest: 'snowflake',
        targetSchema: 'analytics',
        bufferSize: 1,
      } as DatabaseDestConfig,
      {
        createDatabaseDestination: () => dest,
        input: Readable.from(
          (async function* () {
            yield schemaLine('acme/embed-1');
            yield message({
              type: 'SCHEMA',
              stream: 'side',
              schema: { columns: [{ name: 'note', type: 'string' }] },
              key_properties: [],
              load_strategy: 'append',
            });
            yield message({ type: 'REPLACE', stream: 'side', key: 'note', values: ['a'] });
            yield record('a');
            yield record('b');
            yield record('c');
            // The STATE comes once the first delete and its load are running, with two more
            // loads waiting in the queue.
            await loadStarted;
            yield message({ type: 'STATE', stream: 'docs', value: { record_count: 0 } });
          })()
        ),
        stdout: new BufferingWritable(),
        stderr: new BufferingWritable(),
        vectorPlan: planOf(planEntry()),
      }
    ).catch((thrown: unknown) => thrown);
    expect((error as Error).message).toContain('saved no state');
    expect(loads).toBe(1);
    expect(order.filter((step) => step.endsWith(' side'))).toEqual(['deleted side', 'loaded side']);
    expect(order.indexOf('loaded side')).toBeLessThan(order.indexOf('close'));
  });

  it('refuses a plan together with staged mode', async () => {
    const { dest } = destination();
    await expect(
      runDatabaseLoader(config, {
        createDatabaseDestination: () => dest,
        input: Readable.from([]),
        stdout: new BufferingWritable(),
        stderr: new BufferingWritable(),
        vectorPlan: planOf(planEntry()),
        staged: { dir: '/nonexistent', attempt: 'a1', diskReserveBytes: 0 },
      })
    ).rejects.toThrow('Vector column labels do not support staged mode.');
  });
});

describe('load vector-labels', () => {
  it('prints the plan as one JSON line and writes nothing', async () => {
    const { dest, fake } = destination(() => [
      { table_name: 'docs', column_name: 'body_embedding', comment: LABEL_1 },
    ]);
    const stdout = new BufferingWritable();
    const plan = await runVectorLabels(config, request(), {
      createDatabaseDestination: () => dest,
      stdout,
      stderr: new BufferingWritable(),
    });
    expect(plan.columns[0]).toMatchObject({ label: 'matched' });
    expect(stdout.chunks.join('')).toBe(`${JSON.stringify(plan)}\n`);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.sql.startsWith('SELECT')).toBe(true);
  });

  it('refuses a plan that needs a Databricks column change, before it prints anything', async () => {
    const databricks = {
      ...config,
      dest: 'databricks',
      catalog: 'main',
      loadStrategy: 'full_refresh',
    } as unknown as DatabaseDestConfig;
    const { dest, vectorColumnSql, fake } = destination(
      () => [{ table_name: 'docs', column_name: 'body_embedding', comment: 'kennel notes' }],
      'databricks'
    );
    vectorColumnSql.mockReturnValue({ ...fake.sql, catalog: 'main' });
    const stdout = new BufferingWritable();
    await expect(
      runVectorLabels(
        databricks,
        request({
          instructions: [
            {
              table: 'docs',
              column: 'body_embedding',
              model: 'acme/embed-1',
              dimensions: 3,
            },
          ],
        }),
        { createDatabaseDestination: () => dest, stdout, stderr: new BufferingWritable() }
      )
    ).rejects.toMatchObject({
      exitCode: 1,
      message: expect.stringMatching(/column mapping.*Nothing was changed/s),
    });
    expect(stdout.chunks).toEqual([]);
  });

  it('refuses a destination that keeps no labels', async () => {
    await expect(
      runVectorLabels({ ...config, dest: 'duckdb' } as unknown as DatabaseDestConfig, request())
    ).rejects.toThrow(
      'Vector column labels need a snowflake, bigquery, postgres, clickhouse, databricks destination'
    );
  });
});
