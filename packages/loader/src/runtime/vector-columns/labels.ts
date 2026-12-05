import {
  formatVectorColumnLabel,
  type SchemaColumn,
  type VectorColumnLabel,
} from '@bobsled-inc/protocol';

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
}

/** A column as the warehouse names it, with its comment or description. */
export interface ExistingColumn {
  /** The table's and the column's names in the warehouse, which can differ in case. */
  table: string;
  name: string;
  comment: string | null;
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

/** Keep `label` on the column in the schema of every BigQuery load job of this run. */
export function setLoadDescription(column: SchemaColumn, label: VectorColumnLabel): void {
  loadDescriptions.set(column, formatVectorColumnLabel(label));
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
  if (dialect === 'bigquery') return `\`${identifier.replace(/[`\\]/g, '\\$&')}\``;
  return `"${identifier.replace(/"/g, '""')}"`;
}

/** A string literal for a label; a label holds printable ASCII only. */
function literal(dialect: VectorColumnDialect, value: string): string {
  switch (dialect) {
    case 'postgres':
      return `'${value.replace(/'/g, "''")}'`;
    case 'snowflake':
      return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
    case 'bigquery':
      return `"${value.replace(/[\\"]/g, '\\$&')}"`;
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
   * The columns of the given tables with their comments, in one metadata query, keyed by
   * table and then by lower-case column name. A missing table has no entry. Reads only.
   */
  async readColumns(
    schema: string,
    tables: readonly string[]
  ): Promise<Map<string, Map<string, ExistingColumn>>> {
    const found = new Map<string, Map<string, ExistingColumn>>();
    if (tables.length === 0) return found;
    const add = (table: string | null, name: string | null, comment: string | null): void => {
      if (table === null || name === null) return;
      const key =
        tables.find((candidate) => candidate.toLowerCase() === table.toLowerCase()) ?? table;
      const columns = found.get(key) ?? new Map<string, ExistingColumn>();
      columns.set(name.toLowerCase(), { table, name, comment });
      found.set(key, columns);
    };
    let rows: Record<string, unknown>[];
    switch (this.dialect) {
      case 'postgres':
        rows = await this.sql.query(
          'SELECT c.relname AS table_name, a.attname AS column_name, ' +
            'pg_catalog.col_description(a.attrelid, a.attnum) AS comment ' +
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
          if (/not found: dataset/i.test(errorText(error))) return found;
          throw error;
        }
        break;
    }
    for (const raw of rows) {
      const row = lowerKeys(raw);
      add(text(row['table_name']), text(row['column_name']), text(row['comment']));
    }
    return found;
  }

  /**
   * Write a column's label. `table` and `column` are the names the warehouse uses, as
   * `readColumns` returns them. On BigQuery this is a DDL statement; call it only when a
   * column is created, adopted, or lost its label.
   */
  async writeLabel(
    schema: string,
    table: string,
    column: string,
    label: VectorColumnLabel
  ): Promise<void> {
    const value = literal(this.dialect, formatVectorColumnLabel(label));
    const statement =
      this.dialect === 'bigquery'
        ? `ALTER TABLE ${quote('bigquery', schema)}.${quote('bigquery', table)} ` +
          `ALTER COLUMN ${quote('bigquery', column)} SET OPTIONS (description = ${value})`
        : `COMMENT ON COLUMN ${quote(this.dialect, this.dialect === 'snowflake' ? schema.toUpperCase() : schema)}.` +
          `${quote(this.dialect, table)}.${quote(this.dialect, column)} IS ${value}`;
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
