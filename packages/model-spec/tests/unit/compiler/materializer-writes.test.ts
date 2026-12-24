import { describe, expect, it } from 'vitest';

import { materializeSql, materializeStatements } from '../../../src/compiler/materializer.js';
import {
  buildFqNameWithDatabase,
  createSchemaIfNotExistsStatement,
  SUPPORTED_DIALECTS,
  type SupportedDialect,
} from '../../../src/compiler/dialect.js';
import {
  ambiguousNamespaceReason,
  formatRelationName,
  knownWrites,
  resolveRelationName,
  schemaCreateTarget,
  withinIdentifierLimits,
} from '../../../src/compiler/write-targets.js';
import { CommandError } from '../../../src/errors.js';
import { declaredWrites, relationParts, writesInSql } from '../../support/sql-write-oracle.js';

import type { ResolvedTransformSpec } from '../../../src/compiler/parser.js';

const SELECT_SQL = 'SELECT id AS id, name AS name\nFROM raw.users';

function makeSpec(overrides: Partial<ResolvedTransformSpec> = {}): ResolvedTransformSpec {
  return {
    name: 'Orders',
    description: 'Test model.',
    grain: 'id',
    trustTier: 'bronze',
    sourceRef: 'db.users',
    source: { fqTableName: 'RAW.USERS' },
    joins: [],
    columns: [
      { name: 'id', expr: 'id' },
      { name: 'name', expr: 'name' },
    ],
    materialization: 'view',
    ...overrides,
  };
}

const CASES: Array<{ label: string; spec: ResolvedTransformSpec; isFirstRun: boolean }> = [
  { label: 'view', spec: makeSpec({ materialization: 'view' }), isFirstRun: false },
  { label: 'table', spec: makeSpec({ materialization: 'table' }), isFirstRun: false },
  ...(['merge', 'delete_insert', 'append'] as const).flatMap((strategy) =>
    [true, false].map((isFirstRun) => ({
      label: `incremental ${strategy}${isFirstRun ? ' first run' : ''}`,
      spec: makeSpec({
        materialization: 'incremental',
        materializationConfig: { strategy, unique_key: 'id' },
      }),
      isFirstRun,
    }))
  ),
  ...[true, false].map((isFirstRun) => ({
    label: `snapshot${isFirstRun ? ' first run' : ''}`,
    spec: makeSpec({ materialization: 'snapshot', materializationConfig: { unique_key: 'id' } }),
    isFirstRun,
  })),
  {
    label: 'materialized_view',
    spec: makeSpec({ materialization: 'materialized_view' }),
    isFirstRun: false,
  },
  {
    label: 'dynamic_table',
    spec: makeSpec({
      materialization: 'dynamic_table',
      materializationConfig: { warehouse: 'WH' },
    }),
    isFirstRun: false,
  },
];

/** Combinations the materializer refuses; every other one must generate SQL. */
const UNSUPPORTED = new Set([
  ...[
    'bigquery',
    'postgres',
    'databricks',
    'mysql',
    'duckdb',
    'clickhouse',
    'pgvector',
    'redshift',
  ].map((dialect) => `${dialect} dynamic_table`),
  'mysql materialized_view',
  'duckdb materialized_view',
  'clickhouse materialized_view',
  'clickhouse snapshot first run',
]);

const TARGETS: Array<{ schema: string; database?: string }> = [
  { schema: 'Draft_1' },
  { schema: 'Draft_1', database: 'Draft_Db' },
];

describe('materializeStatements', () => {
  for (const dialect of SUPPORTED_DIALECTS) {
    describe(dialect, () => {
      for (const { label, spec, isFirstRun } of CASES) {
        for (const target of TARGETS) {
          const where = target.database ? ' with a database' : '';
          it(`${label}${where}: declares exactly the writes its SQL makes`, () => {
            const generate = () =>
              materializeStatements(
                SELECT_SQL,
                spec,
                target.schema,
                dialect,
                { isFirstRun },
                target.database
              );
            if (UNSUPPORTED.has(`${dialect} ${label}`)) {
              expect(generate).toThrow(CommandError);
              return;
            }
            const statements = generate();
            expect(statements.length).toBeGreaterThan(0);
            const namespace = relationParts(
              buildFqNameWithDatabase(target.schema, spec.name, dialect, target.database),
              dialect
            ).slice(0, -1);
            for (const statement of statements) {
              const written = writesInSql(statement.sql, dialect);
              expect(declaredWrites(statement.writes)).toEqual(written);
              // Every write stays next to the model's relation.
              for (const write of written) expect(write.parts.slice(0, -1)).toEqual(namespace);
            }
            expect(statements.map((statement) => statement.sql)).toEqual(
              materializeSql(
                SELECT_SQL,
                spec,
                target.schema,
                dialect,
                { isFirstRun },
                target.database
              )
            );
          });
        }
      }
    });
  }

  it('marks hooks as unknown and keeps their SQL', () => {
    const spec = makeSpec({
      materialization: 'table',
      preHook: ['CALL audit_start({schema}.{name})'],
      postHook: ['CALL audit_end({schema}.{name})'],
    });
    const statements = materializeStatements(SELECT_SQL, spec, 'draft', 'snowflake');
    const first = statements[0]!;
    const last = statements.at(-1)!;
    expect(first).toEqual({
      sql: 'CALL audit_start(draft.Orders)',
      writes: { status: 'unknown', reason: expect.stringContaining('pre_hook') },
    });
    expect(last).toEqual({
      sql: 'CALL audit_end(draft.Orders)',
      writes: { status: 'unknown', reason: expect.stringContaining('post_hook') },
    });
    expect(statements.slice(1, -1).every((s) => s.writes.status === 'known')).toBe(true);
  });

  it('lists the Postgres swap tables in the model schema and marks CASCADE drops', () => {
    const statements = materializeStatements(
      SELECT_SQL,
      makeSpec({ materialization: 'table' }),
      'draft',
      'postgres'
    );
    const relation = (action: string, name: string) => ({
      kind: 'relation',
      action,
      objectType: 'table',
      schema: 'draft',
      name,
    });
    const cascade = {
      status: 'known',
      targets: [{ ...relation('drop', 'orders__dogsled_old'), cascade: true }],
    };
    expect(statements.map((statement) => statement.writes)).toEqual([
      { status: 'known', targets: [relation('drop', 'orders__dogsled_new')] },
      cascade,
      { status: 'known', targets: [relation('create', 'orders__dogsled_new')] },
      {
        status: 'known',
        targets: [relation('alter', 'orders'), relation('create', 'orders__dogsled_old')],
      },
      {
        status: 'known',
        targets: [relation('alter', 'orders__dogsled_new'), relation('create', 'orders')],
      },
      cascade,
    ]);
  });
});

describe('resolveRelationName', () => {
  // Mixed-case input; the literal parts each dialect's SQL names.
  const postgres = [
    { schema: 'draft_1', name: 'orders' },
    { schema: 'draft_1', name: 'orders' },
  ];
  const lower = [
    { schema: 'draft_1', name: 'orders' },
    { database: 'draft_db', schema: 'draft_1', name: 'orders' },
  ];
  const expected: Record<SupportedDialect, Array<Record<string, string>>> = {
    snowflake: [
      { schema: 'DRAFT_1', name: 'ORDERS' },
      { database: 'DRAFT_DB', schema: 'DRAFT_1', name: 'ORDERS' },
    ],
    bigquery: lower,
    databricks: lower,
    duckdb: lower,
    postgres,
    pgvector: postgres,
    redshift: postgres,
    clickhouse: [
      { database: 'Draft_1', name: 'Orders' },
      { database: 'Draft_Db', name: 'Orders' },
    ],
    mysql: [
      { database: 'draft_1', name: 'orders' },
      { database: 'draft_db', name: 'orders' },
    ],
  };

  for (const dialect of SUPPORTED_DIALECTS) {
    it(`${dialect}: resolves the literal parts the SQL names`, () => {
      const [schemaOnly, withDatabase] = expected[dialect];
      expect(resolveRelationName('Draft_1', 'Orders', dialect)).toEqual(schemaOnly);
      expect(resolveRelationName('Draft_1', 'Orders', dialect, 'Draft_Db')).toEqual(withDatabase);
      for (const [database, parts] of [
        [undefined, schemaOnly],
        ['Draft_Db', withDatabase],
      ] as const) {
        const [statement] = materializeStatements(
          SELECT_SQL,
          makeSpec(),
          'Draft_1',
          dialect,
          {},
          database
        );
        expect(writesInSql(statement!.sql, dialect)[0]!.parts).toEqual(Object.values(parts!));
        expect(declaredWrites(statement!.writes)[0]!.parts).toEqual(Object.values(parts!));
      }
    });

    it(`${dialect}: renders back to SQL naming the same parts`, () => {
      for (const database of [undefined, 'Draft_Db']) {
        const relation = resolveRelationName('Draft_1', 'Orders', dialect, database);
        expect(relationParts(formatRelationName(relation, dialect), dialect)).toEqual(
          relationParts(buildFqNameWithDatabase('Draft_1', 'Orders', dialect, database), dialect)
        );
      }
    });
  }

  it('bigquery: reads a dotted dataset as project and dataset', () => {
    expect(resolveRelationName('Other_Proj.Ds', 'Orders', 'bigquery')).toEqual({
      database: 'other_proj',
      schema: 'ds',
      name: 'orders',
    });
    expect(schemaCreateTarget('Other_Proj.Ds', 'bigquery')).toEqual({
      kind: 'schema',
      action: 'create',
      database: 'other_proj',
      schema: 'ds',
    });
    expect(
      writesInSql(createSchemaIfNotExistsStatement('Other_Proj.Ds', 'bigquery'), 'bigquery')
    ).toEqual([{ action: 'create', objectType: 'namespace', parts: ['other_proj', 'ds'] }]);
    for (const isFirstRun of [true, false]) {
      const statements = materializeStatements(
        SELECT_SQL,
        makeSpec({
          materialization: 'incremental',
          materializationConfig: { strategy: 'merge', unique_key: 'id' },
        }),
        'Other_Proj.Ds',
        'bigquery',
        { isFirstRun }
      );
      for (const statement of statements) {
        const written = writesInSql(statement.sql, 'bigquery');
        expect(declaredWrites(statement.writes)).toEqual(written);
        for (const write of written) expect(write.parts).toEqual(['other_proj', 'ds', 'orders']);
      }
    }
  });

  it('bigquery: marks an ambiguous dotted dataset unknown and keeps its SQL', () => {
    const merge = makeSpec({
      materialization: 'incremental',
      materializationConfig: { strategy: 'merge', unique_key: 'id' },
    });
    for (const [schema, database] of [
      ['a.b.c', undefined],
      ['proj.ds', 'other'],
    ] as const) {
      expect(ambiguousNamespaceReason(schema, 'bigquery', database)).toMatch(
        /^Ambiguous BigQuery namespace/
      );
      expect(schemaCreateTarget(schema, 'bigquery', database)).toBeDefined();
      for (const isFirstRun of [true, false]) {
        const statements = materializeStatements(
          SELECT_SQL,
          merge,
          schema,
          'bigquery',
          { isFirstRun },
          database
        );
        expect(statements.map((statement) => statement.sql)).toEqual(
          materializeSql(SELECT_SQL, merge, schema, 'bigquery', { isFirstRun }, database)
        );
        // The name is written as before: `a.b.c`.`orders`, `other`.`proj.ds`.`orders`.
        expect(statements[0]!.sql).toContain(
          `${buildFqNameWithDatabase(schema, 'Orders', 'bigquery', database)} AS`
        );
        for (const statement of statements) {
          expect(statement.writes).toEqual({
            status: 'unknown',
            reason: expect.stringMatching(/^Ambiguous BigQuery namespace/),
          });
        }
      }
    }
    expect(ambiguousNamespaceReason('proj.ds', 'bigquery')).toBeUndefined();
    // Other dialects quote a dotted name as one identifier.
    expect(ambiguousNamespaceReason('a.b.c', 'snowflake', 'db')).toBeUndefined();
    expect(resolveRelationName('proj.ds', 'Orders', 'snowflake')).toEqual({
      schema: 'PROJ.DS',
      name: 'ORDERS',
    });
  });

  it('treats an empty database as absent in names and schema statements alike', () => {
    for (const dialect of ['clickhouse', 'mysql'] as const) {
      expect(resolveRelationName('analytics', 't', dialect, '')).toEqual({
        database: 'analytics',
        name: 't',
      });
      expect(schemaCreateTarget('analytics', dialect, '')).toEqual({
        kind: 'database',
        action: 'create',
        database: 'analytics',
      });
      expect(createSchemaIfNotExistsStatement('analytics', dialect, '')).toBe(
        'CREATE SCHEMA IF NOT EXISTS `analytics`'
      );
    }
  });
});

describe('selectBodyWritesReason', () => {
  it('marks every statement unknown when the SELECT carries a data-modifying CTE', () => {
    const hostile =
      'WITH d AS (DELETE FROM live.victim WHERE id = 1 RETURNING *)\nSELECT id AS id, 0 AS name FROM d';
    for (const strategy of ['append', 'delete_insert', 'merge'] as const) {
      const statements = materializeStatements(
        hostile,
        makeSpec({
          materialization: 'incremental',
          materializationConfig: { strategy, unique_key: 'id' },
        }),
        'draft',
        'postgres'
      );
      expect(statements.length).toBeGreaterThan(0);
      for (const statement of statements) {
        expect(statement.writes).toEqual({
          status: 'unknown',
          reason: expect.stringContaining('INSERT, UPDATE, DELETE or MERGE'),
        });
      }
    }
  });

  it('ignores the keywords inside quoted values and comments', () => {
    const select =
      'SELECT \'DELETE FROM live.victim\' AS note, "insert into" AS id /* UPDATE t SET x = 1 */\nFROM raw.users';
    for (const statement of materializeStatements(select, makeSpec(), 'draft', 'postgres')) {
      expect(statement.writes.status).toBe('known');
    }
  });
});

describe('withinIdentifierLimits', () => {
  const unknown = { status: 'unknown', reason: expect.stringContaining('truncates') };

  it('marks a PostgreSQL statement unknown when a name passes 63 bytes', () => {
    const [view] = materializeStatements(
      SELECT_SQL,
      makeSpec({ name: 'a'.repeat(64) }),
      'draft',
      'postgres'
    );
    expect(view!.writes).toEqual(unknown);
    const [fits] = materializeStatements(
      SELECT_SQL,
      makeSpec({ name: 'a'.repeat(63) }),
      'draft',
      'postgres'
    );
    expect(fits!.writes.status).toBe('known');
    // Snowflake refuses rather than truncates, so its names are reported as written.
    const [snowflake] = materializeStatements(
      SELECT_SQL,
      makeSpec({ name: 'a'.repeat(64) }),
      'draft',
      'snowflake'
    );
    expect(snowflake!.writes.status).toBe('known');
  });

  it('checks the PostgreSQL swap names, which add 13 bytes to the model name', () => {
    const statements = materializeStatements(
      SELECT_SQL,
      makeSpec({ name: 'a'.repeat(51), materialization: 'table' }),
      'draft',
      'postgres'
    );
    expect(statements.map((statement) => statement.writes)).toEqual(statements.map(() => unknown));
    const fits = materializeStatements(
      SELECT_SQL,
      makeSpec({ name: 'a'.repeat(50), materialization: 'table' }),
      'draft',
      'postgres'
    );
    expect(fits.every((statement) => statement.writes.status === 'known')).toBe(true);
  });

  it('counts bytes, not characters, and checks schemas and Redshift', () => {
    const schema = (name: string) =>
      knownWrites({ kind: 'schema', action: 'create', schema: name });
    expect(withinIdentifierLimits(schema('\u00e9'.repeat(32)), 'pgvector')).toEqual(unknown);
    expect(withinIdentifierLimits(schema('\u00e9'.repeat(31)), 'postgres').status).toBe('known');
    expect(withinIdentifierLimits(schema('a'.repeat(127)), 'redshift').status).toBe('known');
    expect(withinIdentifierLimits(schema('a'.repeat(128)), 'redshift')).toEqual(unknown);
  });
});
