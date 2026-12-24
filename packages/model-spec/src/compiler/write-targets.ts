/**
 * Write targets: what a planned SQL statement writes, as data.
 *
 * Core builds every relation name it writes, so it can say which relations,
 * schemas and databases each statement creates, changes or drops without
 * anyone parsing the SQL. A caller that must keep writes inside a namespace
 * checks these targets and refuses any statement whose writes are `unknown`.
 */

import {
  caseName,
  getCanonicalDialect,
  quoteIdentifier,
  resolveDialectProfile,
  type SupportedDialect,
} from './dialect.js';
import { expressionSyntaxVariants } from './sql-expression-syntax.js';

/** What a statement does to a relation. */
export type RelationWriteAction =
  'create' | 'replace' | 'insert' | 'merge' | 'update' | 'delete' | 'truncate' | 'alter' | 'drop';

/** What a statement does to a schema or database. */
export type NamespaceWriteAction = 'create' | 'drop';

export type RelationObjectType = 'table' | 'view' | 'materialized_view' | 'dynamic_table';

/**
 * A relation name as Core resolved it for the dialect. Identifiers are
 * unquoted and case-folded exactly as they appear in the SQL.
 */
export interface RelationName {
  /**
   * Database, BigQuery project, Databricks catalog, or the ClickHouse or MySQL
   * database. Absent when the SQL does not name one, so the connection's
   * default applies.
   */
  database?: string;
  /**
   * Schema, or BigQuery dataset. Absent on ClickHouse and MySQL, which have no
   * schema level: their one namespace is reported as `database`.
   */
  schema?: string;
  name: string;
}

export interface RelationWriteTarget extends RelationName {
  kind: 'relation';
  action: RelationWriteAction;
  objectType: RelationObjectType;
  /**
   * Set on a `drop` that uses `CASCADE`: dependents of this relation, in any
   * schema, are also dropped and are not listed.
   */
  cascade?: true;
}

export interface SchemaWriteTarget {
  kind: 'schema';
  action: NamespaceWriteAction;
  /** Absent when the SQL leaves the database to the connection default. */
  database?: string;
  schema: string;
}

/** A database-level namespace: the ClickHouse or MySQL database. */
export interface DatabaseWriteTarget {
  kind: 'database';
  action: NamespaceWriteAction;
  database: string;
}

export type WriteTarget = RelationWriteTarget | SchemaWriteTarget | DatabaseWriteTarget;

/**
 * The writes of one statement. `known` with no targets means the statement
 * writes nothing (for example `BEGIN;`). `unknown` means Core did not build
 * the statement's write targets, such as a free-SQL hook, and a caller that
 * must know every write has to refuse it.
 */
export type StatementWrites =
  { status: 'known'; targets: WriteTarget[] } | { status: 'unknown'; reason: string };

/** A generated statement together with its writes. */
export interface StatementWithWrites {
  sql: string;
  writes: StatementWrites;
}

export function knownWrites(...targets: WriteTarget[]): StatementWrites {
  return { status: 'known', targets };
}

export function unknownWrites(reason: string): StatementWrites {
  return { status: 'unknown', reason };
}

/**
 * Resolve the parts of a relation name the way {@link buildFqNameWithDatabase}
 * renders them. `formatRelationName` turns the result back into SQL the
 * warehouse reads the same way.
 *
 * BigQuery reads a dotted backtick identifier as a path, so a dataset written
 * `proj.ds` names dataset `ds` in project `proj`: it is reported as database
 * `proj`, schema `ds`. A dotted BigQuery dataset that does not split into one
 * project and one dataset, or that comes with a separate database, is left as
 * written; {@link ambiguousNamespaceReason} says why its writes are unknown.
 */
export function resolveRelationName(
  schema: string,
  name: string,
  dialect: SupportedDialect,
  database?: string
): RelationName {
  return { ...resolveNamespace(schema, dialect, database), name: caseName(name, dialect) };
}

/**
 * Why writes to this namespace are unknown, or undefined when Core knows the
 * namespace. BigQuery reads `a.b.c` as three path parts and `db`.`proj.ds` as
 * four, so Core cannot say which project and dataset such a name writes. The
 * SQL is left as it is; only the writes are unknown.
 */
export function ambiguousNamespaceReason(
  schema: string,
  dialect: SupportedDialect,
  database?: string
): string | undefined {
  if (getCanonicalDialect(dialect) !== 'bigquery' || !schema.includes('.')) return undefined;
  const parts = schema.split('.');
  if (!database && parts.length === 2 && parts.every((part) => part !== '')) return undefined;
  return `Ambiguous BigQuery namespace: dataset "${schema}"${
    database ? ` with database "${database}"` : ''
  } does not name one project and one dataset, so Core does not know what the SQL writes.`;
}

/**
 * The namespace part of a relation name. `database_table` dialects
 * (ClickHouse, MySQL) have one namespace, a database: without a database the
 * schema value fills that position. An empty database counts as absent, as in
 * `buildFqNameWithDatabase`.
 */
function resolveNamespace(
  schema: string,
  dialect: SupportedDialect,
  database?: string
): { database?: string; schema?: string } {
  switch (resolveDialectProfile(dialect).fqnStyle) {
    case 'database_schema_table': {
      const folded = caseName(schema, dialect);
      if (
        getCanonicalDialect(dialect) === 'bigquery' &&
        folded.includes('.') &&
        ambiguousNamespaceReason(schema, dialect, database) === undefined
      ) {
        const [project, dataset] = folded.split('.');
        return { database: project!, schema: dataset! };
      }
      return database
        ? { database: caseName(database, dialect), schema: folded }
        : { schema: folded };
    }
    case 'database_table':
      return { database: caseName(database || schema, dialect) };
    case 'schema_table':
      // Postgres-family targets ignore the database (single-database connection).
      return { schema: caseName(schema, dialect) };
  }
}

/** Render a relation name as quoted SQL for the dialect. */
export function formatRelationName(relation: RelationName, dialect: SupportedDialect): string {
  return [relation.database, relation.schema, relation.name]
    .filter((part): part is string => part !== undefined)
    .map((part) => quoteIdentifier(part, dialect))
    .join('.');
}

/** The relation target for a model's own relation. */
export function relationTarget(
  relation: RelationName,
  action: RelationWriteAction,
  objectType: RelationObjectType
): RelationWriteTarget {
  return { kind: 'relation', action, objectType, ...relation };
}

/** The namespace `createSchemaIfNotExistsStatement` creates. */
export function schemaCreateTarget(
  schema: string,
  dialect: SupportedDialect,
  database?: string
): SchemaWriteTarget | DatabaseWriteTarget {
  const namespace = resolveNamespace(schema, dialect, database);
  if (namespace.schema === undefined) {
    return { kind: 'database', action: 'create', database: namespace.database! };
  }
  return { kind: 'schema', action: 'create', ...namespace, schema: namespace.schema };
}

/** The object type `dropStatementForMaterialization` drops. */
export function objectTypeForMaterialization(materialization: string): RelationObjectType {
  switch (materialization) {
    case 'view':
      return 'view';
    case 'materialized_view':
      return 'materialized_view';
    case 'dynamic_table':
      return 'dynamic_table';
    default:
      return 'table';
  }
}

/**
 * Data-modifying statements a SELECT could carry inside a CTE or subquery.
 * PostgreSQL runs `WITH d AS (DELETE ... RETURNING *) SELECT ...` when the
 * WITH is at the top level of an `INSERT INTO t WITH ... SELECT ...`.
 */
const DATA_MODIFYING_SQL =
  /\b(?:INSERT\s+INTO|DELETE\s+FROM|MERGE\s+INTO|UPDATE\b[\s\S]*?\bSET)\b/i;

/**
 * Why the statements that embed a model's SELECT have unknown writes, or
 * undefined when the SELECT carries no data-modifying statement. Core builds
 * the SELECT from parsed model expressions, which cannot form a top-level
 * CTE, so this is a second, fail-closed check: quoted values and comments are
 * masked per dialect, and SQL that cannot be scanned counts as unknown.
 */
export function selectBodyWritesReason(
  selectSql: string,
  dialect: SupportedDialect
): string | undefined {
  const variants = expressionSyntaxVariants(selectSql, dialect);
  if (variants.length === 0) {
    return "Core could not scan the model's SELECT for data-modifying SQL.";
  }
  if (variants.some((syntax) => DATA_MODIFYING_SQL.test(syntax))) {
    return "The model's SELECT contains INSERT, UPDATE, DELETE or MERGE SQL; Core does not list what it writes.";
  }
  return undefined;
}

/**
 * Identifier length limits of dialects that truncate a longer identifier
 * instead of refusing it: PostgreSQL (`NAMEDATALEN` 64, so 63 bytes) and
 * Redshift (127 bytes).
 */
const TRUNCATING_IDENTIFIER_BYTES: Partial<Record<SupportedDialect, number>> = {
  postgres: 63,
  pgvector: 63,
  redshift: 127,
};

/**
 * `writes`, or unknown writes when a target names an identifier the dialect
 * would truncate: the warehouse then writes a relation under a shorter name
 * than the target reports, and two long names can become the same relation.
 */
export function withinIdentifierLimits(
  writes: StatementWrites,
  dialect: SupportedDialect
): StatementWrites {
  const limit = TRUNCATING_IDENTIFIER_BYTES[dialect];
  if (limit === undefined || writes.status !== 'known') return writes;
  const encoder = new TextEncoder();
  const tooLong = writes.targets.some((target) =>
    [target.database, target.kind === 'database' ? undefined : target.schema]
      .concat(target.kind === 'relation' ? [target.name] : [])
      .some((part) => part !== undefined && encoder.encode(part).length > limit)
  );
  return tooLong
    ? unknownWrites(
        `A target identifier is longer than ${limit} bytes, which ${dialect} truncates; Core does not report the truncated name.`
      )
    : writes;
}

/** Reason recorded on hook statements. */
export function hookWritesReason(kind: 'pre_hook' | 'post_hook'): string {
  return `${kind} is free SQL; Core does not know what it writes.`;
}
