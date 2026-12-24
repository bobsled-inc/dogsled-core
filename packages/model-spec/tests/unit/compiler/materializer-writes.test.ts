import { describe, expect, it } from 'vitest';

import { materializeSql, materializeStatements } from '../../../src/compiler/materializer.js';
import {
  buildFqNameWithDatabase,
  SUPPORTED_DIALECTS,
  type SupportedDialect,
} from '../../../src/compiler/dialect.js';
import { formatRelationName, resolveRelationName } from '../../../src/compiler/write-targets.js';
import { CommandError } from '../../../src/errors.js';
import { declaredWrites, writesInSql } from '../../support/sql-write-oracle.js';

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
            const relation = formatRelationName(
              resolveRelationName(target.schema, spec.name, dialect, target.database),
              dialect
            );
            for (const statement of statements) {
              if (statement.writes.status === 'unknown') {
                // Only the PostgreSQL swap's CASCADE drops are unknown here.
                expect(statement.sql).toMatch(/^DROP TABLE IF EXISTS .* CASCADE;$/);
                expect(statement.writes.reason).toContain('CASCADE');
                continue;
              }
              expect(declaredWrites(statement.writes, dialect)).toEqual(writesInSql(statement.sql));
              for (const write of writesInSql(statement.sql)) {
                // Every write stays next to the model's relation.
                expect(write.name.slice(0, write.name.lastIndexOf('.'))).toBe(
                  relation.slice(0, relation.lastIndexOf('.'))
                );
              }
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

  it('lists the Postgres swap tables in the model schema and marks CASCADE drops unknown', () => {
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
    const cascade = { status: 'unknown', reason: expect.stringContaining('"orders__dogsled_old"') };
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
  const expected: Record<string, Array<Record<string, string>>> = {
    snowflake: [
      { schema: 'DRAFT_1', name: 'ORDERS' },
      { database: 'DRAFT_DB', schema: 'DRAFT_1', name: 'ORDERS' },
    ],
    bigquery: [
      { schema: 'draft_1', name: 'orders' },
      { database: 'draft_db', schema: 'draft_1', name: 'orders' },
    ],
    postgres: [
      { schema: 'draft_1', name: 'orders' },
      { schema: 'draft_1', name: 'orders' },
    ],
    clickhouse: [
      { database: 'Draft_1', name: 'Orders' },
      { database: 'Draft_Db', name: 'Orders' },
    ],
    mysql: [
      { database: 'draft_1', name: 'orders' },
      { database: 'draft_db', name: 'orders' },
    ],
  };

  for (const [dialect, [schemaOnly, withDatabase]] of Object.entries(expected)) {
    it(`${dialect}: resolves the parts the SQL names`, () => {
      const d = dialect as SupportedDialect;
      expect(resolveRelationName('Draft_1', 'Orders', d)).toEqual(schemaOnly);
      expect(resolveRelationName('Draft_1', 'Orders', d, 'Draft_Db')).toEqual(withDatabase);
    });
  }

  for (const dialect of SUPPORTED_DIALECTS) {
    it(`${dialect}: renders back to the SQL name Core builds`, () => {
      for (const database of [undefined, 'Draft_Db']) {
        expect(
          formatRelationName(resolveRelationName('Draft_1', 'Orders', dialect, database), dialect)
        ).toBe(buildFqNameWithDatabase('Draft_1', 'Orders', dialect, database));
      }
    });
  }
});
