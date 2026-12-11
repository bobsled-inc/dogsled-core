import {
  assertBacktickIdentifier,
  POSTGRES_MAX_IDENTIFIER_BYTES,
  type SchemaColumn,
} from '@bobsled-inc/protocol';

import { quoteBqIdentifier } from '../destinations/bigquery-identifiers.js';
import { mapBigQueryType } from '../destinations/bigquery-type-mapping.js';
import {
  clickHouseVectorType,
  quoteIdentifier as quoteClickHouseIdentifier,
} from '../destinations/clickhouse.js';
import { databricksVectorType, quoteDatabricksStringLiteral } from '../destinations/databricks.js';
import type { EnsureTableOptions } from '../destinations/database.js';
import { mapPostgresType } from '../destinations/postgres.js';
import { snowflakeReplacesOnDrift } from '../destinations/snowflake-table-maintenance.js';
import { mapSnowflakeColumnType } from '../destinations/snowflake-type-mapping.js';
import {
  BLANK_CHARACTERS,
  errorText,
  hasText,
  lowerKeys,
  MAX_COMMENT_CHARACTERS,
  text,
} from './label-text.js';
import type { MoveExpectation, VectorColumnSql } from './labels.js';

/**
 * Everything in the vector column labels that differs between warehouses. `labels.ts`,
 * `guard.ts`, `plan.ts` and `moves.ts` contain no warehouse-specific SQL (only the ordinary
 * `ALTER TABLE <table> <change>` wrapper) or `if` on a warehouse's name: adding a warehouse means adding one `VectorColumnRules` here and a way to
 * run its statements (`DatabaseDestination.vectorColumnSql`).
 */
export type VectorColumnDialect =
  'snowflake' | 'bigquery' | 'postgres' | 'clickhouse' | 'databricks';

/** What a metadata query reads: the statement, and the values that bind to it as text. */
export interface ColumnsQuery {
  sql: string;
  params: string[];
}

/** The text of the column changes of a move, after `ALTER TABLE <table>`. */
export interface ColumnChanges {
  drop(column: string): string;
  add(column: string, sqlType: string): string;
  rename(from: string, to: string): string;
}

/** The ordinary SQL text of the column changes, for a warehouse that has no other. */
function standardColumnChanges(quote: (identifier: string) => string): ColumnChanges {
  return {
    drop: (column) => `DROP COLUMN ${quote(column)}`,
    add: (column, sqlType) => `ADD COLUMN ${quote(column)} ${sqlType}`,
    rename: (from, to) => `RENAME COLUMN ${quote(from)} TO ${quote(to)}`,
  };
}

export interface VectorColumnRules {
  /** The key that tells tables apart. */
  tableKey(name: string): string;
  /** The key that tells columns apart. */
  columnKey(name: string): string;
  /** A column's name as the loader creates it. A rename must give the name the loader looks for. */
  columnName(name: string): string;
  quote(identifier: string): string;
  literal(value: string): string;
  /** The schema-qualified, quoted name of a table. */
  qualified(schema: string, table: string): string;
  /** One statement that lists the columns of `tables` with their comments. */
  readColumns(schema: string, tables: readonly string[], catalog?: string): ColumnsQuery;
  /** Whether a failed metadata read means the schema is not there, so no table is. */
  schemaIsMissing?(error: unknown): boolean;
  /** The most bytes of an identifier, where the warehouse has a limit. */
  maxIdentifierBytes?: number;
  /** The table's own metadata shows a change at once, where the metadata query can lag. */
  readsTableMetadata: boolean;
  /** The metadata query reports each column's type, which carries its vector length. */
  reportsLengthInColumns: boolean;
  /** A condition on a quoted column that holds when a row has a vector. */
  holdsVector(quotedColumn: string): string;
  /** The statement that writes a label. `value` is the label as `literal` wrote it. */
  labelStatement(
    schema: string,
    table: string,
    column: string,
    value: string,
    replacing?: string
  ): string;
  /** The text a label write raises when another comment is there, if the write checks. */
  labelConflict?: string;
  /**
   * A table change made together with a check that the table is still as `expect` says. Without
   * it a change is one plain `ALTER TABLE`. The error text says the check failed.
   */
  checkedChange?: {
    statement(schema: string, table: string, expect: MoveExpectation, change: string): string;
    conflict: string;
  };
  /** The text of each column change after `ALTER TABLE <table>`. */
  columnChanges: ColumnChanges;
  /**
   * The warehouse can't drop or rename a column the way a move needs. The text says why, for a
   * refusal before any change is made.
   */
  refusesColumnChanges?: string;
  /**
   * A reason, found in the warehouse, why this column can't be dropped or renamed: `undefined`
   * when it can. Asked before any change, for a table that needs one.
   */
  blocksColumnChange?(
    sql: VectorColumnSql,
    schema: string,
    table: string,
    column: string
  ): Promise<string | undefined>;
  /** Drop and add a column in the one statement of `change`. */
  replacesInOneStatement: boolean;
  /** The option of a destination's configuration that names the schema or dataset of its tables. */
  schemaOption: 'schema' | 'targetSchema' | 'datasetId' | 'database';
  /** A statement that meets a concurrent table update tries again. */
  contention?: { attempts: number; delayMs: number; matches(error: unknown): boolean };
  /** The lengths of the vector columns of a table, where a metadata query does not report them. */
  readVectorLengths?(
    sql: VectorColumnSql,
    schema: string,
    table: string
  ): Promise<Map<string, number>>;
  /** A load job writes the column descriptions of its schema again, so labels ride on it. */
  labelsRideOnLoadJobs: boolean;
  /** A label written must be read back, because another run can have written between. */
  readsBackAfterWrite: boolean;
  /**
   * A full refresh can replace a table that differs from its SCHEMA and so remove every label:
   * whether this table's options do.
   */
  replacesTableOnDrift?(options?: EnsureTableOptions): boolean;
  /** An error for a drop that other objects depend on. */
  dependsOnColumn?(error: unknown): boolean;
  /** The type the destination gives a vector column's SCHEMA entry. */
  sqlType(
    column: SchemaColumn,
    vectorExtensionSchema: () => Promise<string | undefined>
  ): Promise<string>;
}

function escapedLiteral(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
}

function doubleQuoted(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

function qualifiedWith(
  rules: Pick<VectorColumnRules, 'quote'>,
  schema: string,
  table: string
): string {
  return `${rules.quote(schema)}.${rules.quote(table)}`;
}

// ---------------------------------------------------------------------------------------------
// PostgreSQL

const POSTGRES_BLOCK_TAG = 'dogsled_vector_label';
const POSTGRES_CONFLICT = 'dogsled vector column label conflict';
const POSTGRES_MOVE_CONFLICT = 'dogsled vector column move conflict';

/**
 * A PostgreSQL string literal: an escape string, which reads the same whatever
 * `standard_conforming_strings` is set to, so a backslash in a name can't end it.
 */
function postgresLiteral(value: string): string {
  return `E'${value.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
}

/** A PostgreSQL block's dollar quote: one that none of the block's quoted values contains. */
function dollarQuoted(block: string): string {
  let tag = `$${POSTGRES_BLOCK_TAG}$`;
  for (let suffix = 1; block.includes(tag); suffix += 1) tag = `$${POSTGRES_BLOCK_TAG}_${suffix}$`;
  return `${tag} ${block} ${tag}`;
}

/** The advisory lock that every Dogsled label write and move change of a table takes. */
function postgresTableLock(qualified: string): string {
  return `PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(${postgresLiteral(`dogsled-vector-label:${qualified}`)})); `;
}

/**
 * One PostgreSQL transaction: take a lock for the table, then comment only when the column
 * has no comment or already this label. Every Dogsled label write of the table takes the same
 * lock, so two runs can't both see an empty comment and both write. The transaction reads
 * committed data whatever the session's default isolation is, so the read after the lock sees
 * a label that another run committed while this one waited. Sent as one query string, the
 * two statements run as one transaction, and an error leaves the session as it was.
 */
function postgresLabelBlock(
  schema: string,
  table: string,
  column: string,
  value: string,
  replacing?: string
): string {
  const qualified = `${doubleQuoted(schema)}.${doubleQuoted(table)}`;
  const block =
    'DECLARE existing text; BEGIN ' +
    postgresTableLock(qualified) +
    'SELECT pg_catalog.col_description(a.attrelid, a.attnum) INTO existing ' +
    `FROM pg_catalog.pg_attribute a WHERE a.attrelid = ${postgresLiteral(qualified)}::regclass ` +
    `AND a.attname = ${postgresLiteral(column)} AND NOT a.attisdropped; ` +
    `IF coalesce(existing, '') !~ ${postgresLiteral(`^[${BLANK_CHARACTERS}]*$`)} ` +
    `AND existing <> ${value}${replacing === undefined ? '' : ` AND existing <> ${postgresLiteral(replacing)}`} THEN ` +
    `RAISE EXCEPTION '${POSTGRES_CONFLICT}'; END IF; ` +
    `COMMENT ON COLUMN ${qualified}.${doubleQuoted(column)} IS ${value}; END`;
  // The names and the label are quoted inside the block, so the quote that ends the block is
  // one that none of them contains.
  return `SET TRANSACTION ISOLATION LEVEL READ COMMITTED; DO ${dollarQuoted(block)}`;
}

/**
 * One PostgreSQL transaction for a move change: wait at most five seconds for each lock, take
 * the table's label lock and then the table itself, read the columns the decision read again,
 * and make the change only when they are as the run read them just before, and the column to
 * drop as empty holds no vector. Otherwise it raises, and nothing changes.
 */
function postgresMoveBlock(
  schema: string,
  table: string,
  expect: MoveExpectation,
  change: string
): string {
  const qualified = `${doubleQuoted(schema)}.${doubleQuoted(table)}`;
  const raise = `RAISE EXCEPTION '${POSTGRES_MOVE_CONFLICT}'; END IF; `;
  const checks = expect.columns.map(({ name, comment, cut }) => {
    const read =
      'present := false; existing := NULL; ' +
      'SELECT true, pg_catalog.col_description(a.attrelid, a.attnum) INTO present, existing ' +
      `FROM pg_catalog.pg_attribute a WHERE a.attrelid = ${postgresLiteral(qualified)}::regclass ` +
      `AND a.attname = ${postgresLiteral(name)} AND NOT a.attisdropped; `;
    if (comment === undefined) return `${read}IF coalesce(present, false) THEN ${raise}`;
    const missing = 'NOT coalesce(present, false)';
    if (comment === null || !hasText(comment)) {
      return (
        `${read}IF ${missing} OR coalesce(existing, '') !~ ` +
        `${postgresLiteral(`^[${BLANK_CHARACTERS}]*$`)} THEN ${raise}`
      );
    }
    // A comment the run kept only the start of is someone else's text: it must still be long.
    if (cut === true || comment.length > MAX_COMMENT_CHARACTERS) {
      return `${read}IF ${missing} OR coalesce(char_length(existing), 0) <= ${MAX_COMMENT_CHARACTERS} THEN ${raise}`;
    }
    return `${read}IF ${missing} OR existing IS DISTINCT FROM ${postgresLiteral(comment)} THEN ${raise}`;
  });
  const empty =
    expect.emptyColumn === undefined
      ? ''
      : `IF EXISTS (SELECT 1 FROM ${qualified} WHERE ${doubleQuoted(expect.emptyColumn)} IS NOT NULL) THEN ${raise}`;
  const block =
    'DECLARE present boolean; existing text; BEGIN ' +
    "PERFORM pg_catalog.set_config('lock_timeout', '5s', true); " +
    postgresTableLock(qualified) +
    `LOCK TABLE ${qualified} IN ACCESS EXCLUSIVE MODE; ` +
    checks.join('') +
    empty +
    `ALTER TABLE ${qualified} ${change}; END`;
  return `SET TRANSACTION ISOLATION LEVEL READ COMMITTED; DO ${dollarQuoted(block)}`;
}

const postgresRules: VectorColumnRules = {
  maxIdentifierBytes: POSTGRES_MAX_IDENTIFIER_BYTES,
  tableKey: (name) => name,
  columnKey: (name) => name,
  columnName: (name) => name,
  quote: doubleQuoted,
  literal: postgresLiteral,
  qualified: (schema, table) => qualifiedWith({ quote: doubleQuoted }, schema, table),
  readColumns: (schema, tables) => ({
    sql:
      'SELECT c.relname AS table_name, a.attname AS column_name, ' +
      'pg_catalog.col_description(a.attrelid, a.attnum) AS comment, ' +
      'pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type ' +
      'FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON a.attrelid = c.oid ' +
      'JOIN pg_catalog.pg_namespace n ON c.relnamespace = n.oid ' +
      `WHERE n.nspname = $1 AND c.relname IN (${tables.map((_, index) => `$${index + 2}`).join(', ')}) ` +
      "AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped",
    params: [schema, ...tables],
  }),
  readsTableMetadata: false,
  reportsLengthInColumns: true,
  holdsVector: (column) => `${column} IS NOT NULL`,
  labelStatement: (schema, table, column, value, replacing) =>
    postgresLabelBlock(schema, table, column, value, replacing),
  labelConflict: POSTGRES_CONFLICT,
  checkedChange: {
    statement: postgresMoveBlock,
    conflict: POSTGRES_MOVE_CONFLICT,
  },
  columnChanges: standardColumnChanges(doubleQuoted),
  replacesInOneStatement: true,
  schemaOption: 'schema',
  labelsRideOnLoadJobs: false,
  readsBackAfterWrite: false,
  /**
   * A PostgreSQL error for a drop that other objects depend on: SQLSTATE 2BP01, which the
   * driver's error carries whatever language the server speaks; the English text is a fallback.
   */
  dependsOnColumn: (error) => {
    if (typeof error === 'object' && error !== null && 'code' in error) {
      if ((error as { code: unknown }).code === '2BP01') return true;
    }
    return /other objects depend on it/i.test(error instanceof Error ? error.message : '');
  },
  // The extension may live in a schema that the role's search path does not include.
  sqlType: async (column, vectorExtensionSchema) =>
    mapPostgresType(column, await vectorExtensionSchema()),
};

// ---------------------------------------------------------------------------------------------
// Snowflake

/** A vector type's length; `0` for a vector without a declared length. */
export function vectorLength(type: string | null): number | null {
  if (type !== null && /^vector$/i.test(type.trim())) return 0;
  const match = type ? /^vector\(\s*(?:float\s*,\s*)?(\d+)\s*\)$/i.exec(type.trim()) : null;
  return match ? Number(match[1]) : null;
}

const snowflakeQualified = (schema: string, table: string) =>
  `${doubleQuoted(schema.toUpperCase())}.${doubleQuoted(table)}`;

const snowflakeRules: VectorColumnRules = {
  // The Snowflake loader upper-cases table and column names, and column names ignore case.
  tableKey: (name) => name.toUpperCase(),
  columnKey: (name) => name.toLowerCase(),
  columnName: (name) => name.toUpperCase(),
  quote: doubleQuoted,
  literal: escapedLiteral,
  qualified: snowflakeQualified,
  readColumns: (schema, tables) => ({
    sql:
      'SELECT TABLE_NAME, COLUMN_NAME, COMMENT FROM INFORMATION_SCHEMA.COLUMNS ' +
      `WHERE TABLE_SCHEMA = ? AND UPPER(TABLE_NAME) IN (${tables.map(() => '?').join(', ')})`,
    params: [schema.toUpperCase(), ...tables.map((table) => table.toUpperCase())],
  }),
  readsTableMetadata: false,
  reportsLengthInColumns: false,
  holdsVector: (column) => `${column} IS NOT NULL`,
  labelStatement: (schema, table, column, value) =>
    `COMMENT ON COLUMN ${doubleQuoted(schema.toUpperCase())}.` +
    `${doubleQuoted(table)}.${doubleQuoted(column)} IS ${value}`,
  columnChanges: standardColumnChanges(doubleQuoted),
  replacesInOneStatement: false,
  schemaOption: 'targetSchema',
  // INFORMATION_SCHEMA has no vector length, so DESCRIBE TABLE gives it.
  readVectorLengths: async (sql, schema, table) => {
    const rows = await sql.query(`DESCRIBE TABLE ${snowflakeQualified(schema, table)}`);
    const lengths = new Map<string, number>();
    for (const raw of rows) {
      const row = lowerKeys(raw);
      const name = text(row['name']);
      const length = vectorLength(text(row['type']));
      if (name !== null && length !== null) lengths.set(name.toLowerCase(), length);
    }
    return lengths;
  },
  labelsRideOnLoadJobs: false,
  readsBackAfterWrite: true,
  replacesTableOnDrift: (options) => snowflakeReplacesOnDrift(options),
  sqlType: async (column) => mapSnowflakeColumnType(column),
};

// ---------------------------------------------------------------------------------------------
// BigQuery

const bigQueryRules: VectorColumnRules = {
  // BigQuery keeps table names exact and column names ignore case.
  tableKey: (name) => name,
  columnKey: (name) => name.toLowerCase(),
  columnName: (name) => name,
  quote: quoteBqIdentifier,
  // A quoted BigQuery string can't hold a line break, which a working column's label has.
  literal: (value) => `"${value.replace(/[\\"]/g, '\\$&').replace(/\n/g, '\\n')}"`,
  qualified: (schema, table) => qualifiedWith({ quote: quoteBqIdentifier }, schema, table),
  readColumns: (schema, tables) => ({
    sql:
      'SELECT table_name, column_name, description AS comment ' +
      `FROM ${quoteBqIdentifier(schema)}.INFORMATION_SCHEMA.COLUMN_FIELD_PATHS ` +
      `WHERE table_name IN (${tables.map((_, index) => `@p${index}`).join(', ')}) AND field_path = column_name`,
    params: [...tables],
  }),
  schemaIsMissing: (error) => /not found: dataset/i.test(errorText(error)),
  readsTableMetadata: true,
  reportsLengthInColumns: false,
  // A BigQuery vector column holds an empty array where it has none.
  holdsVector: (column) => `ARRAY_LENGTH(${column}) > 0`,
  labelStatement: (schema, table, column, value) =>
    `ALTER TABLE ${quoteBqIdentifier(schema)}.${quoteBqIdentifier(table)} ` +
    `ALTER COLUMN ${quoteBqIdentifier(column)} SET OPTIONS (description = ${value})`,
  columnChanges: standardColumnChanges(quoteBqIdentifier),
  replacesInOneStatement: false,
  schemaOption: 'datasetId',
  contention: {
    attempts: 4,
    delayMs: 2_000,
    matches: (error) =>
      /concurrent update|could not serialize access|exceeded rate limits|too many table update/i.test(
        errorText(error)
      ),
  },
  labelsRideOnLoadJobs: true,
  readsBackAfterWrite: true,
  sqlType: async (column) => mapBigQueryType(column),
};

// ---------------------------------------------------------------------------------------------
// ClickHouse

/** A ClickHouse string literal: backslash escapes, so a name can't end it. */
function clickHouseLiteral(value: string): string {
  return `'${value
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t')
    .replace(/\0/g, '')}'`;
}

const clickHouseQualified = (schema: string, table: string) =>
  `${quoteClickHouseIdentifier(schema)}.${quoteClickHouseIdentifier(table)}`;

/**
 * ClickHouse keeps names exact, stores a vector as `Array(Float32)` of any length, and keeps
 * "no vector" as an empty array. A label is the column's comment. Each column change is one
 * plain `ALTER TABLE`.
 */
const clickHouseRules: VectorColumnRules = {
  tableKey: (name) => name,
  columnKey: (name) => name,
  columnName: (name) => name,
  quote: quoteClickHouseIdentifier,
  literal: clickHouseLiteral,
  qualified: clickHouseQualified,
  // The database is the schema. Values bind by name: the destination reads `{p0:String}`.
  readColumns: (schema, tables) => ({
    sql:
      'SELECT table AS table_name, name AS column_name, comment, type AS data_type ' +
      'FROM system.columns WHERE database = {p0:String} ' +
      `AND table IN (${tables.map((_, index) => `{p${index + 1}:String}`).join(', ')})`,
    params: [schema, ...tables],
  }),
  readsTableMetadata: false,
  reportsLengthInColumns: false,
  holdsVector: (column) => `length(${column}) > 0`,
  labelStatement: (schema, table, column, value) =>
    `ALTER TABLE ${clickHouseQualified(schema, table)} ` +
    // alter_sync = 2 waits for every replica, so the label read back is the label written.
    `COMMENT COLUMN ${quoteClickHouseIdentifier(column)} ${value} SETTINGS alter_sync = 2`,
  columnChanges: standardColumnChanges(quoteClickHouseIdentifier),
  blocksColumnChange: async (sql, schema, table, column) => {
    // A drop fails on a column with a vector index, and a rename drops the index and its length
    // check without saying so, so neither is made.
    const rows = await sql.query(
      'SELECT 1 AS found FROM system.data_skipping_indices WHERE database = {p0:String} ' +
        "AND table = {p1:String} AND type = 'vector_similarity' " +
        "AND (expr = {p2:String} OR expr = concat('`', {p2:String}, '`')) LIMIT 1",
      [schema, table, column]
    );
    return rows.length === 0
      ? undefined
      : 'it has a vector index, which a drop would fail on and a rename would remove with its length check';
  },
  replacesInOneStatement: false,
  schemaOption: 'database',
  labelsRideOnLoadJobs: false,
  readsBackAfterWrite: true,
  sqlType: async () => clickHouseVectorType,
};

// ---------------------------------------------------------------------------------------------
// Databricks

const backticked = (identifier: string) => {
  assertBacktickIdentifier(identifier, 'Databricks identifier');
  return `\`${identifier.replace(/`/g, '``')}\``;
};

const databricksQualified = (schema: string, table: string) =>
  `${backticked(schema.toLowerCase())}.${backticked(table.toLowerCase())}`;

/**
 * Databricks keeps table and column names in lower case, ignores case when it compares them, and
 * stores a vector as `ARRAY<FLOAT>`. A label is the column's comment. The statements run in the
 * destination's catalog (it runs `USE CATALOG` when it connects). A Delta table can drop or
 * rename a column only with column mapping, which Dogsled never turns on, so a move that needs
 * either is refused before it changes anything.
 */
const DATABRICKS_NO_COLUMN_CHANGES =
  "Databricks can't drop or rename a column of a Delta table unless the table has column " +
  'mapping, and Dogsled never turns that on because it cannot be undone';

const databricksRules: VectorColumnRules = {
  tableKey: (name) => name.toLowerCase(),
  columnKey: (name) => name.toLowerCase(),
  columnName: (name) => name,
  quote: backticked,
  literal: (value) => quoteDatabricksStringLiteral(value),
  qualified: databricksQualified,
  readColumns: (schema, tables, catalog) => {
    if (catalog === undefined) {
      throw new Error('Databricks needs its catalog to read column comments');
    }
    return {
      sql:
        'SELECT table_name, column_name, comment, data_type FROM system.information_schema.columns ' +
        `WHERE table_catalog = ? AND table_schema = ? AND lower(table_name) IN (${tables.map(() => '?').join(', ')})`,
      params: [
        catalog.toLowerCase(),
        schema.toLowerCase(),
        ...tables.map((table) => table.toLowerCase()),
      ],
    };
  },
  readsTableMetadata: false,
  reportsLengthInColumns: false,
  holdsVector: (column) => `size(${column}) > 0`,
  labelStatement: (schema, table, column, value) =>
    `ALTER TABLE ${databricksQualified(schema, table)} ` +
    `ALTER COLUMN ${backticked(column)} COMMENT ${value}`,
  refusesColumnChanges: DATABRICKS_NO_COLUMN_CHANGES,
  columnChanges: {
    drop: () => {
      throw new Error(DATABRICKS_NO_COLUMN_CHANGES);
    },
    add: (column, sqlType) => `ADD COLUMN ${backticked(column)} ${sqlType}`,
    rename: () => {
      throw new Error(DATABRICKS_NO_COLUMN_CHANGES);
    },
  },
  replacesInOneStatement: false,
  schemaOption: 'schema',
  labelsRideOnLoadJobs: false,
  readsBackAfterWrite: true,
  sqlType: async () => databricksVectorType,
};

export const VECTOR_COLUMN_RULES: Readonly<Record<VectorColumnDialect, VectorColumnRules>> = {
  snowflake: snowflakeRules,
  bigquery: bigQueryRules,
  postgres: postgresRules,
  clickhouse: clickHouseRules,
  databricks: databricksRules,
};

/** The warehouses whose destinations keep vector column labels. */
export const VECTOR_COLUMN_DIALECTS = Object.keys(VECTOR_COLUMN_RULES) as VectorColumnDialect[];
