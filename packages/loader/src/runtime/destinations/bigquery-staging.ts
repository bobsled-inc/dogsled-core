/**
 * Staged mode for BigQuery. Rows wait in a staging table built from the stream's columns, without
 * partitions, so a staging load never meets the 4,000-partition limit of one job. It expires after
 * three days if nothing drops it, and a publish after that finds no table and reports the rows the
 * run staged. Publish runs one multi-statement transaction per table: a full refresh truncates
 * the target, REPLACE slices are deleted, the staged rows are inserted with `_dogsled_loaded_at`
 * set at publish, and the staging table is truncated. Staging only holds rows a run loaded, so an
 * empty staging table means an earlier publish committed. A try sends its script under a job ID
 * of its own, which every resend of that try shares: a resend after a lost reply gets a 409, and
 * the loader waits on the job that exists, so the script runs once. The script also acts only
 * while staging holds rows, as a second line. A failure after the send asks BigQuery how the job
 * ended, in the location of the staging table, before it reads staging again. It waits as long as
 * the attempt allows, worked out when the wait starts and ended by the clock: the time left
 * before its deadline then, less the margin kept for completion, and at least ten minutes (thirty
 * without a deadline). The loader requests cancellation for a job that still runs. If it cannot
 * confirm a terminal state or observe staging drained, it reports an unknown outcome with the job
 * identity for recovery. Dropping staging after a confirmed commit is best effort.
 */

import { randomUUID } from 'node:crypto';

import {
  assertStagedRows,
  reverseMapDbType,
  sanitizeSchemaName,
  sanitizeTableName,
  StagingNotPermittedError,
  SYSTEM_COLUMNS,
} from './database.js';
import { BigQueryDestination } from './bigquery.js';
import { bigQueryLabelValue, quoteBqIdentifier } from './bigquery-identifiers.js';
import { mapBigQueryType, normalizeBqType } from './bigquery-type-mapping.js';
import { withRetry } from '../retry.js';
import { publishJobWaitMs } from '../staged/limits.js';
import { StagedPublishOutcomeUnknownError } from '../staged/publish.js';

import type { BatchEncoding, SchemaColumn } from '@bobsled-inc/protocol';
import type { VectorColumnSql } from '../vector-columns/labels.js';
import type {
  BigQueryClientLike,
  BigQueryDestinationOptions,
  BigQueryJobLike,
} from './bigquery-types.js';
import type {
  LoadResult,
  SchemaComparisonResult,
  StagedPublishResult,
  StagedTablePublish,
  StagingDestination,
  StagingTableRef,
} from './database.js';

/** BigQuery accepts table names of up to 1,024 characters. */
export const BIGQUERY_MAX_TABLE_NAME_LENGTH = 1_024;

const STAGING_EXPIRY_DAYS = 3;
const DAY_MS = 24 * 60 * 60 * 1_000;
/**
 * How often a failed publish asks BigQuery how its job ended. It asks until the wait is over, and
 * then cancels a job that still runs, and gives it up to 60 looks more to end.
 */
export const PUBLISH_SETTLE_INTERVAL_MS = 5_000;
export const PUBLISH_CANCEL_ATTEMPTS = 60;

/**
 * Days of the partition column one INSERT may cover. One job may change at most 4,000 partitions;
 * the first slice also takes the NULL partition, so each window leaves room for it.
 */
const PUBLISH_WINDOW_DAYS: Readonly<Record<string, number>> = {
  HOUR: Math.floor(3_999 / 24),
  DAY: 3_999,
  MONTH: 3_998 * 28,
  YEAR: 3_998 * 365,
};

export function qualifiedBigQueryTable(schema: string, table: string): string {
  return `${quoteBqIdentifier(schema)}.${quoteBqIdentifier(table)}`;
}

/** The staging table's columns: the stream's, plus the two system columns. */
export function bigQueryStagingColumns(columns: SchemaColumn[]): Map<string, string> {
  return new Map([
    ...columns.map((column): [string, string] => [column.name, mapBigQueryType(column)]),
    [SYSTEM_COLUMNS.TIME_EXTRACTED, 'TIMESTAMP'],
    [SYSTEM_COLUMNS.LOADED_AT, 'TIMESTAMP'],
  ]);
}

export function createBigQueryStagingTableSql(
  qualifiedStaging: string,
  columns: ReadonlyMap<string, string>
): string {
  const definitions = [...columns].map(([name, type]) => `${quoteBqIdentifier(name)} ${type}`);
  return (
    `CREATE TABLE IF NOT EXISTS ${qualifiedStaging} (${definitions.join(', ')}) ` +
    `OPTIONS(expiration_timestamp = TIMESTAMP_ADD(CURRENT_TIMESTAMP(), INTERVAL ${STAGING_EXPIRY_DAYS} DAY))`
  );
}

/**
 * Whether BigQuery refused an operation for lack of permission. A 403 alone is not enough: quota
 * and rate limit errors also come as 403, and those must fail the load, not move it to a direct one.
 */
export function isBigQueryPermissionDenied(error: unknown): boolean {
  const candidate = error as {
    errors?: Array<{ reason?: unknown }>;
    message?: unknown;
  } | null;
  if (candidate?.errors?.some((detail) => detail?.reason === 'accessDenied')) return true;
  return typeof candidate?.message === 'string' && /access denied/i.test(candidate.message);
}

/** BigQuery refuses a job whose ID exists already with a 409: the job is there. */
export function isBigQueryJobExists(error: unknown): boolean {
  const candidate = error as {
    code?: unknown;
    errors?: Array<{ reason?: unknown }>;
    message?: unknown;
  } | null;
  if (candidate?.code === 409) return true;
  if (candidate?.errors?.some((detail) => detail?.reason === 'duplicate')) return true;
  return typeof candidate?.message === 'string' && /already exists: job/i.test(candidate.message);
}

/**
 * How a publish job ended, as BigQuery says. `cancelled` is a job that still ran after the wait,
 * which the loader cancelled, and `waitMs` is the wait it gave the job. `unknown` is one that
 * BigQuery could not be asked about, or did not answer for, in time, and then the caller reads
 * staging instead.
 */
type PublishJobOutcome =
  | { ended: 'committed' }
  | { ended: 'failed'; message: string; reason?: string }
  | { ended: 'cancelled'; message: string; waitMs: number }
  | { ended: 'unknown' };

/** One look at a publish job: how it ended, that it still runs, or that it cannot be read. */
type PublishJobLook = PublishJobOutcome | 'running' | 'unreadable';

/** A transaction BigQuery cancelled because another one changed the same table. */
export function isConcurrentUpdateAbort(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /aborted due to concurrent update/i.test(text);
}

function isoDay(time: number): string {
  return new Date(time).toISOString().slice(0, 10);
}

/**
 * WHERE conditions that split an INSERT by the target's time partitions, so no statement changes
 * more than 4,000 partitions. None when every staged row fits one statement.
 */
export function bigQueryPublishSlices(
  partition: { column: string; type?: string } | undefined,
  minDate: string | undefined,
  maxDate: string | undefined
): string[] {
  if (!partition || !minDate || !maxDate) return [];
  const window = PUBLISH_WINDOW_DAYS[partition.type ?? 'DAY'] ?? PUBLISH_WINDOW_DAYS['DAY']!;
  const first = Date.parse(`${minDate}T00:00:00Z`);
  const last = Date.parse(`${maxDate}T00:00:00Z`);
  if (!Number.isFinite(first) || !Number.isFinite(last) || (last - first) / DAY_MS < window) {
    return [];
  }
  const day = `DATE(${quoteBqIdentifier(partition.column)})`;
  const slices: string[] = [];
  for (let start = first; start <= last; start += window * DAY_MS) {
    const range = `${day} >= DATE '${isoDay(start)}' AND ${day} < DATE '${isoDay(start + window * DAY_MS)}'`;
    slices.push(
      slices.length === 0 ? `(${range}) OR ${quoteBqIdentifier(partition.column)} IS NULL` : range
    );
  }
  return slices;
}

/**
 * One transaction that moves a staging table's rows into its target and empties staging. It acts
 * only while staging holds rows, so a second run of the same script, which a resend after a lost
 * reply causes, changes nothing: it would otherwise truncate the target and insert nothing.
 * BigQuery's transactions page does not list control flow among the statements a transaction
 * supports, and does not bar it. The IF block has not run against BigQuery yet; if BigQuery
 * rejects it, every publish fails with a script error and changes nothing.
 */
export function buildBigQueryPublishScript(input: {
  target: string;
  staging: string;
  columns: string[];
  fullRefresh: boolean;
  replaceKey?: string;
  slices: string[];
}): string {
  const list = input.columns.map(quoteBqIdentifier).join(', ');
  const loadedAt = quoteBqIdentifier(SYSTEM_COLUMNS.LOADED_AT);
  const insert = (where?: string) =>
    `INSERT INTO ${input.target} (${list}, ${loadedAt}) SELECT ${list}, CURRENT_TIMESTAMP() ` +
    `FROM ${input.staging}${where === undefined ? '' : ` WHERE ${where}`};`;
  return [
    'BEGIN TRANSACTION;',
    `IF (SELECT COUNT(*) FROM ${input.staging}) > 0 THEN`,
    ...(input.fullRefresh ? [`TRUNCATE TABLE ${input.target};`] : []),
    ...(!input.fullRefresh && input.replaceKey !== undefined
      ? [
          `DELETE FROM ${input.target} WHERE ${quoteBqIdentifier(input.replaceKey)} IN UNNEST(@replace_values);`,
        ]
      : []),
    ...(input.slices.length > 0 ? input.slices.map((slice) => insert(slice)) : [insert()]),
    `TRUNCATE TABLE ${input.staging};`,
    'END IF;',
    'COMMIT TRANSACTION;',
  ].join('\n');
}

/** A BigQuery destination that can also stage rows for a later publish. */
export class BigQueryStagingDestination extends BigQueryDestination implements StagingDestination {
  /** Columns of each staging table this run created. */
  private readonly stagingColumns = new Map<string, Map<string, string>>();

  readonly maxTableNameLength = BIGQUERY_MAX_TABLE_NAME_LENGTH;
  /** When the attempt must have published by; it bounds how long a failed publish waits. */
  private readonly publishDeadlineAt: Date | undefined;

  constructor(options: BigQueryDestinationOptions) {
    super(options);
    this.publishDeadlineAt = options.publishDeadlineAt;
  }

  /** Runs vector column label statements, with `@p0`, `@p1`, ... bound as strings. */
  vectorColumnSql(): VectorColumnSql {
    return {
      dialect: 'bigquery',
      query: async (query, params = []) => {
        const client = await this.getClient();
        const [job] = await this.bqRetry(() =>
          client.createQueryJob({
            query,
            location: this.location,
            ...(params.length
              ? { params: Object.fromEntries(params.map((value, index) => [`p${index}`, value])) }
              : {}),
          })
        );
        return this.waitForJob(job);
      },
      tableColumns: async (schema, table) => {
        const ref = (await this.getClient()).dataset(schema).table(table);
        let metadata;
        try {
          [metadata] = await this.bqRetry(() => ref.getMetadata());
        } catch (error) {
          if ((error as { code?: unknown } | null)?.code === 404) return null;
          throw error;
        }
        return (metadata.schema?.fields ?? []).map((field) => ({
          name: field.name,
          description: field.description ?? null,
        }));
      },
    };
  }

  async prepareStagingTable(ref: StagingTableRef, columns: SchemaColumn[]): Promise<void> {
    const client = await this.getClient();
    const key = `${ref.stagingSchema}.${ref.staging}`;
    const qualifiedStaging = qualifiedBigQueryTable(ref.stagingSchema, ref.staging);
    const wanted = bigQueryStagingColumns(columns);
    const known = this.stagingColumns.get(key);
    if (known === undefined) {
      try {
        const [job] = await this.bqRetry(() =>
          client.createQueryJob({
            query: createBigQueryStagingTableSql(qualifiedStaging, wanted),
            location: this.location,
          })
        );
        await this.waitForJob(job);
      } catch (error) {
        if (!isBigQueryPermissionDenied(error)) throw error;
        throw new StagingNotPermittedError(
          `The BigQuery role cannot create a table in dataset "${ref.stagingSchema}".`,
          { cause: error }
        );
      }
      this.stagingColumns.set(key, wanted);
      return;
    }
    const added: string[] = [];
    const widened: SchemaComparisonResult['typeConflicts'] = [];
    for (const column of columns) {
      const type = mapBigQueryType(column);
      const current = known.get(column.name);
      if (current === undefined) {
        added.push(`${quoteBqIdentifier(column.name)} ${type}`);
      } else if (normalizeBqType(current) !== normalizeBqType(type)) {
        widened.push({
          column: column.name,
          existingType: current,
          expectedType: type,
          existingColumnType: reverseMapDbType(current),
          expectedColumnType: column.type,
        });
      }
    }
    await this.alterTableOnce(client, qualifiedStaging, added, widened);
    for (const [name, type] of wanted) known.set(name, type);
  }

  async loadStagingFile(
    ref: StagingTableRef,
    filePath: string,
    columns: SchemaColumn[],
    sourceEncoding: BatchEncoding = { format: 'jsonl' }
  ): Promise<LoadResult> {
    const client = await this.getClient();
    const table = client.dataset(ref.stagingSchema).table(ref.staging);
    const rowsAffected = await this.loadFileInto(
      table,
      ref.table,
      filePath,
      columns,
      sourceEncoding,
      'WRITE_APPEND'
    );
    return { rowsAffected };
  }

  /**
   * Move one staging table into its target in one transaction. Staging holds only rows a run
   * loaded, so a missing or empty staging table means an earlier publish committed. The check runs
   * again before each try, and inside the script: a transaction BigQuery cancelled for a
   * concurrent update rolled back and is retried, but one that committed without word must not
   * run twice. After an error that follows the send, staging is read again, because the script may
   * have committed although no reply came; empty staging counts as published.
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
    const client = await this.getClient();
    const target = client.dataset(safeSchema).table(safeTable);
    const staging = client.dataset(unit.stagingSchema).table(unit.staging);
    const qualifiedTarget = qualifiedBigQueryTable(safeSchema, safeTable);
    const qualifiedStaging = qualifiedBigQueryTable(unit.stagingSchema, unit.staging);
    return withRetry(
      async () => {
        const [exists] = await this.bqRetry(() => staging.exists());
        if (!exists) return { rowsAffected: 0, alreadyPublished: true };
        await this.assertOwnedTable(safeSchema, safeTable);
        const [targetMetadata] = await this.bqRetry(() => target.getMetadata());
        const [stagingMetadata] = await this.bqRetry(() => staging.getMetadata());
        // `jobs.get` needs the location of a job outside the US and EU multi-regions, and nothing
        // else here knows it, so the publish job is sent and looked up in the location of staging.
        const location = stagingMetadata.location ?? this.location;
        const targetColumns = new Set((targetMetadata.schema?.fields ?? []).map((f) => f.name));
        const stagingColumns = (stagingMetadata.schema?.fields ?? []).map((f) => f.name);
        const partitionColumn = targetMetadata.timePartitioning?.field;
        const partition =
          partitionColumn !== undefined && stagingColumns.includes(partitionColumn)
            ? {
                column: partitionColumn,
                ...(targetMetadata.timePartitioning?.type
                  ? { type: targetMetadata.timePartitioning.type }
                  : {}),
              }
            : undefined;
        const day = partition ? `DATE(${quoteBqIdentifier(partition.column)})` : undefined;
        const [countJob] = await this.bqRetry(() =>
          client.createQueryJob({
            query:
              'SELECT COUNT(*) AS staged' +
              (day
                ? `, FORMAT_DATE('%Y-%m-%d', MIN(${day})) AS min_date, FORMAT_DATE('%Y-%m-%d', MAX(${day})) AS max_date`
                : '') +
              ` FROM ${qualifiedStaging}`,
            location: this.location,
          })
        );
        const [counted] = await this.waitForJob(countJob);
        const staged = Number(counted?.['staged'] ?? 0);
        if (staged === 0) {
          await this.dropStagingAfterPublish(unit);
          return { rowsAffected: unit.rows ?? 0 };
        }
        assertStagedRows(unit, staged);
        const text = (value: unknown) => (typeof value === 'string' ? value : undefined);
        const replace = unit.replace && unit.replace.values.length > 0 ? unit.replace : undefined;
        const script = buildBigQueryPublishScript({
          target: qualifiedTarget,
          staging: qualifiedStaging,
          columns: stagingColumns.filter(
            (name) => name !== SYSTEM_COLUMNS.LOADED_AT && targetColumns.has(name)
          ),
          fullRefresh: unit.strategy === 'full_refresh',
          ...(replace ? { replaceKey: replace.key } : {}),
          slices: bigQueryPublishSlices(
            partition,
            text(counted?.['min_date']),
            text(counted?.['max_date'])
          ),
        });
        await this.assertOwnedTable(safeSchema, safeTable);
        // One job ID for this try. Every resend of the script within it, by the loader or by the
        // client library, carries the same ID, so BigQuery runs the script once. The next try, after
        // a concurrent-update abort, is a new job and takes a new ID.
        const jobId = `dogsled-publish-${randomUUID()}`;
        try {
          const job = await this.sendPublishJob(client, jobId, location, {
            query: script,
            labels: {
              dogsled_stream: bigQueryLabelValue(safeTable),
              dogsled_strategy: unit.strategy,
            },
            ...(replace && unit.strategy !== 'full_refresh'
              ? { params: { replace_values: replace.values } }
              : {}),
          });
          await this.waitForJob(job);
        } catch (error) {
          // The job may still run, or have committed, though no reply came. Ask BigQuery how it
          // ended before anything is read from staging: a script that is still running would show
          // staging full even though the transaction may commit later. If cancellation cannot
          // be confirmed, retain the job identity so the caller can reconcile the outcome.
          const outcome = await this.settlePublishJob(client, jobId, location);
          if (outcome.ended === 'failed') throw new Error(outcome.message, { cause: error });
          if (outcome.ended === 'cancelled' && !(await this.stagingIsSpent(unit))) {
            throw new Error(
              `The publish script of ${safeTable} still ran after ` +
                `${Math.round(outcome.waitMs / 60_000)} minutes of waiting, so it ` +
                `was cancelled and nothing was published. BigQuery said: ${outcome.message}`,
              { cause: error }
            );
          }
          if (outcome.ended === 'unknown' && !(await this.stagingIsSpent(unit))) {
            throw new StagedPublishOutcomeUnknownError(
              `BigQuery publish outcome is unknown for job ${jobId}` +
                (location ? ` in ${location}` : '') +
                '. Check the job before retrying or discarding staging.',
              jobId,
              location
            );
          }
        }
        await this.dropStagingAfterPublish(unit);
        return { rowsAffected: staged };
      },
      {
        maxAttempts: 3,
        initialDelayMs: 60_000,
        retryable: isConcurrentUpdateAbort,
        onRetry: (attempt, delay, error) => {
          this.logger?.warn('publish_retry', {
            attempt,
            delay,
            error: error.message,
            stream: safeTable,
          });
        },
      }
    );
  }

  /**
   * Send the publish script under its job ID. If BigQuery answers that a job of that ID exists,
   * an earlier send of this try reached it and only its reply was lost, so take that job.
   */
  private async sendPublishJob(
    client: BigQueryClientLike,
    jobId: string,
    location: string | undefined,
    request: { query: string; labels: Record<string, string>; params?: Record<string, unknown> }
  ): Promise<BigQueryJobLike> {
    try {
      const [job] = await this.bqRetry(() =>
        client.createQueryJob({ ...request, location, jobId })
      );
      return job;
    } catch (error) {
      if (!isBigQueryJobExists(error) || !client.job) throw error;
      return client.job(jobId, { location });
    }
  }

  /**
   * Wait until BigQuery says how a publish job ended, for as long as the attempt allows from now.
   * The wait is worked out here, when it starts, from the time left before the deadline, and the
   * clock ends it, not a count of looks: a table whose job fails late in the run gets the time
   * that is left, and a slow look cannot stretch it. `committed` and `failed` settle it. A job
   * that still runs when the wait is over receives a cancellation request and another bounded
   * wait for terminal status. `unknown` means it could not
   * be told: BigQuery has no such job in this location (a 404, which a job in another location
   * answers too), or it did not answer in time, or it refused the cancel. The caller reads
   * staging instead.
   */
  private async settlePublishJob(
    client: BigQueryClientLike,
    jobId: string,
    location: string | undefined
  ): Promise<PublishJobOutcome> {
    const job = client.job?.(jobId, { location });
    if (!job?.getMetadata) return { ended: 'unknown' };
    const waitMs = publishJobWaitMs(this.publishDeadlineAt, new Date());
    const endsAt = Date.now() + waitMs;
    let running = false;
    for (;;) {
      const seen = await this.lookAtPublishJob(job);
      if (typeof seen === 'object') return seen;
      if (seen === 'running') running = true;
      const left = endsAt - Date.now();
      if (left <= 0) break;
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(PUBLISH_SETTLE_INTERVAL_MS, left))
      );
    }
    return running ? this.cancelPublishJob(job, waitMs) : { ended: 'unknown' };
  }

  /** One look at a publish job. A 404, or a call that was cancelled, ends the wait as `unknown`. */
  private async lookAtPublishJob(job: BigQueryJobLike): Promise<PublishJobLook> {
    try {
      const [metadata] = await this.bqRetry(() => job.getMetadata!());
      const status = metadata?.status;
      if (status?.state === 'DONE') {
        return status.errorResult
          ? {
              ended: 'failed',
              message: status.errorResult.message ?? 'The publish script failed.',
              ...(status.errorResult.reason ? { reason: status.errorResult.reason } : {}),
            }
          : { ended: 'committed' };
      }
      return status?.state === 'RUNNING' || status?.state === 'PENDING' ? 'running' : 'unreadable';
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === 404) return { ended: 'unknown' };
      if (error instanceof Error && /operation cancelled/i.test(error.message)) {
        return { ended: 'unknown' };
      }
      return 'unreadable';
    }
  }

  /**
   * Ask BigQuery to cancel a publish job that still runs, and wait until it ends. A cancelled job
   * ends with an error and BigQuery rolls its transaction back. A script that committed first
   * ends without one, and counts as committed. `waitMs` is the wait the job had, which the
   * message of a publish that fails names.
   */
  private async cancelPublishJob(job: BigQueryJobLike, waitMs: number): Promise<PublishJobOutcome> {
    if (!job.cancel) return { ended: 'unknown' };
    try {
      await this.bqRetry(() => job.cancel!());
    } catch (error) {
      this.logger?.warn('publish_cancel_failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return { ended: 'unknown' };
    }
    for (let look = 0; look < PUBLISH_CANCEL_ATTEMPTS; look += 1) {
      const seen = await this.lookAtPublishJob(job);
      if (typeof seen === 'object') {
        if (
          seen.ended === 'failed' &&
          (seen.reason === 'stopped' || /cancel/i.test(seen.message))
        ) {
          return { ended: 'cancelled', message: seen.message, waitMs };
        }
        return seen;
      }
      await new Promise((resolve) => setTimeout(resolve, PUBLISH_SETTLE_INTERVAL_MS));
    }
    return { ended: 'unknown' };
  }

  /**
   * Whether staging holds no rows any more: the table is gone or empty. After a publish that
   * failed past the send, this says the script committed, because it empties staging in the
   * transaction that changes the target. False when staging still holds rows or this cannot be
   * read, and then the publish fails with its own error.
   */
  private async stagingIsSpent(unit: StagedTablePublish): Promise<boolean> {
    try {
      const client = await this.getClient();
      const staging = client.dataset(unit.stagingSchema).table(unit.staging);
      const [exists] = await this.bqRetry(() => staging.exists());
      if (!exists) return true;
      const [job] = await this.bqRetry(() =>
        client.createQueryJob({
          query: `SELECT COUNT(*) AS staged FROM ${qualifiedBigQueryTable(unit.stagingSchema, unit.staging)}`,
          location: this.location,
        })
      );
      const [counted] = await this.waitForJob(job);
      return Number(counted?.['staged'] ?? 0) === 0;
    } catch (error) {
      this.logger?.warn('publish_recheck_failed', {
        table: unit.staging,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  /**
   * Drop staging once its rows are published. A failure costs nothing, since staging is empty,
   * expires and falls to the sweep of a later staged load, and it must not fail a publish that
   * committed: the host would discard the run and keep its cursor, and the next run would load
   * the same rows again.
   */
  private async dropStagingAfterPublish(unit: StagedTablePublish): Promise<void> {
    try {
      await this.dropStagingTable(unit);
    } catch (error) {
      this.logger?.warn('staging_table_drop_failed', {
        table: unit.staging,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async dropStagingTable(ref: Pick<StagingTableRef, 'stagingSchema' | 'staging'>): Promise<void> {
    const client = await this.getClient();
    const [job] = await this.bqRetry(() =>
      client.createQueryJob({
        query: `DROP TABLE IF EXISTS ${qualifiedBigQueryTable(ref.stagingSchema, ref.staging)}`,
        location: this.location,
      })
    );
    await this.waitForJob(job);
    this.stagingColumns.delete(`${ref.stagingSchema}.${ref.staging}`);
  }

  async listStagingTables(schema: string): Promise<string[]> {
    const client = await this.getClient();
    const [job] = await this.bqRetry(() =>
      client.createQueryJob({
        query:
          `SELECT table_name FROM ${quoteBqIdentifier(sanitizeSchemaName(schema))}.INFORMATION_SCHEMA.TABLES ` +
          "WHERE STARTS_WITH(table_name, '_dogsled_stg_')",
        location: this.location,
      })
    );
    const rows = await this.waitForJob(job);
    return rows.map((row) => String(row['table_name']));
  }
}
