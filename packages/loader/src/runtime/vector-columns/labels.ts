import {
  formatVectorColumnLabel,
  type SchemaColumn,
  type VectorColumnLabel,
} from '@bobsled-inc/protocol';

import { readVectorExtensionSchema } from '../destinations/postgres-vector.js';
import {
  VECTOR_COLUMN_RULES,
  vectorLength,
  type VectorColumnDialect,
  type VectorColumnRules,
} from './dialects.js';
import {
  boundComment,
  errorText,
  hasText,
  loadDescriptionOf,
  lowerKeys,
  MAX_COMMENT_CHARACTERS,
  storeLoadDescription,
  text,
} from './label-text.js';

export { VECTOR_COLUMN_DIALECTS, type VectorColumnDialect } from './dialects.js';
export { hasText, loadDescriptionOf };

/**
 * Vector column labels in the warehouse: a comment (PostgreSQL, Snowflake) or a description
 * (BigQuery) on each vector column that names the model and length of its vectors. Only runs
 * that a host gives vector column instructions read or write them.
 */

/**
 * Runs one statement on a destination's own connection. Placeholders are `$1` (PostgreSQL),
 * `?` (Snowflake) or `@p0` (BigQuery), and every value binds as text.
 */
export interface VectorColumnSql {
  readonly dialect: VectorColumnDialect;
  /** Databricks: the catalog that holds the tables, which its metadata query names. */
  readonly catalog?: string;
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

/** The key that tells tables apart: see `VectorColumnRules.tableKey`. */
export function tableKey(dialect: VectorColumnDialect, name: string): string {
  return VECTOR_COLUMN_RULES[dialect].tableKey(name);
}

/** The key that tells columns apart: see `VectorColumnRules.columnKey`. */
export function columnKey(dialect: VectorColumnDialect, name: string): string {
  return VECTOR_COLUMN_RULES[dialect].columnKey(name);
}

/** A column's name as the loader creates it: see `VectorColumnRules.columnName`. */
export function warehouseColumnName(dialect: VectorColumnDialect, name: string): string {
  return VECTOR_COLUMN_RULES[dialect].columnName(name);
}

/** The most tables one metadata query names, well below every warehouse's parameter limit. */
const TABLES_PER_QUERY = 1_000;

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

/**
 * Keep `label` on the column in the schema of every BigQuery load job of this run: a label,
 * or a working column's whole label text as the run read it, which keeps its watermark.
 */
export function setLoadDescription(column: SchemaColumn, label: VectorColumnLabel | string): void {
  storeLoadDescription(column, typeof label === 'string' ? label : formatVectorColumnLabel(label));
}

export class VectorLabelStore {
  private readonly rules: VectorColumnRules;

  constructor(
    private readonly sql: VectorColumnSql,
    private readonly wait: (milliseconds: number) => Promise<void> = (milliseconds) =>
      new Promise((resolve) => setTimeout(resolve, milliseconds))
  ) {
    this.rules = VECTOR_COLUMN_RULES[sql.dialect];
  }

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
    const rules = this.rules;
    const requested = new Map<string, string>();
    for (const table of tables) {
      if (!requested.has(rules.tableKey(table))) requested.set(rules.tableKey(table), table);
    }
    const add = (
      table: string | null,
      name: string | null,
      comment: string | null,
      type: string | null
    ): void => {
      if (table === null || name === null) return;
      const key = requested.get(rules.tableKey(table));
      if (key === undefined) return;
      const columns = found.get(key) ?? new Map<string, ExistingColumn>();
      columns.set(rules.columnKey(name), {
        table,
        name,
        comment: comment === null ? null : boundComment(comment),
        ...(comment !== null && comment.length > MAX_COMMENT_CHARACTERS + 1
          ? { commentCut: true }
          : {}),
        ...(rules.reportsLengthInColumns ? { dimensions: vectorLength(type) } : {}),
      });
      found.set(key, columns);
    };
    const query = rules.readColumns(schema, tables, this.sql.catalog);
    let rows: Record<string, unknown>[];
    try {
      rows = await this.sql.query(query.sql, query.params);
    } catch (error) {
      if (rules.schemaIsMissing?.(error)) return;
      throw error;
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

  /** The reason why a column can't be dropped or renamed, or `undefined`. Reads only. */
  async columnChangeRefusal(
    schema: string,
    table: string,
    column: string
  ): Promise<string | undefined> {
    return (
      this.rules.refusesColumnChanges ??
      (await this.rules.blocksColumnChange?.(this.sql, schema, table, column))
    );
  }

  /**
   * The vector lengths of a table's columns, keyed by `columnKey`, from a query other than
   * the metadata query, for a warehouse whose metadata query reports a vector column without
   * its length (Snowflake: DESCRIBE TABLE). `table` is the name the warehouse uses.
   */
  async readVectorLengths(schema: string, table: string): Promise<Map<string, number>> {
    return (await this.rules.readVectorLengths?.(this.sql, schema, table)) ?? new Map();
  }

  /**
   * Whether any row of a column holds a vector, from one probe that stops at the first such
   * row on PostgreSQL and Snowflake. On BigQuery it bills a scan of the column. `table` and
   * `column` are the names the warehouse uses.
   */
  async holdsVector(schema: string, table: string, column: string): Promise<boolean> {
    const holds = this.rules.holdsVector(this.rules.quote(column));
    const rows = await this.sql.query(
      `SELECT 1 AS n FROM ${this.rules.qualified(schema, table)} WHERE ${holds} LIMIT 1`
    );
    return rows.length > 0;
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
    const value = this.rules.literal(formatVectorColumnLabel(label));
    const statement = this.rules.labelStatement(schema, table, column, value, replacing);
    try {
      await this.execute(statement);
    } catch (error) {
      if (
        this.rules.labelConflict !== undefined &&
        errorText(error).includes(this.rules.labelConflict)
      ) {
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
    if (!this.rules.readsTableMetadata || !this.sql.tableColumns) {
      return (await this.readColumns(schema, [table])).get(table);
    }
    const fields = await this.sql.tableColumns(schema, table);
    if (fields === null) return undefined;
    return new Map(
      fields.map((field) => [
        this.rules.columnKey(field.name),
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
    await this.alter(schema, table, this.rules.columnChanges.drop(column), expect);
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
    const { drop, add } = this.rules.columnChanges;
    if (this.rules.replacesInOneStatement) {
      await this.alter(schema, table, `${drop(column)}, ${add(column, sqlType)}`, expect);
      return;
    }
    await this.alter(schema, table, drop(column), expect);
    try {
      await this.execute(
        `ALTER TABLE ${this.rules.qualified(schema, table)} ${add(column, sqlType)}`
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
    await this.alter(schema, table, this.rules.columnChanges.rename(from, to), expect);
  }

  private async alter(
    schema: string,
    table: string,
    change: string,
    expect: MoveExpectation
  ): Promise<void> {
    const checked = this.rules.checkedChange;
    if (checked === undefined) {
      await this.execute(`ALTER TABLE ${this.rules.qualified(schema, table)} ${change}`);
      return;
    }
    try {
      await this.execute(checked.statement(schema, table, expect, change));
    } catch (error) {
      if (errorText(error).includes(checked.conflict)) throw new VectorMoveConflictError();
      throw error;
    }
  }

  /** Run a statement; where the warehouse meets concurrent table updates, again after one. */
  private async execute(statement: string): Promise<void> {
    const contention = this.rules.contention;
    for (let attempt = 1; ; attempt += 1) {
      try {
        await this.sql.query(statement);
        return;
      } catch (error) {
        if (
          contention === undefined ||
          !contention.matches(error) ||
          attempt >= contention.attempts
        ) {
          throw error;
        }
        await this.wait(contention.delayMs * attempt);
      }
    }
  }
}
