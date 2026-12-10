import {
  formatVectorColumnLabel,
  type SchemaColumn,
  type VectorColumnLabel,
} from '@bobsled-inc/protocol';

import { quoteBqIdentifier } from '../destinations/bigquery-identifiers.js';
import { readVectorExtensionSchema } from '../destinations/postgres-vector.js';

/**
 * Vector column labels in the warehouse: a comment (PostgreSQL, Snowflake) or a description
 * (BigQuery) on each vector column that names the model and length of its vectors. Only runs
 * that a host gives vector column instructions read or write them.
 */

export type VectorColumnDialect = 'snowflake' | 'bigquery' | 'postgres';

/**
 * Runs one statement on a destination's own connection. Placeholders are `$1` (PostgreSQL),
 * `?` (Snowflake) or `@p0` (BigQuery), and every value binds as text.
 */
export interface VectorColumnSql {
  readonly dialect: VectorColumnDialect;
  query(sql: string, params?: readonly string[]): Promise<Record<string, unknown>[]>;
  /**
   * BigQuery: a table's top-level columns and their descriptions from the table's metadata,
   * which shows a change at once; `null` when the table doesn't exist. `INFORMATION_SCHEMA`
   * can lag behind a DDL statement.
   */
  tableColumns?(
    schema: string,
    table: string
  ): Promise<Array<{ name: string; description: string | null }> | null>;
}

/** A column as the warehouse names it, with its comment or description. */
export interface ExistingColumn {
  /** The table's and the column's names in the warehouse, which can differ in case. */
  table: string;
  name: string;
  comment: string | null;
  /** `comment` holds only part of a longer comment (`boundComment`). */
  commentCut?: boolean;
  /** The column's vector length, when the metadata query reports it (PostgreSQL). */
  dimensions?: number | null;
}

/**
 * The key that tells tables apart: the Snowflake loader upper-cases names, and PostgreSQL and
 * BigQuery keep table names exact.
 */
export function tableKey(dialect: VectorColumnDialect, name: string): string {
  return dialect === 'snowflake' ? name.toUpperCase() : name;
}

/**
 * The key that tells columns apart: PostgreSQL keeps quoted names exact, and Snowflake and
 * BigQuery column names ignore case.
 */
export function columnKey(dialect: VectorColumnDialect, name: string): string {
  return dialect === 'postgres' ? name : name.toLowerCase();
}

/**
 * A column's name as the loader creates it: the Snowflake loader upper-cases names, and
 * PostgreSQL and BigQuery keep them. A rename must give the name the loader will look for.
 */
export function warehouseColumnName(dialect: VectorColumnDialect, name: string): string {
  return dialect === 'snowflake' ? name.toUpperCase() : name;
}

/** A vector type's length; `0` for a PostgreSQL `vector` without a declared length. */
function vectorLength(type: string | null): number | null {
  if (type !== null && /^vector$/i.test(type.trim())) return 0;
  const match = type ? /^vector\(\s*(?:float\s*,\s*)?(\d+)\s*\)$/i.exec(type.trim()) : null;
  return match ? Number(match[1]) : null;
}

/** The most tables one metadata query names, well below every warehouse's parameter limit. */
const TABLES_PER_QUERY = 1_000;

/**
 * The most characters of a comment kept in memory. A label is far shorter, so a longer
 * comment is someone else's text either way.
 */
const MAX_COMMENT_CHARACTERS = 512;

/**
 * The characters of a blank comment, which holds nothing to keep. The same in the label
 * write's SQL and in TypeScript: ASCII whitespace only.
 */
const BLANK_CHARACTERS = ' \\t\\n\\r\\f\\v';
const BLANK = new RegExp(`^[${BLANK_CHARACTERS}]*$`);
const NOT_BLANK = new RegExp(`[^${BLANK_CHARACTERS}]`);

/** Whether a comment holds text: an empty or blank comment holds nothing to keep. */
export function hasText(comment: string | null): boolean {
  return comment !== null && !BLANK.test(comment);
}

/** The name of the dollar quote of the PostgreSQL block that writes a label. */
const POSTGRES_BLOCK_TAG = 'dogsled_vector_label';

/** A PostgreSQL label write found a comment other than an empty one or the same label. */
export class VectorLabelConflictError extends Error {
  constructor() {
    super('The vector column got another comment while the run was labelling it.');
    this.name = 'VectorLabelConflictError';
  }
}

/**
 * A PostgreSQL move change found the table other than the run read it just before: another
 * run changed it, so the change wasn't made.
 */
export class VectorMoveConflictError extends Error {
  constructor() {
    super('The vector column or its working column changed while the run was moving it.');
    this.name = 'VectorMoveConflictError';
  }
}

/**
 * Snowflake or BigQuery dropped a column and couldn't add it again, so the table is without it.
 * `cause` holds the warehouse's error.
 */
export class VectorColumnReAddError extends Error {
  constructor(
    readonly column: string,
    readonly sqlType: string,
    options: { cause: unknown }
  ) {
    super('The vector column was dropped, and adding it again failed.', options);
    this.name = 'VectorColumnReAddError';
  }
}

/**
 * What a move change expects to find, as the run read the table just before: each column the
 * decision read, with its comment (`undefined` when the column is missing), and a column that
 * must hold no vector.
 */
export interface MoveExpectation {
  /** Each column's comment as read, `undefined` for no column; `cut` when it was only a part. */
  columns: ReadonlyArray<{ name: string; comment: string | null | undefined; cut?: boolean }>;
  emptyColumn?: string;
}

/** Statements that meet a concurrent table update on BigQuery try this many times. */
const BIGQUERY_ATTEMPTS = 4;
const BIGQUERY_RETRY_MS = 2_000;

/** Labels that a BigQuery load job keeps on the schema it writes, so a full refresh keeps them. */
const loadDescriptions = new WeakMap<SchemaColumn, string>();

/** The description a BigQuery load job writes for a SCHEMA column, when it has a label. */
export function loadDescriptionOf(column: SchemaColumn): string | undefined {
  return loadDescriptions.get(column);
}

/**
 * Keep `label` on the column in the schema of every BigQuery load job of this run: a label,
 * or a working column's whole label text as the run read it, which keeps its watermark.
 */
export function setLoadDescription(column: SchemaColumn, label: VectorColumnLabel | string): void {
  loadDescriptions.set(column, typeof label === 'string' ? label : formatVectorColumnLabel(label));
}

function placeholders(dialect: VectorColumnDialect, count: number, offset = 0): string {
  return Array.from({ length: count }, (_, index) =>
    dialect === 'postgres'
      ? `$${offset + index + 1}`
      : dialect === 'snowflake'
        ? '?'
        : `@p${offset + index}`
  ).join(', ');
}

function quote(dialect: VectorColumnDialect, identifier: string): string {
  if (dialect === 'bigquery') return quoteBqIdentifier(identifier);
  return `"${identifier.replace(/"/g, '""')}"`;
}

/**
 * A string literal. PostgreSQL gets an escape string, which reads the same whatever
 * `standard_conforming_strings` is set to, so a backslash in a name can't end it.
 */
function literal(dialect: VectorColumnDialect, value: string): string {
  switch (dialect) {
    case 'postgres':
      return `E'${value.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
    case 'snowflake':
      return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
    case 'bigquery':
      // A quoted BigQuery string can't hold a line break, which a working column's label has.
      return `"${value.replace(/[\\"]/g, '\\$&').replace(/\n/g, '\\n')}"`;
  }
}

function lowerKeys(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(row).map(([name, value]) => [name.toLowerCase(), value])
  );
}

function text(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object' && 'value' in value) {
    return String((value as { value: unknown }).value);
  }
  return String(value);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isBigQueryContention(error: unknown): boolean {
  return /concurrent update|could not serialize access|exceeded rate limits|too many table update/i.test(
    errorText(error)
  );
}

const POSTGRES_CONFLICT = 'dogsled vector column label conflict';
const POSTGRES_MOVE_CONFLICT = 'dogsled vector column move conflict';

/** A PostgreSQL block's dollar quote: one that none of the block's quoted values contains. */
function dollarQuoted(block: string): string {
  let tag = `$${POSTGRES_BLOCK_TAG}$`;
  for (let suffix = 1; block.includes(tag); suffix += 1) tag = `$${POSTGRES_BLOCK_TAG}_${suffix}$`;
  return `${tag} ${block} ${tag}`;
}

/** The advisory lock that every Dogsled label write and move change of a table takes. */
function postgresTableLock(qualified: string): string {
  return `PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(${literal('postgres', `dogsled-vector-label:${qualified}`)})); `;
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
  const qualified = `${quote('postgres', schema)}.${quote('postgres', table)}`;
  const block =
    'DECLARE existing text; BEGIN ' +
    postgresTableLock(qualified) +
    'SELECT pg_catalog.col_description(a.attrelid, a.attnum) INTO existing ' +
    `FROM pg_catalog.pg_attribute a WHERE a.attrelid = ${literal('postgres', qualified)}::regclass ` +
    `AND a.attname = ${literal('postgres', column)} AND NOT a.attisdropped; ` +
    `IF coalesce(existing, '') !~ ${literal('postgres', `^[${BLANK_CHARACTERS}]*$`)} ` +
    `AND existing <> ${value}${replacing === undefined ? '' : ` AND existing <> ${literal('postgres', replacing)}`} THEN ` +
    `RAISE EXCEPTION '${POSTGRES_CONFLICT}'; END IF; ` +
    `COMMENT ON COLUMN ${qualified}.${quote('postgres', column)} IS ${value}; END`;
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
  const qualified = `${quote('postgres', schema)}.${quote('postgres', table)}`;
  const raise = `RAISE EXCEPTION '${POSTGRES_MOVE_CONFLICT}'; END IF; `;
  const checks = expect.columns.map(({ name, comment, cut }) => {
    const read =
      'present := false; existing := NULL; ' +
      'SELECT true, pg_catalog.col_description(a.attrelid, a.attnum) INTO present, existing ' +
      `FROM pg_catalog.pg_attribute a WHERE a.attrelid = ${literal('postgres', qualified)}::regclass ` +
      `AND a.attname = ${literal('postgres', name)} AND NOT a.attisdropped; `;
    if (comment === undefined) return `${read}IF coalesce(present, false) THEN ${raise}`;
    const missing = 'NOT coalesce(present, false)';
    if (comment === null || !hasText(comment)) {
      return (
        `${read}IF ${missing} OR coalesce(existing, '') !~ ` +
        `${literal('postgres', `^[${BLANK_CHARACTERS}]*$`)} THEN ${raise}`
      );
    }
    // A comment the run kept only the start of is someone else's text: it must still be long.
    if (cut === true || comment.length > MAX_COMMENT_CHARACTERS) {
      return `${read}IF ${missing} OR coalesce(char_length(existing), 0) <= ${MAX_COMMENT_CHARACTERS} THEN ${raise}`;
    }
    return `${read}IF ${missing} OR existing IS DISTINCT FROM ${literal('postgres', comment)} THEN ${raise}`;
  });
  const empty =
    expect.emptyColumn === undefined
      ? ''
      : `IF EXISTS (SELECT 1 FROM ${qualified} WHERE ${quote('postgres', expect.emptyColumn)} IS NOT NULL) THEN ${raise}`;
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

/**
 * At most `MAX_COMMENT_CHARACTERS + 1` characters of a comment, which keep what matters: the
 * whole of a comment short enough to be a label, and whether a longer one holds text. A long
 * comment that starts with blanks keeps one blank and then the text after them, so its start
 * is no label either.
 */
function boundComment(comment: string): string {
  if (comment.length <= MAX_COMMENT_CHARACTERS + 1) return comment;
  const start = comment.search(NOT_BLANK);
  return start <= 0
    ? comment.slice(0, MAX_COMMENT_CHARACTERS + 1)
    : ` ${comment.slice(start, start + MAX_COMMENT_CHARACTERS)}`;
}

export class VectorLabelStore {
  constructor(
    private readonly sql: VectorColumnSql,
    private readonly wait: (milliseconds: number) => Promise<void> = (milliseconds) =>
      new Promise((resolve) => setTimeout(resolve, milliseconds))
  ) {}

  get dialect(): VectorColumnDialect {
    return this.sql.dialect;
  }

  /**
   * PostgreSQL: the schema of the pgvector extension, which a vector column's type is written
   * with, or `undefined` when the database has none. Reads only.
   */
  async vectorExtensionSchema(): Promise<string | undefined> {
    return readVectorExtensionSchema((statement) => this.sql.query(statement));
  }

  /**
   * The columns of the given tables with their comments, in one metadata query, keyed by
   * the requested table name and then by `columnKey`. A missing table has no entry. Reads
   * only.
   */
  async readColumns(
    schema: string,
    tables: readonly string[]
  ): Promise<Map<string, Map<string, ExistingColumn>>> {
    const found = new Map<string, Map<string, ExistingColumn>>();
    for (let start = 0; start < tables.length; start += TABLES_PER_QUERY) {
      await this.readSomeColumns(schema, tables.slice(start, start + TABLES_PER_QUERY), found);
    }
    return found;
  }

  private async readSomeColumns(
    schema: string,
    tables: readonly string[],
    found: Map<string, Map<string, ExistingColumn>>
  ): Promise<void> {
    const dialect = this.dialect;
    const requested = new Map<string, string>();
    for (const table of tables) {
      if (!requested.has(tableKey(dialect, table))) requested.set(tableKey(dialect, table), table);
    }
    const add = (
      table: string | null,
      name: string | null,
      comment: string | null,
      type: string | null
    ): void => {
      if (table === null || name === null) return;
      const key = requested.get(tableKey(dialect, table));
      if (key === undefined) return;
      const columns = found.get(key) ?? new Map<string, ExistingColumn>();
      columns.set(columnKey(dialect, name), {
        table,
        name,
        comment: comment === null ? null : boundComment(comment),
        ...(comment !== null && comment.length > MAX_COMMENT_CHARACTERS + 1
          ? { commentCut: true }
          : {}),
        ...(dialect === 'postgres' ? { dimensions: vectorLength(type) } : {}),
      });
      found.set(key, columns);
    };
    let rows: Record<string, unknown>[];
    switch (this.dialect) {
      case 'postgres':
        rows = await this.sql.query(
          'SELECT c.relname AS table_name, a.attname AS column_name, ' +
            'pg_catalog.col_description(a.attrelid, a.attnum) AS comment, ' +
            'pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type ' +
            'FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON a.attrelid = c.oid ' +
            'JOIN pg_catalog.pg_namespace n ON c.relnamespace = n.oid ' +
            `WHERE n.nspname = $1 AND c.relname IN (${placeholders('postgres', tables.length, 1)}) ` +
            "AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped",
          [schema, ...tables]
        );
        break;
      case 'snowflake':
        rows = await this.sql.query(
          'SELECT TABLE_NAME, COLUMN_NAME, COMMENT FROM INFORMATION_SCHEMA.COLUMNS ' +
            `WHERE TABLE_SCHEMA = ? AND UPPER(TABLE_NAME) IN (${placeholders('snowflake', tables.length)})`,
          [schema.toUpperCase(), ...tables.map((table) => table.toUpperCase())]
        );
        break;
      case 'bigquery':
        try {
          rows = await this.sql.query(
            'SELECT table_name, column_name, description AS comment ' +
              `FROM ${quote('bigquery', schema)}.INFORMATION_SCHEMA.COLUMN_FIELD_PATHS ` +
              `WHERE table_name IN (${placeholders('bigquery', tables.length)}) AND field_path = column_name`,
            tables
          );
        } catch (error) {
          if (/not found: dataset/i.test(errorText(error))) return;
          throw error;
        }
        break;
    }
    for (const raw of rows) {
      const row = lowerKeys(raw);
      add(
        text(row['table_name']),
        text(row['column_name']),
        text(row['comment']),
        text(row['data_type'])
      );
    }
  }

  /**
   * The vector lengths of a Snowflake table's columns, keyed by `columnKey`, from DESCRIBE
   * TABLE: INFORMATION_SCHEMA reports a vector column without its length. `table` is the name
   * the warehouse uses.
   */
  async readSnowflakeVectorLengths(schema: string, table: string): Promise<Map<string, number>> {
    const rows = await this.sql.query(
      `DESCRIBE TABLE ${quote('snowflake', schema.toUpperCase())}.${quote('snowflake', table)}`
    );
    const lengths = new Map<string, number>();
    for (const raw of rows) {
      const row = lowerKeys(raw);
      const name = text(row['name']);
      const length = vectorLength(text(row['type']));
      if (name !== null && length !== null) lengths.set(columnKey('snowflake', name), length);
    }
    return lengths;
  }

  /**
   * Whether any row of a column holds a vector, from one probe that stops at the first such
   * row on PostgreSQL and Snowflake. On BigQuery it bills a scan of the column. `table` and
   * `column` are the names the warehouse uses. A BigQuery vector column holds an empty array
   * where it has none.
   */
  async holdsVector(schema: string, table: string, column: string): Promise<boolean> {
    const dialect = this.dialect;
    const holds =
      dialect === 'bigquery'
        ? `ARRAY_LENGTH(${quote(dialect, column)}) > 0`
        : `${quote(dialect, column)} IS NOT NULL`;
    const rows = await this.sql.query(
      `SELECT 1 AS n FROM ${this.qualified(schema, table)} WHERE ${holds} LIMIT 1`
    );
    return rows.length > 0;
  }

  private qualified(schema: string, table: string): string {
    const dialect = this.dialect;
    return dialect === 'snowflake'
      ? `${quote(dialect, schema.toUpperCase())}.${quote(dialect, table)}`
      : `${quote(dialect, schema)}.${quote(dialect, table)}`;
  }

  /**
   * Write a column's label. `table` and `column` are the names the warehouse uses, as
   * `readColumns` returns them. On BigQuery this is a DDL statement; call it only when a
   * column is created, adopted, or lost its label. On PostgreSQL the write holds a lock for
   * the table and happens only over an empty comment, the same label, or `replacing`;
   * otherwise it throws `VectorLabelConflictError`.
   */
  async writeLabel(
    schema: string,
    table: string,
    column: string,
    label: VectorColumnLabel,
    replacing?: string
  ): Promise<void> {
    const value = literal(this.dialect, formatVectorColumnLabel(label));
    const statement =
      this.dialect === 'bigquery'
        ? `ALTER TABLE ${quote('bigquery', schema)}.${quote('bigquery', table)} ` +
          `ALTER COLUMN ${quote('bigquery', column)} SET OPTIONS (description = ${value})`
        : this.dialect === 'postgres'
          ? postgresLabelBlock(schema, table, column, value, replacing)
          : `COMMENT ON COLUMN ${quote('snowflake', schema.toUpperCase())}.` +
            `${quote('snowflake', table)}.${quote('snowflake', column)} IS ${value}`;
    try {
      await this.execute(statement);
    } catch (error) {
      if (this.dialect === 'postgres' && errorText(error).includes(POSTGRES_CONFLICT)) {
        throw new VectorLabelConflictError();
      }
      throw error;
    }
  }

  /**
   * The columns of one table, keyed by `columnKey`; `undefined` when the table doesn't exist.
   * On BigQuery from the table's metadata, which a DDL statement just before shows at once.
   */
  async readTable(schema: string, table: string): Promise<Map<string, ExistingColumn> | undefined> {
    if (this.dialect !== 'bigquery' || !this.sql.tableColumns) {
      return (await this.readColumns(schema, [table])).get(table);
    }
    const fields = await this.sql.tableColumns(schema, table);
    if (fields === null) return undefined;
    return new Map(
      fields.map((field) => [
        columnKey('bigquery', field.name),
        {
          table,
          name: field.name,
          comment: field.description === null ? null : boundComment(field.description),
          ...(field.description !== null && field.description.length > MAX_COMMENT_CHARACTERS + 1
            ? { commentCut: true }
            : {}),
        },
      ])
    );
  }

  /**
   * Drop a column. `table` and `column` are the names the warehouse uses. On PostgreSQL the
   * change and a check that the table is still as `expect` says run as one transaction, which
   * waits at most five seconds for each lock, so a long query on the table fails the statement
   * rather than holding the run; a changed table throws `VectorMoveConflictError`. Snowflake and
   * BigQuery make the change without that check.
   */
  async dropColumn(
    schema: string,
    table: string,
    column: string,
    expect: MoveExpectation
  ): Promise<void> {
    await this.alter(schema, table, `DROP COLUMN ${this.quoteColumn(column)}`, expect);
  }

  /**
   * Drop a column and add it again at once, with `sqlType` as the destination maps it, so that
   * the table has no time without the column in the table's own view of its schema. PostgreSQL
   * does both in the one checked statement of `dropColumn`; Snowflake and BigQuery drop and then
   * add. The new column has no comment.
   */
  async replaceColumn(
    schema: string,
    table: string,
    column: string,
    sqlType: string,
    expect: MoveExpectation
  ): Promise<void> {
    const name = this.quoteColumn(column);
    if (this.dialect === 'postgres') {
      await this.alter(schema, table, `DROP COLUMN ${name}, ADD COLUMN ${name} ${sqlType}`, expect);
      return;
    }
    await this.alter(schema, table, `DROP COLUMN ${name}`, expect);
    try {
      await this.execute(
        `ALTER TABLE ${this.qualified(schema, table)} ADD COLUMN ${name} ${sqlType}`
      );
    } catch (error) {
      throw new VectorColumnReAddError(column, sqlType, { cause: error });
    }
  }

  /** Rename a column, as `dropColumn` does its work. */
  async renameColumn(
    schema: string,
    table: string,
    from: string,
    to: string,
    expect: MoveExpectation
  ): Promise<void> {
    await this.alter(
      schema,
      table,
      `RENAME COLUMN ${this.quoteColumn(from)} TO ${this.quoteColumn(to)}`,
      expect
    );
  }

  private quoteColumn(column: string): string {
    return quote(this.dialect, column);
  }

  private async alter(
    schema: string,
    table: string,
    change: string,
    expect: MoveExpectation
  ): Promise<void> {
    if (this.dialect !== 'postgres') {
      await this.execute(`ALTER TABLE ${this.qualified(schema, table)} ${change}`);
      return;
    }
    try {
      await this.execute(postgresMoveBlock(schema, table, expect, change));
    } catch (error) {
      if (errorText(error).includes(POSTGRES_MOVE_CONFLICT)) throw new VectorMoveConflictError();
      throw error;
    }
  }

  /** Run a statement; on BigQuery, again after a concurrent table update. */
  private async execute(statement: string): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await this.sql.query(statement);
        return;
      } catch (error) {
        if (
          this.dialect !== 'bigquery' ||
          !isBigQueryContention(error) ||
          attempt >= BIGQUERY_ATTEMPTS
        ) {
          throw error;
        }
        await this.wait(BIGQUERY_RETRY_MS * attempt);
      }
    }
  }
}
