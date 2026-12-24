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
  quoteIdentifier,
  resolveDialectProfile,
  type SupportedDialect,
} from './dialect.js';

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
 * renders them. `formatRelationName` turns the result back into the same SQL.
 */
export function resolveRelationName(
  schema: string,
  name: string,
  dialect: SupportedDialect,
  database?: string
): RelationName {
  const relation = caseName(name, dialect);
  switch (resolveDialectProfile(dialect).fqnStyle) {
    case 'database_schema_table':
      return database
        ? {
            database: caseName(database, dialect),
            schema: caseName(schema, dialect),
            name: relation,
          }
        : { schema: caseName(schema, dialect), name: relation };
    case 'database_table':
      // ClickHouse and MySQL: the single namespace is a database. Without an
      // explicit database the schema value fills that position.
      return { database: caseName(database || schema, dialect), name: relation };
    case 'schema_table':
      // Postgres-family targets ignore the database (single-database connection).
      return { schema: caseName(schema, dialect), name: relation };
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
  switch (resolveDialectProfile(dialect).fqnStyle) {
    case 'database_schema_table':
      return database
        ? {
            kind: 'schema',
            action: 'create',
            database: caseName(database, dialect),
            schema: caseName(schema, dialect),
          }
        : { kind: 'schema', action: 'create', schema: caseName(schema, dialect) };
    case 'database_table':
      return {
        kind: 'database',
        action: 'create',
        database: caseName(database ?? schema, dialect),
      };
    case 'schema_table':
      return { kind: 'schema', action: 'create', schema: caseName(schema, dialect) };
  }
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

/** Reason recorded on hook statements. */
export function hookWritesReason(kind: 'pre_hook' | 'post_hook'): string {
  return `${kind} is free SQL; Core does not know what it writes.`;
}
