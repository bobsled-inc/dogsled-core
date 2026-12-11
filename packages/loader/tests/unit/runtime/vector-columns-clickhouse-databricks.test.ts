import { describe, expect, it } from 'vitest';

import { formatVectorColumnLabel } from '@bobsled-inc/protocol';

import type { VectorColumnPlan } from '@bobsled-inc/protocol';
import { databaseTargetSchema } from '../../../src/commands/vector-labels.js';
import {
  formatDatabricksLiteral,
  quoteDatabricksStringLiteral,
} from '../../../src/runtime/destinations/databricks.js';
import { vectorIndexCovers } from '../../../src/runtime/destinations/clickhouse.js';
import { refuseColumnChanges } from '../../../src/runtime/vector-columns/column-changes.js';
import { VECTOR_COLUMN_RULES } from '../../../src/runtime/vector-columns/dialects.js';
import {
  VectorLabelStore,
  type VectorColumnDialect,
  type VectorColumnSql,
} from '../../../src/runtime/vector-columns/labels.js';

const LABEL = formatVectorColumnLabel({ model: 'acme/embed-1', dimensions: 3 });

function fakeSql(dialect: VectorColumnDialect, reply: (sql: string) => Record<string, unknown>[]) {
  const calls: Array<{ sql: string; params: readonly string[] }> = [];
  const sql: VectorColumnSql = {
    dialect,
    async query(statement, params = []) {
      calls.push({ sql: statement, params });
      return reply(statement);
    },
  };
  return { sql, calls };
}

describe('vector column labels on ClickHouse', () => {
  it('reads every table in one query, with the values bound by name', async () => {
    const fake = fakeSql('clickhouse', () => [
      { table_name: 'Docs', column_name: 'Body', comment: LABEL, data_type: 'Array(Float32)' },
      { table_name: 'docs', column_name: 'body', comment: '', data_type: 'String' },
    ]);
    const columns = await new VectorLabelStore(fake.sql).readColumns('analytics', ['Docs', 'docs']);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.sql).toBe(
      'SELECT table AS table_name, name AS column_name, comment, type AS data_type ' +
        'FROM system.columns WHERE database = {p0:String} AND table IN ({p1:String}, {p2:String})'
    );
    expect(fake.calls[0]!.params).toEqual(['analytics', 'Docs', 'docs']);
    // Names are exact: Docs and docs are two tables.
    expect(columns.get('Docs')?.get('Body')?.comment).toBe(LABEL);
    expect(columns.get('docs')?.get('body')?.comment).toBe('');
    expect(columns.get('docs')?.has('Body')).toBe(false);
  });

  it('writes a label as a column comment, escaping a backslash and a quote', async () => {
    const rules = VECTOR_COLUMN_RULES.clickhouse;
    expect(rules.labelStatement('db', 't', 'v', rules.literal("a\\b'c"))).toBe(
      "ALTER TABLE `db`.`t` COMMENT COLUMN `v` 'a\\\\b\\'c' SETTINGS alter_sync = 2"
    );
    expect(rules.holdsVector('`v`')).toBe('length(`v`) > 0');
  });

  it('changes a column with plain ALTER TABLE text', () => {
    const { columnChanges } = VECTOR_COLUMN_RULES.clickhouse;
    expect(columnChanges.drop('v')).toBe('DROP COLUMN `v`');
    expect(columnChanges.add('v', 'Array(Float32)')).toBe('ADD COLUMN `v` Array(Float32)');
    expect(columnChanges.rename('a', 'b')).toBe('RENAME COLUMN `a` TO `b`');
    expect(VECTOR_COLUMN_RULES.clickhouse.refusesColumnChanges).toBeUndefined();
  });

  it('names the database as the schema of its tables', () => {
    expect(databaseTargetSchema({ dest: 'clickhouse', database: 'analytics' } as never)).toBe(
      'analytics'
    );
  });
});

describe('vector column labels on Databricks', () => {
  it('reads every table in one query, with the values bound in order', async () => {
    const fake = fakeSql('databricks', () => [
      { table_name: 'docs', column_name: 'body', comment: LABEL, data_type: 'ARRAY<FLOAT>' },
    ]);
    const columns = await new VectorLabelStore({ ...fake.sql, catalog: 'Main' }).readColumns(
      'Analytics',
      ['Docs', 'notes']
    );
    expect(fake.calls[0]!.sql).toBe(
      'SELECT table_name, column_name, comment, data_type FROM system.information_schema.columns ' +
        'WHERE table_catalog = ? AND table_schema = ? AND lower(table_name) IN (?, ?)'
    );
    expect(fake.calls[0]!.params).toEqual(['main', 'analytics', 'docs', 'notes']);
    // Names ignore case, so Docs finds docs.
    expect(columns.get('Docs')?.get('body')?.comment).toBe(LABEL);
  });

  it('writes a label as a column comment in backslash-escaped text', () => {
    const rules = VECTOR_COLUMN_RULES.databricks;
    expect(rules.labelStatement('Db', 'T', 'v', rules.literal("a'b\\c"))).toBe(
      "ALTER TABLE `db`.`t` ALTER COLUMN `v` COMMENT 'a\\'b\\\\c'"
    );
    expect(rules.holdsVector('`v`')).toBe('size(`v`) > 0');
  });

  it('refuses to drop or rename a column, and says why', () => {
    const rules = VECTOR_COLUMN_RULES.databricks;
    expect(rules.refusesColumnChanges).toMatch(/column mapping/);
    expect(() => rules.columnChanges.drop('v')).toThrow(/column mapping/);
    expect(() => rules.columnChanges.rename('a', 'b')).toThrow(/column mapping/);
    expect(rules.columnChanges.add('v', 'ARRAY<FLOAT>')).toBe('ADD COLUMN `v` ARRAY<FLOAT>');
  });

  it('writes a vector as float values and no vector as an empty array', () => {
    expect(formatDatabricksLiteral([0.5, 1, '-2', ' 3e-2 '], 'vector')).toBe(
      'array(CAST(0.5 AS FLOAT), CAST(1 AS FLOAT), CAST(-2 AS FLOAT), CAST(0.03 AS FLOAT))'
    );
    expect(formatDatabricksLiteral(null, 'vector')).toBe('array()');
    expect(formatDatabricksLiteral(undefined, 'vector')).toBe('array()');
  });

  it.each([
    [[1, 'x']],
    [[null]],
    [['']],
    [[true]],
    [['0x10']],
    [[Infinity]],
    [[1e39]],
    ['abc'],
    [{}],
  ])('refuses the vector %j', (value) => {
    expect(() => formatDatabricksLiteral(value, 'vector')).toThrow(/INVALID_VECTOR_VALUE/);
  });

  it('refuses a number written with more than 64 characters', () => {
    expect(formatDatabricksLiteral(['0'.repeat(64)], 'vector')).toBe('array(CAST(0 AS FLOAT))');
    expect(() => formatDatabricksLiteral(['0'.repeat(65)], 'vector')).toThrow(/finite numeric/);
    expect(() => formatDatabricksLiteral([`${'1'.repeat(100_000)}x`], 'vector')).toThrow(
      /finite numeric/
    );
  });

  it('writes text with backslash escapes only, so a quote cannot pair with another', () => {
    expect(quoteDatabricksStringLiteral("It's a\\b\n\u00e9\0")).toBe("'It\\'s a\\\\b\\n\u00e9\0'");
  });

  it('writes a NUL and a form feed as they are, with no escape that could join digits', () => {
    expect(quoteDatabricksStringLiteral('a\u000007b\f')).toBe("'a\u000007b\f'");
  });

  it('refuses a backtick or control character in an identifier', () => {
    expect(() => VECTOR_COLUMN_RULES.databricks.quote('a\nb')).toThrow();
  });

  it('names the schema as the schema of its tables', () => {
    expect(
      databaseTargetSchema({ dest: 'databricks', catalog: 'c', schema: 'analytics' } as never)
    ).toBe('analytics');
  });
});

describe('column changes the warehouse cannot make', () => {
  const entry = (extra: Record<string, unknown>) =>
    ({
      stream: 'docs',
      table: 'docs',
      column: 'body_embedding',
      role: undefined,
      ...extra,
    }) as unknown as VectorColumnPlan['columns'][number];
  const plan = (...columns: VectorColumnPlan['columns']): VectorColumnPlan => ({
    formatVersion: 1,
    columns,
  });
  const move = { actions: ['drop_column'], destinationStrategy: null };

  it('stops a plan with a move on Databricks, before any vector is made', async () => {
    const store = new VectorLabelStore(fakeSql('databricks', () => []).sql);
    await expect(refuseColumnChanges(store, 'analytics', plan(entry({ move })))).rejects.toThrow(
      /column mapping.*Nothing was changed/s
    );
    await expect(
      refuseColumnChanges(store, 'analytics', plan(entry({ cleanup: 'drop_next' })))
    ).rejects.toThrow(/column mapping/);
  });

  it('lets a plan without a change through, and counts a full refresh only when the destination declares it', async () => {
    const store = new VectorLabelStore(fakeSql('databricks', () => []).sql);
    await expect(refuseColumnChanges(store, 'analytics', plan(entry({})))).resolves.toBeUndefined();
    const fullRefresh = { rebuilt: 'length' };
    await expect(
      refuseColumnChanges(store, 'analytics', plan(entry({ fullRefresh })))
    ).resolves.toBeUndefined();
    // The destination says nothing: the SCHEMA may or may not make the load a full refresh, and
    // an append would load the column as it is, so the guard decides at load.
    await expect(
      refuseColumnChanges(
        store,
        'analytics',
        plan(entry({ fullRefresh, destinationStrategy: null }))
      )
    ).resolves.toBeUndefined();
    await expect(
      refuseColumnChanges(
        store,
        'analytics',
        plan(entry({ fullRefresh, destinationStrategy: 'full_refresh' }))
      )
    ).rejects.toThrow(/column mapping/);
  });

  it.each([
    ['a plain name', 'embedding', 'embedding', true],
    ['a quoted name', '`embedding`', 'embedding', true],
    ['another column', '`other`', 'embedding', false],
    ['a name with a backtick, whatever the expression says', '`other`', 'a`b', true],
    ['a name with a space', '`other`', 'my embedding', true],
  ])('reads a vector index expression: %s', (_case, expression, column, covers) => {
    expect(vectorIndexCovers(expression, column)).toBe(covers);
  });

  it.each([
    [
      'an index on the working column only stops a cleanup',
      'drop_next',
      ['`body_embedding__next`'],
      true,
    ],
    [
      'an index on the column alone lets a working-column cleanup go',
      'drop_next',
      ['`body_embedding`'],
      false,
    ],
    [
      'an index on the working column stops a finished rename',
      'finish_rename',
      ['`body_embedding__next`'],
      true,
    ],
  ])('checks the column each action changes: %s', async (_case, cleanup, indexes, refused) => {
    const store = new VectorLabelStore(
      fakeSql('clickhouse', () => indexes.map((expr) => ({ expr }))).sql
    );
    const check = refuseColumnChanges(store, 'analytics', plan(entry({ cleanup })));
    if (refused) await expect(check).rejects.toThrow(/vector index/);
    else await expect(check).resolves.toBeUndefined();
  });

  it('stops a rename of the working column when only the column has an index', async () => {
    const store = new VectorLabelStore(
      fakeSql('clickhouse', () => [{ expr: '`body_embedding`' }]).sql
    );
    await expect(
      refuseColumnChanges(
        store,
        'analytics',
        plan(entry({ move: { actions: ['rename_next'], destinationStrategy: null } }))
      )
    ).rejects.toThrow(/vector index/);
  });

  it('stops a change to a ClickHouse column that has a vector index, and only then', async () => {
    const indexed = fakeSql('clickhouse', () => [{ expr: '`body_embedding`' }]);
    await expect(
      refuseColumnChanges(new VectorLabelStore(indexed.sql), 'analytics', plan(entry({ move })))
    ).rejects.toThrow(/vector index/);
    expect(indexed.calls[0]!.params).toEqual(['analytics', 'docs']);
    await expect(
      refuseColumnChanges(
        new VectorLabelStore(fakeSql('clickhouse', () => []).sql),
        'analytics',
        plan(entry({ move }))
      )
    ).resolves.toBeUndefined();
  });
});
