import {
  CommandError,
  type BatchEncoding,
  type SchemaColumn,
  type LoadStrategy,
  type ColumnType,
  type SchemaBehavior,
} from '@bobsled-inc/protocol';
import type { VectorColumnSql } from '../vector-columns/labels.js';
import {
  RESERVED_TABLE_PREFIX,
  SQL_IDENTIFIER_PATTERN,
  usesReservedTablePrefix,
} from '../identifiers.js';

export const SYSTEM_COLUMNS = {
  TIME_EXTRACTED: '_time_extracted',
  LOADED_AT: '_dogsled_loaded_at',
} as const;

/** Reject schemas that cannot produce a valid destination table or load query. */
export function assertNonEmptyColumns(stream: string, columns: SchemaColumn[]): void {
  if (columns.length === 0) {
    throw new CommandError(
      `stream "${stream}" declares no columns; refusing to create or load a destination table`,
      2
    );
  }
}

export interface LoadResult {
  rowsAffected: number;
}

interface TableOptimizationLogger {
  info(event: string, fields?: Record<string, unknown>): void;
}

export interface EnsureTableOptions {
  keyProperties?: string[];
  cursorField?: string;
  partitionBy?: string;
  /** Effective per-stream load strategy, used by strategy-specific schema behavior. */
  loadStrategy?: LoadStrategy;
  schemaBehavior?: SchemaBehavior;
  /** Explicitly reconcile an existing table to the incoming schema contract. */
  reconcileSchema?: boolean;
  /**
   * Exact ownership marker for a table reserved by an external orchestrator.
   *
   * Snowflake destinations persist this marker in the table COMMENT and verify
   * it before creating, rebuilding, or loading a reserved table. Other
   * destinations may ignore the option until they support an equivalent
   * ownership contract.
   */
  tableOwnershipMarker?: string;
  /**
   * The stream's rows wait in staging until publish. A destination must then leave the target's
   * rows alone: a Snowflake full refresh replaces a drifted target at publish, not here.
   */
  staged?: boolean;
}

export type PartitionSource =
  'explicit' | 'cursor_inferred' | 'fallback' | 'not_supported' | 'existing_table';

/**
 * Database destination interface for loading data into a target database.
 *
 * **NULL key behavior**: When a record has NULL in a key column used for MERGE,
 * SQL `NULL = NULL` evaluates to UNKNOWN, so the MERGE ON clause never matches.
 * Records with NULL keys always INSERT (never UPDATE), and multiple records with
 * NULL keys in the same or different batches are never deduplicated against each
 * other. This is consistent with standard SQL semantics.
 */
export interface DatabaseDestination {
  initialize(): Promise<void>;
  ensureTable(
    schemaName: string,
    tableName: string,
    columns: SchemaColumn[],
    options?: EnsureTableOptions
  ): Promise<void>;
  loadAndFinalize(
    schemaName: string,
    tableName: string,
    filePath: string,
    columns: SchemaColumn[],
    strategy: LoadStrategy,
    keyColumns: string[],
    sourceEncoding?: BatchEncoding
  ): Promise<LoadResult>;
  loadFromUri?(
    schemaName: string,
    tableName: string,
    uris: string[],
    columns: SchemaColumn[],
    options?: EnsureTableOptions
  ): Promise<LoadResult>;
  /**
   * Delete the rows whose `column` equals one of `values`, for a REPLACE message. Bind
   * or escape every value. A table or collection that does not exist has no rows to
   * delete. The loader calls it at most once per load, before that load's rows.
   */
  deleteRows(
    schemaName: string,
    tableName: string,
    column: string,
    values: string[]
  ): Promise<void>;
  /**
   * Cancel the active warehouse operation and wait until the driver has
   * acknowledged delivery. Implementations used by cooperative orchestration
   * must provide this; ordinary loader CLI calls may omit it.
   */
  cancel?(): Promise<void>;
  /**
   * Statements on the destination's own connection for vector column labels. Only Snowflake,
   * BigQuery, Postgres, ClickHouse and Databricks have it; a run with vector column instructions refuses the others.
   */
  vectorColumnSql?(): VectorColumnSql;
  /**
   * Make sure the destination can hold vector columns, such as that the database has the
   * extension they need. A run with vector columns in its plan calls it before it makes the first
   * table, so that a database that cannot hold them is refused before it has any table of the
   * run. It is also called when a table with a vector column is made.
   */
  ensureVectorSupport?(): Promise<void>;
  close(): Promise<void>;
  /** Return the set of tables that have been truncated during this run (for full_refresh checkpoint). */
  getTruncatedTables(): Set<string>;
  /** Initialize the truncated tables set from a checkpoint (for restart recovery). */
  setTruncatedTables(tables: Set<string>): void;
}

/** A target table and the staging table that holds its rows until publish. */
export interface StagingTableRef {
  schema: string;
  table: string;
  stagingSchema: string;
  staging: string;
  /** Ownership marker the target must still carry when rows reach it. */
  ownershipMarker?: string;
}

export interface StagedTablePublish extends StagingTableRef {
  strategy: 'append' | 'full_refresh';
  /** False when no staging table exists and publish only deletes REPLACE slices. */
  created: boolean;
  replace?: { key: string; values: string[] };
  replaceTarget?: StagedTargetReplacement;
  /**
   * The rows the run staged, from its manifest. A destination checks its staging table against it
   * before it publishes: no rows means an earlier publish moved them, the same count means
   * publish, and any other count means the table is not what the run staged. A Postgres UNLOGGED
   * table that a crash emptied, a file loaded twice after a lost reply, and the rows of an earlier
   * try of the attempt all show as another count, and `assertStagedRows` refuses them.
   */
  rows?: number;
}

/** Refuse a staging table that holds a count other than the rows the run staged. */
export function assertStagedRows(
  unit: Pick<StagedTablePublish, 'rows' | 'staging'>,
  held: number
): void {
  if (unit.rows === undefined || held === unit.rows) return;
  throw new Error(
    `The staging table ${unit.staging} holds ${held} rows, but the run staged ${unit.rows}, so ` +
      'nothing was published. Discard this load and run it again.'
  );
}

/**
 * Publish replaces the target with the staged rows instead of inserting into it: a Snowflake full
 * refresh whose target schema drifted, which a load without staged mode replaces at once.
 */
export interface StagedTargetReplacement {
  /** Columns the new target clusters by. */
  clusterBy: string[];
}

/** What preparing a staging table tells publish. */
export interface StagingPrepared {
  replaceTarget?: StagedTargetReplacement;
}

/** A role that cannot create the staging table; the loader then loads straight into the target. */
export class StagingNotPermittedError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'StagingNotPermittedError';
  }
}

/** What publishing one staged table reports. */
export interface StagedPublishResult extends LoadResult {
  /**
   * The destination found no staging table, so it moved nothing. An earlier publish may have moved
   * the rows, or something else may have dropped the table, such as the sweep of a later staged
   * load: the destination cannot tell which.
   */
  alreadyPublished?: boolean;
}

/**
 * A database destination that can hold appended and fully refreshed rows in a staging table and
 * publish them later. Publish moves one table in one transaction and drops or empties the staging
 * table in that same transaction, so running it again after a commit changes nothing.
 */
export interface StagingDestination {
  /** Longest table name the warehouse accepts. */
  readonly maxTableNameLength: number;
  /**
   * Create the staging table of a target that ensureTable prepared, or give an existing one the
   * target's new columns. Throws StagingNotPermittedError when the role cannot create tables;
   * the target must then be ready for a direct load.
   */
  prepareStagingTable(
    ref: StagingTableRef,
    columns: SchemaColumn[]
  ): Promise<StagingPrepared | void>;
  /** Append a flushed file to the staging table. */
  loadStagingFile(
    ref: StagingTableRef,
    filePath: string,
    columns: SchemaColumn[],
    sourceEncoding?: BatchEncoding
  ): Promise<LoadResult>;
  /** Move the staged rows into the target in one transaction. Safe to run again. */
  publishStagedTable(unit: StagedTablePublish): Promise<StagedPublishResult>;
  /** Drop a staging table if it exists. */
  dropStagingTable(ref: Pick<StagingTableRef, 'stagingSchema' | 'staging'>): Promise<void>;
  /** Names of the staged-mode staging tables in a schema, from one catalog query. */
  listStagingTables(schema: string): Promise<string[]>;
}

export function isStagingDestination(
  destination: DatabaseDestination
): destination is DatabaseDestination & StagingDestination {
  const candidate = destination as Partial<StagingDestination>;
  return (
    typeof candidate.prepareStagingTable === 'function' &&
    typeof candidate.loadStagingFile === 'function' &&
    typeof candidate.publishStagedTable === 'function' &&
    typeof candidate.dropStagingTable === 'function' &&
    typeof candidate.listStagingTables === 'function'
  );
}

/** Build up to 4 cluster columns: cursor_field first, then key_properties. */
export function buildClusterColumns(
  columns: SchemaColumn[],
  options?: EnsureTableOptions
): string[] {
  const clusterCols: string[] = [];
  const columnNames = new Set(columns.map((c) => c.name));

  if (options?.cursorField && columnNames.has(options.cursorField)) {
    clusterCols.push(options.cursorField);
  }
  for (const key of options?.keyProperties ?? []) {
    if (columnNames.has(key) && !clusterCols.includes(key) && clusterCols.length < 4) {
      clusterCols.push(key);
    }
  }
  return clusterCols;
}

export function resolvePartitionSource(
  options?: Pick<EnsureTableOptions, 'partitionBy' | 'cursorField'>
): PartitionSource {
  if (options && 'partitionBy' in options && options.partitionBy !== undefined) {
    return 'explicit';
  }
  if (options?.cursorField) {
    return 'cursor_inferred';
  }
  return 'fallback';
}

export function logTableOptimization(
  logger: TableOptimizationLogger | undefined,
  fields: {
    stream: string;
    clusterColumns: string[];
    partitionColumn?: string | null;
    partitionSource?: PartitionSource;
  }
): void {
  logger?.info('table_optimization', {
    stream: fields.stream,
    partitionColumn: fields.partitionColumn ?? null,
    partitionSource: fields.partitionSource ?? 'not_supported',
    clusterColumns: fields.clusterColumns,
  });
}

/**
 * Resolve partition column for time-partitioned destinations.
 *
 * Priority: explicit partitionBy > timestamp cursorField > _time_extracted fallback.
 *
 * Explicit partitionBy errors on mismatch (user expects it to be used).
 * Implicit cursorField silently falls back (it is a smart default, not a user declaration).
 */
export function resolvePartitionColumn(
  columns: SchemaColumn[],
  options?: Pick<EnsureTableOptions, 'partitionBy' | 'cursorField'>
): string {
  if (options && 'partitionBy' in options && options.partitionBy !== undefined) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(options.partitionBy)) {
      throw new CommandError(
        `partition_by column '${options.partitionBy}' is not a valid identifier`,
        2
      );
    }
    const col = columns.find((c) => c.name === options.partitionBy);
    if (!col) {
      throw new CommandError(
        `partition_by column '${options.partitionBy}' not found in schema columns`,
        2
      );
    }
    if (col.type !== 'timestamp') {
      throw new CommandError(
        `partition_by column '${options.partitionBy}' must be timestamp type, got '${col.type}'`,
        2
      );
    }
    return options.partitionBy;
  }
  if (options?.cursorField) {
    const col = columns.find((c) => c.name === options.cursorField);
    if (col && col.type === 'timestamp') return options.cursorField;
  }
  return SYSTEM_COLUMNS.TIME_EXTRACTED;
}

export function sanitizeTableName(name: string): string {
  if (!SQL_IDENTIFIER_PATTERN.test(name)) {
    throw new Error(
      `Invalid table name "${name}": must start with a letter or underscore, ` +
        `followed only by letters (A-Z, a-z), digits (0-9), or underscores (_). ` +
        `Characters such as dots, hyphens, and spaces are not allowed.`
    );
  }

  if (usesReservedTablePrefix(name)) {
    throw new Error(`Invalid table name "${name}": reserved prefix "${RESERVED_TABLE_PREFIX}"`);
  }

  return name;
}

export function sanitizeSchemaName(name: string): string {
  if (!SQL_IDENTIFIER_PATTERN.test(name)) {
    throw new Error(
      `Invalid schema name "${name}": must start with a letter or underscore, followed by alphanumeric characters or underscores`
    );
  }
  return name;
}

export function validateColumnName(name: string): void {
  if (!SQL_IDENTIFIER_PATTERN.test(name)) {
    throw new Error(
      `Invalid column name "${name}": must start with a letter or underscore, followed by alphanumeric characters or underscores`
    );
  }
}

// ── Schema comparison and contract enforcement ──

export interface SchemaComparisonResult {
  newColumns: SchemaColumn[];
  removedColumns: string[];
  typeConflicts: Array<{
    column: string;
    existingType: string;
    expectedType: string;
    /** The protocol ColumnType for the existing column (used for widening source check). */
    existingColumnType: ColumnType;
    /** The protocol ColumnType for the expected type (used for widening target check). */
    expectedColumnType: ColumnType;
  }>;
}

/**
 * Reverse-map common database types back to protocol ColumnType.
 * Used by destinations to provide `existingColumnType` in schema comparisons.
 */
export function reverseMapDbType(dbType: string): ColumnType {
  const trimmed = dbType.trim();
  const upperTrimmed = trimmed.toUpperCase();

  if (upperTrimmed === 'ARRAY<FLOAT64>' || upperTrimmed === 'ARRAY<FLOAT>') return 'vector';
  if (/^ARRAY\((FLOAT32|FLOAT64|BFLOAT16)\)$/.test(upperTrimmed)) return 'vector';
  if (/^(FLOAT|DOUBLE)\[\d*\]$/i.test(trimmed)) return 'vector';
  if (/^VECTOR(?:\s*\(\s*(?:(?:FLOAT|INT)\s*,\s*)?\d+\s*\))?$/i.test(trimmed)) return 'vector';

  // Special case: MySQL TINYINT(1) is boolean, must check before stripping parens
  if (upperTrimmed === 'TINYINT(1)') return 'boolean';
  let upper = upperTrimmed;
  // Strip Nullable() wrapper (ClickHouse wraps all types in Nullable())
  const nullableMatch = upper.match(/^NULLABLE\((.+)\)$/);
  if (nullableMatch) {
    upper = nullableMatch[1]!;
  }
  upper = upper.replace(/\(.*\)/, '').trim();
  switch (upper) {
    case 'BIGINT':
    case 'INT64':
    case 'INTEGER':
    case 'INT':
    case 'SMALLINT':
    case 'TINYINT':
    case 'LONG':
    case 'NUMBER':
      return 'integer';
    case 'DOUBLE':
    case 'DOUBLE PRECISION':
    case 'FLOAT':
    case 'FLOAT64':
    case 'REAL':
      return 'number';
    case 'BOOLEAN':
    case 'BOOL':
    case 'UINT8':
      return 'boolean';
    case 'TIMESTAMP':
    case 'TIMESTAMPTZ':
    case 'TIMESTAMP_TZ':
    case 'TIMESTAMP WITH TIME ZONE':
    case 'DATETIME64':
      return 'timestamp';
    default:
      // VARCHAR, TEXT, STRING, and everything else maps to string
      return 'string';
  }
}

const SAFE_WIDENINGS: Partial<Record<ColumnType, ReadonlySet<ColumnType>>> = {
  integer: new Set(['number', 'string']),
  number: new Set(['string']),
  boolean: new Set(['string', 'integer']),
};

export function canWidenType(existingType: ColumnType, newType: ColumnType): boolean {
  return SAFE_WIDENINGS[existingType]?.has(newType) ?? false;
}

export function enforceSchemaContract(
  behavior: SchemaBehavior | undefined,
  comparison: SchemaComparisonResult,
  qualifiedTable: string
): { columnsToAdd: SchemaColumn[]; columnsToWiden: SchemaComparisonResult['typeConflicts'] } {
  const effectiveBehavior = behavior ?? 'evolve';

  switch (effectiveBehavior) {
    case 'strict': {
      if (comparison.newColumns.length > 0) {
        throw new Error(
          `Schema contract violation (strict) on ${qualifiedTable}: ` +
            `unexpected new columns: ${comparison.newColumns.map((c) => c.name).join(', ')}`
        );
      }
      if (comparison.removedColumns.length > 0) {
        throw new Error(
          `Schema contract violation (strict) on ${qualifiedTable}: ` +
            `missing expected columns: ${comparison.removedColumns.join(', ')}`
        );
      }
      if (comparison.typeConflicts.length > 0) {
        const first = comparison.typeConflicts[0]!;
        throw new Error(
          `Schema contract violation (strict) on ${qualifiedTable}: ` +
            `type conflict on ${first.column}: ${first.existingType} vs ${first.expectedType}`
        );
      }
      return { columnsToAdd: [], columnsToWiden: [] };
    }

    case 'freeze':
      return { columnsToAdd: [], columnsToWiden: [] };

    case 'evolve':
    default: {
      // Type conflicts that can be widened are returned as columnsToWiden
      // Non-widenable conflicts still error
      const widenable: SchemaComparisonResult['typeConflicts'] = [];
      const nonWidenable: SchemaComparisonResult['typeConflicts'] = [];
      for (const conflict of comparison.typeConflicts) {
        if (canWidenType(conflict.existingColumnType, conflict.expectedColumnType)) {
          widenable.push(conflict);
        } else {
          nonWidenable.push(conflict);
        }
      }
      if (nonWidenable.length > 0) {
        const first = nonWidenable[0]!;
        throw new Error(
          `Schema change conflict on ${qualifiedTable}.${first.column}: ` +
            `existing type ${first.existingType} does not match expected ${first.expectedType}`
        );
      }
      return { columnsToAdd: comparison.newColumns, columnsToWiden: widenable };
    }
  }
}
