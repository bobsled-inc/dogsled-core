/**
 * Staged mode for Snowflake. Rows wait in a TRANSIENT staging table built from the stream's
 * columns, beside the target. A Snowflake session holds one transaction at a time and tables
 * publish four at once, so each table publishes on a connection of its own. Publish moves a table
 * in one transaction: REPLACE slices are deleted, the staged rows are inserted with
 * `_dogsled_loaded_at` set at publish (a full refresh uses INSERT OVERWRITE, which keeps the
 * target's grants and table type), and staging is emptied. A full refresh whose target schema
 * drifted replaces the target instead, with one CREATE OR REPLACE ... COPY GRANTS AS SELECT; a
 * retry repeats it with the same result. DDL commits on its own in Snowflake, so staging is
 * dropped after the commit, and a drop that fails is logged and ignored. A publish that fails
 * after it sent COMMIT reads staging again: empty staging means the commit applied. A replaced
 * target leaves staging full, so its drop is strict. Before it publishes, a table's staging is
 * counted: none means an earlier publish moved the rows, the run's count means publish, and any
 * other count (a file loaded twice, rows of an earlier try) is refused.
 */

import {
  assertStagedRows,
  buildClusterColumns,
  sanitizeSchemaName,
  sanitizeTableName,
  StagingNotPermittedError,
  SYSTEM_COLUMNS,
} from './database.js';
import { withRetry } from '../retry.js';
import {
  escapeJsonFieldName,
  quoteSnowflakeIdentifier,
  quoteSnowflakeIdentifierPreservingCase,
  SnowflakeDestination,
} from './snowflake.js';
import { assertSnowflakeWorkloadIdentityUsable } from './snowflake-connection.js';
import { buildSnowflakeCopyIntoSql } from './snowflake-loading.js';
import { mapSnowflakeColumnType, normalizeSnowflakeType } from './snowflake-type-mapping.js';

import type { BatchEncoding, SchemaColumn } from '@bobsled-inc/protocol';
import type {
  EnsureTableOptions,
  LoadResult,
  StagedPublishResult,
  StagedTablePublish,
  StagingDestination,
  StagingPrepared,
  StagingTableRef,
} from './database.js';
import type { SnowflakeConnectionLike, SnowflakeStatementResult } from './snowflake.js';

/** Snowflake identifiers hold up to 255 characters. */
export const SNOWFLAKE_MAX_TABLE_NAME_LENGTH = 255;

const DELETE_BATCH_SIZE = 500;

/** Insufficient privileges, as Snowflake reports it. */
const INSUFFICIENT_PRIVILEGES = '003001';
const INSUFFICIENT_PRIVILEGES_STATE = '42501';

export function isSnowflakePermissionDenied(error: unknown): boolean {
  const candidate = error as { code?: unknown; sqlState?: unknown; message?: unknown } | null;
  if (candidate?.code === INSUFFICIENT_PRIVILEGES) return true;
  if (candidate?.sqlState === INSUFFICIENT_PRIVILEGES_STATE) return true;
  return (
    typeof candidate?.message === 'string' && /insufficient privileges/i.test(candidate.message)
  );
}

/** The staging table's columns by their stored (upper-case) name: the stream's and the system's. */
export function snowflakeStagingColumns(
  columns: SchemaColumn[],
  mapColumnType: (column: SchemaColumn) => string
): Map<string, string> {
  return new Map([
    ...columns.map((column): [string, string] => [
      column.name.toUpperCase(),
      mapColumnType(column),
    ]),
    [SYSTEM_COLUMNS.TIME_EXTRACTED.toUpperCase(), 'TIMESTAMP_TZ'],
    [SYSTEM_COLUMNS.LOADED_AT.toUpperCase(), 'TIMESTAMP_TZ'],
  ]);
}

/**
 * The rows a COPY INTO loaded: the sum of `rows_loaded` over its result, which has one row per
 * file. The driver's own count is of updated rows, which a COPY is not, so it cannot be trusted
 * to say how many rows a COPY loaded. A COPY that found no file to load answers with its status
 * alone, and loaded none. Both keys are read in any case. A COPY that the loader sends again after
 * a lost reply finds its file loaded already, or purged, and so counts none, which leaves the
 * manifest's count short.
 */
export function copyLoadedRows(result: SnowflakeStatementResult): number {
  let total = 0;
  let listed = false;
  for (const row of result.getRows()) {
    for (const [key, value] of Object.entries(row)) {
      if (key.toLowerCase() !== 'rows_loaded') continue;
      const count = Number(value);
      if (Number.isFinite(count)) {
        total += count;
        listed = true;
      }
    }
  }
  if (listed) return total;
  const first: Record<string, unknown> = result.getRows()[0] ?? {};
  const statusKey = Object.keys(first).find((key) => key.toLowerCase() === 'status');
  const status = statusKey === undefined ? undefined : first[statusKey];
  if (typeof status === 'string' && /0 files processed/i.test(status)) return 0;
  return result.getAffectedRows();
}

/** Quote a stored column name exactly as Snowflake holds it. */
export function quoteStoredSnowflakeName(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export function createSnowflakeStagingTableSql(
  qualifiedStaging: string,
  columns: ReadonlyMap<string, string>
): string {
  const definitions = [...columns].map(
    ([name, type]) => `${quoteStoredSnowflakeName(name)} ${type}`
  );
  return `CREATE TRANSIENT TABLE IF NOT EXISTS ${qualifiedStaging} (${definitions.join(', ')})`;
}

/** The staged rows into the target, `_dogsled_loaded_at` stamped now. */
export function buildSnowflakePublishInsertSql(input: {
  target: string;
  staging: string;
  columns: string[];
  overwrite: boolean;
}): string {
  const list = input.columns.map(quoteStoredSnowflakeName).join(', ');
  const loadedAt = quoteStoredSnowflakeName(SYSTEM_COLUMNS.LOADED_AT.toUpperCase());
  return (
    `INSERT ${input.overwrite ? 'OVERWRITE ' : ''}INTO ${input.target} (${list}, ${loadedAt}) ` +
    `SELECT ${list}, CURRENT_TIMESTAMP() FROM ${input.staging}`
  );
}

/**
 * Replace a drifted target with the staged rows in one statement. The new table takes the staging
 * table's columns and order, which are the stream's, as a load without staged mode would.
 */
export function buildSnowflakeReplaceTargetSql(input: {
  target: string;
  staging: string;
  stagingColumns: string[];
  comment?: string;
}): string {
  const loadedAt = SYSTEM_COLUMNS.LOADED_AT.toUpperCase();
  const select = input.stagingColumns.map((name) =>
    name === loadedAt
      ? `CURRENT_TIMESTAMP()::TIMESTAMP_TZ AS ${quoteStoredSnowflakeName(name)}`
      : quoteStoredSnowflakeName(name)
  );
  const comment =
    input.comment === undefined ? '' : ` COMMENT = '${input.comment.replace(/'/g, "''")}'`;
  return (
    `CREATE OR REPLACE TABLE ${input.target} COPY GRANTS${comment} ` +
    `AS SELECT ${select.join(', ')} FROM ${input.staging}`
  );
}

/** What a publish learned, kept across its tries for the check after a failed COMMIT. */
interface PublishProgress {
  /** Rows the staging table held when a try counted them. */
  staged: number;
  /** A try sent COMMIT, which may have applied although no reply came. */
  commitSent: boolean;
}

/** A drift replace a staged full refresh left for publish, with what a direct load would need. */
interface DeferredSnowflakeReplace {
  columns: SchemaColumn[];
  options: EnsureTableOptions;
  clusterBy: string[];
}

/** A Snowflake destination that can also stage rows for a later publish. */
export class SnowflakeStagingDestination
  extends SnowflakeDestination
  implements StagingDestination
{
  /** Columns of each staging table this run created, by stored name. */
  private readonly stagingColumns = new Map<string, Map<string, string>>();
  /** Targets whose drift replace waits for publish, by `schema.table`. */
  private readonly deferredReplaces = new Map<string, DeferredSnowflakeReplace>();

  protected override deferReplace(
    cacheKey: string,
    columns: SchemaColumn[],
    options: EnsureTableOptions | undefined
  ): boolean {
    this.deferredReplaces.set(cacheKey, {
      columns,
      options: { ...options, staged: false },
      clusterBy: buildClusterColumns(columns, options),
    });
    return true;
  }

  readonly maxTableNameLength = SNOWFLAKE_MAX_TABLE_NAME_LENGTH;

  async prepareStagingTable(
    ref: StagingTableRef,
    columns: SchemaColumn[]
  ): Promise<StagingPrepared | void> {
    await this.refreshConnectionIfNeeded();
    const conn = this.getConn();
    const targetKey = `${sanitizeSchemaName(ref.schema)}.${sanitizeTableName(ref.table)}`;
    const key = `${ref.stagingSchema}.${ref.staging}`;
    const qualifiedStaging = this.qualifiedStaging(ref);
    const wanted = snowflakeStagingColumns(columns, mapSnowflakeColumnType);
    const deferred = this.deferredReplaces.get(targetKey);
    const known = this.stagingColumns.get(key);
    if (known === undefined) {
      try {
        await withRetry(
          () => conn.execute({ sqlText: createSnowflakeStagingTableSql(qualifiedStaging, wanted) }),
          this.retryOpts('create_staging_table')
        );
      } catch (error) {
        if (!isSnowflakePermissionDenied(error)) throw this.sanitizeError(error);
        if (deferred) {
          // The stream now loads straight into its target, which must first take the new schema.
          this.deferredReplaces.delete(targetKey);
          await this.ensureTable(ref.schema, ref.table, deferred.columns, deferred.options);
        }
        throw new StagingNotPermittedError(
          `The Snowflake role cannot create a table in schema "${ref.stagingSchema}".`,
          { cause: this.sanitizeError(error) }
        );
      }
      this.stagingColumns.set(key, wanted);
    } else {
      const added = [...wanted].filter(([name]) => !known.has(name));
      if (added.length > 0) {
        await withRetry(
          () =>
            conn.execute({
              sqlText:
                `ALTER TABLE ${qualifiedStaging} ` +
                added
                  .map(([name, type]) => `ADD COLUMN ${quoteStoredSnowflakeName(name)} ${type}`)
                  .join(', '),
            }),
          this.retryOpts('alter_staging_table')
        );
      }
      for (const [name, type] of wanted) {
        const current = known.get(name);
        if (
          current === undefined ||
          normalizeSnowflakeType(current) === normalizeSnowflakeType(type)
        ) {
          continue;
        }
        await withRetry(
          () =>
            conn.execute({
              sqlText: `ALTER TABLE ${qualifiedStaging} ALTER COLUMN ${quoteStoredSnowflakeName(name)} SET DATA TYPE ${type}`,
            }),
          this.retryOpts('alter_staging_column')
        );
      }
      for (const [name, type] of wanted) known.set(name, type);
    }
    return deferred ? { replaceTarget: { clusterBy: deferred.clusterBy } } : undefined;
  }

  async loadStagingFile(
    ref: StagingTableRef,
    filePath: string,
    columns: SchemaColumn[],
    sourceEncoding: BatchEncoding = { format: 'jsonl' }
  ): Promise<LoadResult> {
    await this.refreshConnectionIfNeeded();
    const conn = this.getConn();
    const fileName = filePath.split('/').pop();
    if (!fileName) throw new Error(`Invalid file path "${filePath}": cannot extract file name`);
    // An unquoted table stage resolves to the upper-case name the staging table was created with.
    const stagedFile = `@%${ref.staging.toUpperCase()}/${fileName}`;
    await withRetry(
      () => conn.uploadFile({ srcPath: filePath, destLoc: stagedFile }),
      this.retryOpts('upload_staging_file')
    );
    this.throwIfCancelled();
    const result = await withRetry(
      () =>
        conn.execute({
          sqlText: buildSnowflakeCopyIntoSql(
            {
              escapeJsonFieldName,
              mapColumnType: mapSnowflakeColumnType,
              quoteIdentifier: quoteSnowflakeIdentifier,
            },
            this.qualifiedStaging(ref),
            stagedFile,
            columns,
            sourceEncoding.format,
            true
          ),
        }),
      this.retryOpts('copy_into_staging')
    );
    return { rowsAffected: copyLoadedRows(result) };
  }

  /**
   * Publish one staging table on a connection of its own. A missing or empty staging table means
   * an earlier publish committed, so a retry changes nothing. A transaction that fails rolls back
   * and leaves staging as it was. A COMMIT whose reply never came may still have applied, and a
   * workload identity loader does not retry, so after such a failure staging is read again on a
   * new connection: empty staging counts as published.
   */
  async publishStagedTable(unit: StagedTablePublish): Promise<StagedPublishResult> {
    const safeSchema = sanitizeSchemaName(unit.schema);
    const safeTable = sanitizeTableName(unit.table);
    if (unit.ownershipMarker !== undefined) {
      this.tableOwnershipMarkers.set(`${safeSchema}.${safeTable}`, unit.ownershipMarker);
    }
    if (!unit.created) {
      if (unit.replace && unit.replace.values.length > 0) {
        await this.deleteRows(safeSchema, safeTable, unit.replace.key, unit.replace.values);
      }
      return { rowsAffected: 0 };
    }
    const progress: PublishProgress = { staged: 0, commitSent: false };
    try {
      return await withRetry(async () => {
        const conn = await this.openConnection();
        try {
          return await this.publishOn(conn, unit, safeSchema, safeTable, progress);
        } finally {
          await conn.destroy().catch(() => undefined);
        }
      }, this.retryOpts('publish_table'));
    } catch (error) {
      if (progress.commitSent && (await this.stagingIsSpent(unit))) {
        return { rowsAffected: progress.staged };
      }
      throw error;
    }
  }

  /**
   * Whether staging holds no rows any more: the table is gone or empty. After a failure past the
   * COMMIT this says it applied, because the transaction empties staging with the target's change.
   * False when staging still holds rows or this cannot be read, and then the publish fails with its
   * own error.
   */
  private async stagingIsSpent(unit: StagedTablePublish): Promise<boolean> {
    let conn: SnowflakeConnectionLike | undefined;
    try {
      conn = await this.openConnection();
      const stored = await this.storedColumns(
        conn,
        unit.stagingSchema.toUpperCase(),
        unit.staging.toUpperCase()
      );
      if (stored.length === 0) return true;
      const counted = await conn.execute({
        sqlText: `SELECT COUNT(*) AS STAGED FROM ${this.qualifiedStaging(unit)}`,
      });
      return Number(counted.getRows()[0]?.['STAGED'] ?? 0) === 0;
    } catch (error) {
      this.logger?.warn('publish_recheck_failed', {
        table: unit.staging,
        error: this.sanitizeError(error).message,
      });
      return false;
    } finally {
      await conn?.destroy().catch(() => undefined);
    }
  }

  private async publishOn(
    conn: SnowflakeConnectionLike,
    unit: StagedTablePublish,
    safeSchema: string,
    safeTable: string,
    progress: PublishProgress
  ): Promise<StagedPublishResult> {
    const marker = this.tableOwnershipMarkers.get(`${safeSchema}.${safeTable}`);
    const quoteTarget =
      marker === undefined ? quoteSnowflakeIdentifier : quoteSnowflakeIdentifierPreservingCase;
    const target = `${quoteSnowflakeIdentifier(safeSchema)}.${quoteTarget(safeTable)}`;
    const targetSchema = safeSchema.toUpperCase();
    const targetTable = marker === undefined ? safeTable.toUpperCase() : safeTable;
    const staging = this.qualifiedStaging(unit);
    const stagingColumns = await this.storedColumns(
      conn,
      unit.stagingSchema.toUpperCase(),
      unit.staging.toUpperCase()
    );
    if (stagingColumns.length === 0) return { rowsAffected: 0, alreadyPublished: true };
    const assertOwned = async (): Promise<void> => {
      if (marker === undefined) return;
      await this.assertTableOwnership(conn, target, targetSchema, targetTable, marker);
    };
    const run = (sqlText: string, binds?: string[]) =>
      conn.execute({ sqlText, ...(binds ? { binds } : {}) });
    const countStaged = async (): Promise<number> => {
      const counted = await run(`SELECT COUNT(*) AS STAGED FROM ${staging}`);
      return Number(counted.getRows()[0]?.['STAGED'] ?? 0);
    };
    // After the commit the transaction has emptied staging, so a drop that fails must not fail the
    // publish: a unit that reports failure makes the host discard the run and keep its cursor, and
    // the next run loads the rows again.
    const dropStagingAfterCommit = async (): Promise<void> => {
      try {
        await run(`DROP TABLE IF EXISTS ${staging}`);
      } catch (error) {
        this.logger?.warn('staging_table_drop_failed', {
          table: unit.staging,
          error: this.sanitizeError(error).message,
        });
      }
    };

    if (unit.replaceTarget) {
      // The replace never empties staging, so its drop is strict: a failed drop fails the unit,
      // the host discards the run, and a later publish of this folder cannot run the replace again
      // and put the staged rows back over newer ones. A failed full refresh is harmless.
      const staged = await countStaged();
      if (staged === 0) {
        await run(`DROP TABLE IF EXISTS ${staging}`);
        return { rowsAffected: unit.rows ?? 0 };
      }
      assertStagedRows(unit, staged);
      await assertOwned();
      await run(
        buildSnowflakeReplaceTargetSql({
          target,
          staging,
          stagingColumns,
          ...(marker === undefined ? {} : { comment: marker }),
        })
      );
      if (unit.replaceTarget.clusterBy.length > 0) {
        await run(
          `ALTER TABLE ${target} CLUSTER BY (${unit.replaceTarget.clusterBy.map(quoteSnowflakeIdentifier).join(', ')})`
        );
      }
      await run(`DROP TABLE IF EXISTS ${staging}`);
      return { rowsAffected: staged };
    }

    await run('BEGIN');
    let staged: number;
    try {
      staged = await countStaged();
      if (staged > 0) {
        assertStagedRows(unit, staged);
        progress.staged = staged;
        await assertOwned();
        const fullRefresh = unit.strategy === 'full_refresh';
        const values = unit.replace?.values ?? [];
        if (!fullRefresh && unit.replace) {
          for (let index = 0; index < values.length; index += DELETE_BATCH_SIZE) {
            const batch = values.slice(index, index + DELETE_BATCH_SIZE);
            await run(
              `DELETE FROM ${target} WHERE ${quoteSnowflakeIdentifier(unit.replace.key)} IN (${batch.map(() => '?').join(', ')})`,
              batch
            );
          }
        }
        const targetColumns = new Set(await this.storedColumns(conn, targetSchema, targetTable));
        await run(
          buildSnowflakePublishInsertSql({
            target,
            staging,
            columns: stagingColumns.filter(
              (name) => name !== SYSTEM_COLUMNS.LOADED_AT.toUpperCase() && targetColumns.has(name)
            ),
            overwrite: fullRefresh,
          })
        );
        // A concurrent publisher can read the same staging snapshot. Only the
        // transaction that drains those rows may keep its target write.
        const deletion = await run(`DELETE FROM ${staging}`);
        const deleted = Object.entries(deletion.getRows()[0] ?? {}).find(
          ([name]) => name.toLowerCase() === 'number of rows deleted'
        )?.[1];
        if (
          (typeof deleted !== 'number' && typeof deleted !== 'string') ||
          Number(deleted) !== staged
        ) {
          throw new Error(
            'Snowflake staging rows changed during publish. Its target write was rolled back.'
          );
        }
      }
      progress.commitSent = true;
      await run('COMMIT');
    } catch (error) {
      await run('ROLLBACK').catch(() => undefined);
      throw this.sanitizeError(error);
    }
    await dropStagingAfterCommit();
    return { rowsAffected: staged > 0 ? staged : (unit.rows ?? 0) };
  }

  async dropStagingTable(ref: Pick<StagingTableRef, 'stagingSchema' | 'staging'>): Promise<void> {
    await this.refreshConnectionIfNeeded();
    const conn = this.getConn();
    await withRetry(
      () => conn.execute({ sqlText: `DROP TABLE IF EXISTS ${this.qualifiedStaging(ref)}` }),
      this.retryOpts('drop_staging_table')
    );
    this.stagingColumns.delete(`${ref.stagingSchema}.${ref.staging}`);
  }

  async listStagingTables(schema: string): Promise<string[]> {
    await this.refreshConnectionIfNeeded();
    const conn = this.getConn();
    const result = await withRetry(
      () =>
        conn.execute({
          sqlText:
            `SELECT TABLE_NAME FROM ${quoteSnowflakeIdentifier(this.database)}.INFORMATION_SCHEMA.TABLES ` +
            `WHERE TABLE_SCHEMA = '${sanitizeSchemaName(schema).toUpperCase()}' ` +
            "AND STARTSWITH(TABLE_NAME, '_DOGSLED_STG_')",
        }),
      this.retryOpts('list_staging_tables')
    );
    return result.getRows().map((row) => String(row['TABLE_NAME']));
  }

  private qualifiedStaging(ref: Pick<StagingTableRef, 'stagingSchema' | 'staging'>): string {
    return `${quoteSnowflakeIdentifier(sanitizeSchemaName(ref.stagingSchema))}.${quoteSnowflakeIdentifier(ref.staging)}`;
  }

  /** A table's stored column names in order; none when the table does not exist. */
  private async storedColumns(
    conn: SnowflakeConnectionLike,
    metadataSchema: string,
    metadataTable: string
  ): Promise<string[]> {
    const result = await conn.execute({
      sqlText:
        `SELECT COLUMN_NAME FROM ${quoteSnowflakeIdentifier(this.database)}.INFORMATION_SCHEMA.COLUMNS ` +
        `WHERE TABLE_SCHEMA = '${metadataSchema}' AND TABLE_NAME = '${metadataTable}' ORDER BY ORDINAL_POSITION`,
    });
    return result.getRows().map((row) => String(row['COLUMN_NAME']));
  }

  /** A new connection with the destination's current credentials, for one publish transaction. */
  private async openConnection(): Promise<SnowflakeConnectionLike> {
    this.throwIfCancelled();
    let token: string | undefined;
    if (this.workloadIdentityToken) {
      assertSnowflakeWorkloadIdentityUsable({
        expiresAt: this.workloadIdentityExpiresAt,
        now: this.now(),
      });
      token = this.workloadIdentityToken;
    } else if (this.tokenSource) {
      await this.refreshConnectionIfNeeded();
      token = this.currentAccessToken?.accessToken;
    } else {
      token = this.accessToken;
    }
    const conn = this.createConnection(this.buildConnectionConfig(token));
    try {
      await conn.connect();
    } catch (error) {
      throw this.sanitizeError(error);
    }
    return conn;
  }
}
