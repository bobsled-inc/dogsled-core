/**
 * Staged mode for Databricks. Rows wait in a Delta table made LIKE the target. A full refresh
 * publishes with one INSERT OVERWRITE, which a retry repeats with the same result. An append has
 * no multi-statement transaction to make a retry safe, and a SQL warehouse refuses the session
 * setting that would tag the commit. So publish stamps every row with one publish time, kept in a
 * staging table property, and inserts with INSERT INTO ... REPLACE WHERE `_dogsled_loaded_at` is
 * that time: a retry replaces the rows an earlier try inserted. REPLACE slices join the same
 * predicate, so their delete commits with the insert. That insert reads the target, so a Delta
 * write conflict can fail it; the kept publish time makes it safe to send again. A statement that
 * fails after it may have committed, as a lost reply does, is settled by reading the target:
 * exactly the staged rows with the publish time mean it committed, and any other count does not.
 * The drop of staging after it only logs, so a failed drop does not fail a publish that committed.
 * One whose target cannot be read fails with the statement's own error.
 *
 * A publish never empties staging, and the attempt fixes the name of the staging table. So a table
 * that exists when a new run first prepares it is a leftover of an earlier try, with that try's
 * rows and its publish time, and the recheck could mistake the rows that time stamped for this
 * run's. It is dropped and made again. Before the statement, staging is counted: none means
 * nothing to move, and a count that is not the run's is refused, which catches a file loaded
 * twice. A schema whose tables `system.information_schema` does not list, such as
 * `hive_metastore`, loads directly: there, a missing staging table could not be told from a
 * published one.
 */

import { randomInt } from 'node:crypto';

import {
  assertStagedRows,
  sanitizeSchemaName,
  sanitizeTableName,
  StagingNotPermittedError,
  SYSTEM_COLUMNS,
} from './database.js';
import {
  DatabricksDestination,
  formatDatabricksLiteral,
  quoteDatabricksIdentifier,
  quoteDatabricksStringLiteral,
} from './databricks.js';
import { readJsonlRecords } from '../jsonl.js';
import { withRetry } from '../retry.js';

import type { BatchEncoding, SchemaColumn } from '@bobsled-inc/protocol';
import type {
  LoadResult,
  StagedPublishResult,
  StagedTablePublish,
  StagingDestination,
  StagingTableRef,
} from './database.js';

/** Unity Catalog accepts table names of up to 255 characters. */
export const DATABRICKS_MAX_TABLE_NAME_LENGTH = 255;
const STAGED_INSERT_ROWS = 10_000;
/** Bytes of VALUES per INSERT, well under the size of one SQL statement. */
const STAGED_INSERT_BYTES = 8 * 1024 * 1024;
const PUBLISH_AT_PROPERTY = 'dogsled_publish_at';
const CONFLICT_ATTEMPTS = 4;
const CONFLICT_FIRST_DELAY_MS = 5_000;
const PUBLISH_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export function isDatabricksPermissionDenied(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /INSUFFICIENT_PERMISSIONS|PERMISSION_DENIED|does not have (?:the )?(?:permission|privilege)/i.test(
    message
  );
}

/**
 * A write conflict between Delta transactions, which a repeat of the same statement can get past
 * (Databricks's list of conflict exceptions, by class name and by error class).
 */
export function isDeltaConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /ConcurrentAppendException|ConcurrentDeleteReadException|ConcurrentDeleteDeleteException|MetadataChangedException|DELTA_CONCURRENT_(?:APPEND|DELETE_READ|DELETE_DELETE|WRITE)|DELTA_METADATA_CHANGED/i.test(
    message
  );
}

/** Now, with random microseconds, so two attempts never share a publish time. */
export function databricksPublishTime(now = new Date()): string {
  const micros = String(randomInt(1_000)).padStart(3, '0');
  return `${now.toISOString().slice(0, 23)}${micros}Z`;
}

/**
 * The statement that moves staged rows into the target. Without a column list, the SELECT gives
 * every target column in order: the staged value, the publish time, or NULL.
 */
export function buildDatabricksPublishSql(input: {
  target: string;
  staging: string;
  targetColumns: string[];
  stagingColumns: ReadonlySet<string>;
  publishAt: string;
  fullRefresh: boolean;
  replace?: { key: string; values: string[] };
}): string {
  const stamp = `TIMESTAMP '${input.publishAt}'`;
  const select = input.targetColumns
    .map((name) =>
      name === SYSTEM_COLUMNS.LOADED_AT
        ? stamp
        : input.stagingColumns.has(name)
          ? quoteDatabricksIdentifier(name)
          : 'NULL'
    )
    .join(', ');
  const source = `SELECT ${select} FROM ${input.staging}`;
  if (input.fullRefresh) return `INSERT OVERWRITE ${input.target} ${source}`;
  const predicate = [
    `${quoteDatabricksIdentifier(SYSTEM_COLUMNS.LOADED_AT)} = ${stamp}`,
    ...(input.replace && input.replace.values.length > 0
      ? [
          `${quoteDatabricksIdentifier(input.replace.key)} IN (${input.replace.values.map(quoteDatabricksStringLiteral).join(', ')})`,
        ]
      : []),
  ].join(' OR ');
  return `INSERT INTO ${input.target} REPLACE WHERE ${predicate} ${source}`;
}

/**
 * How many rows of the target carry one publish time. Publish stamps every row it writes with a
 * time that no other publish uses, so as many rows as were staged means the statement committed.
 */
export function buildDatabricksPublishedSql(input: { target: string; publishAt: string }): string {
  return (
    `SELECT COUNT(*) AS published FROM ${input.target} ` +
    `WHERE ${quoteDatabricksIdentifier(SYSTEM_COLUMNS.LOADED_AT)} = TIMESTAMP '${input.publishAt}'`
  );
}

/** A Databricks destination that can also stage rows for a later publish. */
export class DatabricksStagingDestination
  extends DatabricksDestination
  implements StagingDestination
{
  readonly maxTableNameLength = DATABRICKS_MAX_TABLE_NAME_LENGTH;
  /** Staging tables this process has prepared, by name. */
  private readonly prepared = new Set<string>();

  async prepareStagingTable(ref: StagingTableRef, _columns: SchemaColumn[]): Promise<void> {
    const schema = sanitizeSchemaName(ref.schema);
    const table = sanitizeTableName(ref.table);
    const staging = this.qualified(schema, ref.staging);
    let known = await this.columns(schema, ref.staging);
    if (known.length > 0 && !this.prepared.has(ref.staging)) {
      await this.dropLeftover(staging, ref.staging);
      known = [];
    }
    this.prepared.add(ref.staging);
    if (known.length === 0) {
      try {
        await this.query(
          `CREATE TABLE IF NOT EXISTS ${staging} LIKE ${this.qualified(schema, table)}`
        );
      } catch (error) {
        if (!isDatabricksPermissionDenied(error)) throw error;
        throw new StagingNotPermittedError(
          `The Databricks principal cannot create a table in schema "${schema}".`,
          { cause: error }
        );
      }
      if ((await this.columns(schema, ref.staging)).length === 0) {
        // Publish reads "no columns" as "already published", so a schema that does not list its
        // tables (`hive_metastore`, or one the principal may not see) cannot stage.
        let dropped = '';
        try {
          await this.query(`DROP TABLE IF EXISTS ${staging}`);
        } catch (error) {
          dropped = ` It also could not drop the staging table ${ref.staging}: ${error instanceof Error ? error.message : String(error)}`;
        }
        throw new StagingNotPermittedError(
          `Databricks created the staging table in schema "${schema}", but ` +
            'system.information_schema does not list it. That view lists no hive_metastore ' +
            'tables, and only objects the principal may see, so publish could not tell a ' +
            `missing staging table from a published one.${dropped}`
        );
      }
      return;
    }
    const have = new Set(known.map(([name]) => name));
    const missing = (await this.columns(schema, table)).filter(([name]) => !have.has(name));
    if (missing.length > 0) {
      await this.query(
        `ALTER TABLE ${staging} ADD COLUMNS (${missing
          .map(([name, type]) => `${quoteDatabricksIdentifier(name)} ${type}`)
          .join(', ')})`
      );
    }
  }

  /**
   * A staging table that exists when a new run first prepares it is a leftover of an earlier try
   * of the same attempt, which fixes its name. A publish never empties staging, so it can hold
   * that try's rows, and it carries that try's publish time, which the recheck of a failed
   * statement would take for this run's. A new load starts from nothing, under a time of its own.
   */
  private async dropLeftover(staging: string, name: string): Promise<void> {
    try {
      await this.query(`DROP TABLE IF EXISTS ${staging}`);
    } catch (error) {
      if (!isDatabricksPermissionDenied(error)) throw error;
      throw new StagingNotPermittedError(
        `The Databricks principal cannot drop the staging table ${name} that an earlier try left.`,
        { cause: error }
      );
    }
  }

  /** Insert a flushed file into staging as it reads it, in statements of bounded size. */
  async loadStagingFile(
    ref: StagingTableRef,
    filePath: string,
    columns: SchemaColumn[],
    _sourceEncoding?: BatchEncoding
  ): Promise<LoadResult> {
    const staging = this.qualified(sanitizeSchemaName(ref.stagingSchema), ref.staging);
    const names = [
      ...columns.map((column) => column.name),
      SYSTEM_COLUMNS.TIME_EXTRACTED,
      SYSTEM_COLUMNS.LOADED_AT,
    ]
      .map(quoteDatabricksIdentifier)
      .join(', ');
    let tuples: string[] = [];
    let bytes = 0;
    let rowsAffected = 0;
    const send = async (): Promise<void> => {
      if (tuples.length === 0) return;
      const sending = tuples;
      tuples = [];
      bytes = 0;
      await this.query(`INSERT INTO ${staging} (${names}) VALUES ${sending.join(', ')}`);
      rowsAffected += sending.length;
    };
    for await (const record of readJsonlRecords(filePath)) {
      const values = columns.map((column) =>
        formatDatabricksLiteral(record[column.name], column.type)
      );
      values.push(
        formatDatabricksLiteral(record[SYSTEM_COLUMNS.TIME_EXTRACTED], 'timestamp'),
        'CURRENT_TIMESTAMP'
      );
      const tuple = `(${values.join(', ')})`;
      if (tuples.length >= STAGED_INSERT_ROWS || bytes + tuple.length > STAGED_INSERT_BYTES) {
        await send();
      }
      tuples.push(tuple);
      bytes += tuple.length + 2;
    }
    await send();
    return { rowsAffected };
  }

  /**
   * Publish one staging table in one Delta commit and drop it. A missing staging table means an
   * earlier publish finished. The publish time stays in a staging table property, so a retry
   * replaces the same rows. If the statement fails, the target is read for that time: exactly the
   * staged rows mean the statement committed although no reply came, and the publish is done.
   */
  async publishStagedTable(unit: StagedTablePublish): Promise<StagedPublishResult> {
    const schema = sanitizeSchemaName(unit.schema);
    const table = sanitizeTableName(unit.table);
    if (unit.ownershipMarker !== undefined) {
      this.tableOwnershipMarkers.set(`${schema}.${table}`, unit.ownershipMarker);
    }
    if (!unit.created) {
      if (unit.replace && unit.replace.values.length > 0) {
        await this.deleteRows(schema, table, unit.replace.key, unit.replace.values);
      }
      return { rowsAffected: 0 };
    }
    const stagingColumns = await this.columns(schema, unit.staging);
    if (stagingColumns.length === 0) return { rowsAffected: 0, alreadyPublished: true };
    const staging = this.qualified(schema, unit.staging);
    const publishAt = await this.publishTime(staging);
    const [counted] = await this.query(`SELECT COUNT(*) AS staged FROM ${staging}`);
    const staged = Number(counted?.['staged'] ?? counted?.['STAGED'] ?? 0);
    if (staged === 0) {
      // A publish never empties staging, so an empty table holds nothing to move. The statement
      // would still delete the rows of an earlier publish (REPLACE WHERE) or empty the target
      // (INSERT OVERWRITE).
      await this.dropStagingAfterPublish(staging, unit.staging);
      return { rowsAffected: unit.rows ?? 0 };
    }
    assertStagedRows(unit, staged);
    const qualifiedTarget = this.qualified(schema, table);
    try {
      // The statement reads the target, so a write that lands meanwhile can fail it. The target's
      // columns are read again with each try, in case that write changed them.
      await withRetry(
        async () => {
          const targetColumns = (await this.columns(schema, table)).map(([name]) => name);
          await this.assertOwnershipBeforeMutation(schema, table);
          await this.query(
            buildDatabricksPublishSql({
              target: qualifiedTarget,
              staging,
              targetColumns,
              stagingColumns: new Set(stagingColumns.map(([name]) => name)),
              publishAt,
              fullRefresh: unit.strategy === 'full_refresh',
              ...(unit.replace ? { replace: unit.replace } : {}),
            })
          );
        },
        {
          retryable: isDeltaConflict,
          maxAttempts: CONFLICT_ATTEMPTS,
          initialDelayMs: CONFLICT_FIRST_DELAY_MS,
        }
      );
    } catch (error) {
      if (!(await this.holdsStagedRows(qualifiedTarget, publishAt, staged, unit.staging))) {
        throw error;
      }
    }
    await this.dropStagingAfterPublish(staging, unit.staging);
    return { rowsAffected: staged };
  }

  /**
   * Whether the target holds exactly the staged rows with this publish time, which means the
   * statement committed: a full refresh and REPLACE WHERE both leave that many. False when it
   * holds another count, or cannot be read, and then the publish fails with its own error.
   */
  private async holdsStagedRows(
    target: string,
    publishAt: string,
    staged: number,
    stagingName: string
  ): Promise<boolean> {
    try {
      const [row] = await this.query(buildDatabricksPublishedSql({ target, publishAt }));
      return Number(row?.['published'] ?? row?.['PUBLISHED'] ?? 0) === staged;
    } catch (error) {
      this.logger?.warn('publish_recheck_failed', {
        table: stagingName,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  /**
   * Drop staging once its rows are published. A failure only logs: the publish committed, and a
   * unit that reports failure makes the host discard the run and keep its cursor, so the next run
   * would load the same rows again. The table a failed drop leaves still holds the published
   * rows, since a publish never empties staging: the next run of the attempt drops it and makes it
   * again, the sweep of a later staged load drops it after three days, and a publish run again
   * repeats the statement with the same publish time.
   */
  private async dropStagingAfterPublish(staging: string, stagingName: string): Promise<void> {
    try {
      await this.query(`DROP TABLE IF EXISTS ${staging}`);
    } catch (error) {
      this.logger?.warn('staging_table_drop_failed', {
        table: stagingName,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async dropStagingTable(ref: Pick<StagingTableRef, 'stagingSchema' | 'staging'>): Promise<void> {
    await this.query(
      `DROP TABLE IF EXISTS ${this.qualified(sanitizeSchemaName(ref.stagingSchema), ref.staging)}`
    );
  }

  async listStagingTables(schema: string): Promise<string[]> {
    const rows = await this.query(
      'SELECT table_name FROM system.information_schema.tables ' +
        `WHERE table_catalog = ${quoteDatabricksStringLiteral(this.catalog.toLowerCase())} ` +
        `AND table_schema = ${quoteDatabricksStringLiteral(sanitizeSchemaName(schema).toLowerCase())} ` +
        "AND startswith(table_name, '_dogsled_stg_')"
    );
    return rows.map((row) => String(row['table_name'] ?? row['TABLE_NAME']));
  }

  private qualified(schema: string, table: string): string {
    return `${quoteDatabricksIdentifier(schema)}.${quoteDatabricksIdentifier(table)}`;
  }

  /** A table's columns in order, with types fit for DDL; none when it does not exist. */
  private async columns(schema: string, table: string): Promise<Array<[string, string]>> {
    const rows = await this.query(
      'SELECT column_name, full_data_type FROM system.information_schema.columns ' +
        `WHERE table_catalog = ${quoteDatabricksStringLiteral(this.catalog.toLowerCase())} ` +
        `AND table_schema = ${quoteDatabricksStringLiteral(schema.toLowerCase())} ` +
        `AND table_name = ${quoteDatabricksStringLiteral(table.toLowerCase())} ORDER BY ordinal_position`
    );
    return rows.map((row) => [String(row['column_name']), String(row['full_data_type'])]);
  }

  /** The staging table's publish time: the one an earlier try kept, or a new one. */
  private async publishTime(staging: string): Promise<string> {
    const [row] = await this.query(`SHOW TBLPROPERTIES ${staging} ('${PUBLISH_AT_PROPERTY}')`);
    const kept = row?.['value'] ?? row?.['VALUE'];
    if (typeof kept === 'string' && PUBLISH_AT.test(kept)) return kept;
    const publishAt = databricksPublishTime();
    await this.query(
      `ALTER TABLE ${staging} SET TBLPROPERTIES ('${PUBLISH_AT_PROPERTY}' = '${publishAt}')`
    );
    return publishAt;
  }
}
