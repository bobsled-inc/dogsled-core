/**
 * Staged mode for ClickHouse. Rows wait in a staging table made AS the target, with its columns,
 * engine, partition and order keys, so whole partitions can move from it. An append moves each
 * staged partition into the target with MOVE PARTITION, which takes it out of staging, so a retry
 * moves only what is left, and drops staging only once it is empty. A full refresh swaps the
 * tables with EXCHANGE TABLES on Atomic and Shared databases, and elsewhere replaces each
 * partition with REPLACE PARTITION and drops the target partitions staging lacks. These
 * operations move parts as they are, so `_dogsled_loaded_at` keeps the staging load time, and
 * they fire no materialized view. So a target loads directly instead when it feeds one, is
 * replicated, has an engine other than a MergeTree (only those have partitions to move), or is
 * one that the user lacks the privileges to publish to.
 *
 * A staging table that exists when a new run first prepares it is dropped and made again: the
 * attempt fixes its name, so it is a leftover of an earlier try, which can still carry a swap
 * marker or the comment that says a delete is done, and no count of rows shows that. The marker
 * can outlive the table, so the target gets its own comment back whenever the marker names this
 * staging name. Before a publish moves anything, staging is counted. A full refresh of a MergeTree
 * or SharedMergeTree table needs the run's count. Any other table refuses only more than the
 * run's: a rerun of an append finds fewer once some partitions moved, and the other MergeTree
 * engines (Replacing, Summing, Aggregating, Collapsing) merge rows as they arrive, so their
 * staging can hold fewer rows than the run staged. Nothing staged moves nothing, as a swap or a
 * replacement by partitions uses the same result as a swap.
 *
 * A move that fails after it may have run, as a lost reply does, is settled by reading staging
 * again: an append has moved everything when staging is empty. After an EXCHANGE, staging holds the
 * old rows, so empty staging means nothing there; the marker on the target tells instead. Cleanup
 * after the last move only logs when it fails, so a failed drop of staging, or of the comment that
 * gives the target its own back, does not fail a publish that committed. A full refresh that
 * swapped keeps the marker on the target until the old table is gone, because the marker is what
 * stops a rerun from swapping the tables back.
 *
 * Publish is not one transaction. A move that fails on a later partition (a lock timeout,
 * back-pressure from inserts, `max_parts_to_move`) leaves the earlier partitions published, and
 * the next run loads them again. Publish statements wait up to ten minutes for a reply, less near
 * the attempt's deadline, because a client that gave up while the server still moved parts would
 * read staging before the move landed.
 */

import {
  assertStagedRows,
  sanitizeSchemaName,
  sanitizeTableName,
  StagingNotPermittedError,
} from './database.js';
import {
  buildClickHouseRow,
  ClickHouseDestination,
  escapeStringLiteral,
  insertBatchNoRetry,
  quoteIdentifier,
} from './clickhouse.js';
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

/** ClickHouse keeps a table in a folder named after it; this leaves room for its escaping. */
export const CLICKHOUSE_MAX_TABLE_NAME_LENGTH = 200;
const STAGED_INSERT_ROWS = 10_000;
/** Staging's comment once publish deleted the REPLACE slices, so a retry does not delete again. */
export const SLICES_DELETED_COMMENT = 'dogsled: REPLACE slices deleted';
const EXCHANGE_PREFIX = 'dogsled-exchange:';
/** Only a MergeTree-family engine (`MergeTree`, `ReplacingMergeTree`, ...) has partitions to move. */
const MERGE_TREE = /MergeTree$/;
/**
 * Engines whose staging table keeps every row it is given, so a full refresh counts the run's rows
 * there. Staging takes the target's engine, and the others collapse rows as they arrive
 * (`optimize_on_insert`) and as they merge.
 */
const EXACT_COUNT_ENGINES = new Set(['MergeTree', 'SharedMergeTree']);
/**
 * What staged publish asks of the user, by ClickHouse's privilege names, from its sources
 * (InterpreterAlterQuery.cpp and InterpreterRenameQuery.cpp): `MOVE PARTITION ... TO TABLE` needs
 * ALTER MOVE PARTITION on staging and INSERT on the target; `REPLACE PARTITION ... FROM` needs
 * SELECT on staging, and ALTER DELETE and INSERT on the target; `ALTER ... DELETE` and
 * `DROP PARTITION` need ALTER DELETE; `MODIFY COMMENT` needs ALTER MODIFY COMMENT; `EXCHANGE
 * TABLES` needs SELECT, DROP TABLE, CREATE TABLE and INSERT on both tables. Staging also takes
 * a column that the target gained during the run (`matchColumns`), with ADD COLUMN and MODIFY
 * COLUMN, which need ALTER ADD COLUMN and ALTER MODIFY COLUMN. Staging and the target are both
 * held to the whole list, whichever way a table publishes.
 */
const PUBLISH_PRIVILEGES = [
  'SELECT',
  'INSERT',
  'CREATE TABLE',
  'DROP TABLE',
  'ALTER DELETE',
  'ALTER MOVE PARTITION',
  'ALTER MODIFY COMMENT',
  'ALTER ADD COLUMN',
  'ALTER MODIFY COLUMN',
] as const;

interface ClickHouseTableInfo {
  name: string;
  engine: string;
  comment: string;
  partition_key: string;
  sorting_key: string;
  primary_key: string;
  storage_policy: string;
  dependencies_table: string[];
}

export function isClickHousePermissionDenied(error: unknown): boolean {
  const candidate = error as { code?: unknown; type?: unknown; message?: unknown } | null;
  if (String(candidate?.code) === '497' || candidate?.type === 'ACCESS_DENIED') return true;
  return (
    typeof candidate?.message === 'string' &&
    /ACCESS_DENIED|Not enough privileges/i.test(candidate.message)
  );
}

/** A server that does not know the statement answers with a syntax error (code 62). */
export function isClickHouseSyntaxError(error: unknown): boolean {
  const candidate = error as { code?: unknown; type?: unknown; message?: unknown } | null;
  if (String(candidate?.code) === '62' || candidate?.type === 'SYNTAX_ERROR') return true;
  return (
    typeof candidate?.message === 'string' && /SYNTAX_ERROR|Syntax error/i.test(candidate.message)
  );
}

/**
 * The comment a swapped target carries until publish gives it back its own: the staging table it
 * came from, and the target's comment before the swap.
 */
export function exchangeComment(staging: string, original: string): string {
  return `${EXCHANGE_PREFIX}${staging}:${Buffer.from(original).toString('base64')}`;
}

export function parseExchangeComment(
  comment: string
): { staging: string; original: string } | undefined {
  if (!comment.startsWith(EXCHANGE_PREFIX)) return undefined;
  const rest = comment.slice(EXCHANGE_PREFIX.length);
  const separator = rest.lastIndexOf(':');
  if (separator < 1) return undefined;
  return {
    staging: rest.slice(0, separator),
    original: Buffer.from(rest.slice(separator + 1), 'base64').toString(),
  };
}

const sameKeys = (left?: ClickHouseTableInfo, right?: ClickHouseTableInfo): boolean =>
  left !== undefined &&
  right !== undefined &&
  left.engine === right.engine &&
  left.partition_key === right.partition_key &&
  left.sorting_key === right.sorting_key &&
  left.primary_key === right.primary_key &&
  left.storage_policy === right.storage_policy;

/** A ClickHouse destination that can also stage rows for a later publish. */
export class ClickHouseStagingDestination
  extends ClickHouseDestination
  implements StagingDestination
{
  readonly maxTableNameLength = CLICKHOUSE_MAX_TABLE_NAME_LENGTH;
  /** Staging tables this process has prepared, by name. */
  private readonly prepared = new Set<string>();

  async prepareStagingTable(ref: StagingTableRef, _columns: SchemaColumn[]): Promise<void> {
    const database = sanitizeSchemaName(ref.schema);
    const target = sanitizeTableName(ref.table);
    const staging = this.qualified(database, ref.staging);
    const tables = await this.tables(database, [target, ref.staging]);
    if (!this.prepared.has(ref.staging)) {
      await this.dropLeftover(
        database,
        target,
        ref.staging,
        tables.get(target)?.comment ?? '',
        tables.has(ref.staging)
      );
      tables.delete(ref.staging);
    }
    this.prepared.add(ref.staging);
    if (tables.has(ref.staging)) {
      await this.matchColumns(database, target, ref.staging);
      return;
    }
    const info = tables.get(target);
    if ((info?.dependencies_table.length ?? 0) > 0 || info?.engine.startsWith('Replicated')) {
      throw new StagingNotPermittedError(
        `ClickHouse table ${database}.${target} feeds materialized views or is replicated, ` +
          'and whole partitions cannot move into it as staged publish needs.'
      );
    }
    if (info && !MERGE_TREE.test(info.engine)) {
      throw new StagingNotPermittedError(
        `ClickHouse table ${database}.${target} uses the ${info.engine} engine, and staged ` +
          'publish moves whole partitions, which only MergeTree engines have.'
      );
    }
    // Before staging exists: a user who cannot drop it could not clean it up either.
    const missing = await this.missingPrivileges(database, [target, ref.staging]);
    if (missing.length > 0) {
      throw new StagingNotPermittedError(
        `The ClickHouse user lacks privileges that staged publish needs: ${missing.join(', ')}.`
      );
    }
    try {
      await this.run(
        `CREATE TABLE IF NOT EXISTS ${staging} AS ${this.qualified(database, target)}`
      );
    } catch (error) {
      if (!isClickHousePermissionDenied(error)) throw error;
      throw new StagingNotPermittedError(
        `The ClickHouse user cannot create a table in database "${database}".`,
        { cause: error }
      );
    }
    const created = await this.tables(database, [target, ref.staging]);
    if (!sameKeys(created.get(target), created.get(ref.staging))) {
      await this.run(`DROP TABLE IF EXISTS ${staging}`);
      throw new StagingNotPermittedError(
        `ClickHouse did not give the staging table the keys of ${database}.${target}.`
      );
    }
  }

  /**
   * The first time a run prepares a staging name, it clears what an earlier try of the same
   * attempt left, since the attempt fixes the name. A drop that failed after a publish left the
   * table: with the rows that a replace by partitions copied, with the old rows of a swap, or with
   * the comment that says an append deleted its REPLACE slices. It goes, so the load starts from
   * nothing. A swap's marker on the target can outlive the table: the drop worked and giving the
   * comment back failed, or the process died between the two. So the target gets its own comment
   * back whenever the marker names this staging name, whether or not the table is still there, or
   * this run's publish would read the marker as a swap already done and drop the new rows.
   */
  private async dropLeftover(
    database: string,
    target: string,
    staging: string,
    targetComment: string,
    tableExists: boolean
  ): Promise<void> {
    try {
      const swapped = parseExchangeComment(targetComment);
      if (swapped?.staging === staging) {
        await this.comment(this.qualified(database, target), swapped.original);
      }
      if (tableExists) await this.run(`DROP TABLE IF EXISTS ${this.qualified(database, staging)}`);
    } catch (error) {
      if (!isClickHousePermissionDenied(error)) throw error;
      throw new StagingNotPermittedError(
        `The ClickHouse user cannot clear what an earlier try left: the staging table ${staging}, ` +
          `or the swap marker on ${database}.${target}.`,
        { cause: error }
      );
    }
  }

  async loadStagingFile(
    ref: StagingTableRef,
    filePath: string,
    columns: SchemaColumn[],
    _sourceEncoding?: BatchEncoding
  ): Promise<LoadResult> {
    const client = this.getClient();
    const staging = this.qualified(sanitizeSchemaName(ref.stagingSchema), ref.staging);
    const loadedAt = new Date().toISOString();
    // The staging table may not carry the target's index, so the target decides.
    const indexed = await this.indexedVectorColumns(
      sanitizeSchemaName(ref.schema),
      sanitizeTableName(ref.table),
      columns
    );
    let rowsAffected = 0;
    let batch: Array<Record<string, unknown>> = [];
    const send = async (): Promise<void> => {
      const sending = batch;
      batch = [];
      if (sending.length === 0) return;
      await withRetry(() => insertBatchNoRetry(client, staging, sending));
      rowsAffected += sending.length;
    };
    for await (const record of readJsonlRecords(filePath)) {
      batch.push(buildClickHouseRow(record, columns, loadedAt, indexed));
      if (batch.length >= STAGED_INSERT_ROWS) await send();
    }
    await send();
    return { rowsAffected };
  }

  /**
   * Move one staging table into its target. A missing staging table means an earlier publish
   * finished. Slice deletes run once: staging's comment records them before the first move.
   */
  async publishStagedTable(unit: StagedTablePublish): Promise<StagedPublishResult> {
    const database = sanitizeSchemaName(unit.schema);
    const target = sanitizeTableName(unit.table);
    const values = unit.replace?.values ?? [];
    if (!unit.created) {
      if (unit.replace && values.length > 0) {
        await this.deleteRows(database, target, unit.replace.key, values);
      }
      return { rowsAffected: 0 };
    }
    const tables = await this.tables(database, [target, unit.staging]);
    const targetInfo = tables.get(target);
    const stagingInfo = tables.get(unit.staging);
    const qualifiedTarget = this.qualified(database, target);
    const qualifiedStaging = this.qualified(database, unit.staging);
    const swapped = parseExchangeComment(targetInfo?.comment ?? '');
    if (!stagingInfo) {
      if (swapped?.staging === unit.staging) {
        await this.restoreComment(qualifiedTarget, swapped.original);
      }
      return { rowsAffected: 0, alreadyPublished: true };
    }
    // After a swap, the staging name holds the old rows, and the new ones are in the target.
    const counted = await this.rows(
      `SELECT count() AS staged FROM ${swapped?.staging === unit.staging ? qualifiedTarget : qualifiedStaging}`
    );
    const count = counted[0]?.['staged'];
    const staged =
      typeof count === 'number' || (typeof count === 'string' && /^\d+$/.test(count))
        ? Number(count)
        : NaN;
    if (!Number.isSafeInteger(staged) || staged < 0) {
      throw new Error('ClickHouse did not return a valid staging row count.');
    }
    if (
      unit.strategy === 'full_refresh' &&
      staged === 0 &&
      (unit.rows ?? 0) === 0 &&
      swapped?.staging !== unit.staging
    ) {
      await this.dropStagingAfterPublish(database, unit.staging);
      return { rowsAffected: 0 };
    }
    // A full refresh of a plain MergeTree leaves its rows where the count reads them, so the count
    // is the run's. Any other table can hold fewer: an append moves partitions out of staging, and
    // the other engines collapse rows as they arrive and as they merge. More than the run staged is
    // wrong for all of them.
    const targetEngine = (targetInfo ?? stagingInfo).engine;
    if (unit.strategy === 'full_refresh' && EXACT_COUNT_ENGINES.has(targetEngine)) {
      assertStagedRows(unit, staged);
    } else if (unit.rows !== undefined && staged > unit.rows) {
      assertStagedRows(unit, staged);
    }

    if (unit.strategy === 'full_refresh') {
      const [engine] = await this.rows(
        `SELECT engine FROM system.databases WHERE name = '${escapeStringLiteral(database)}'`
      );
      if (engine?.['engine'] === 'Atomic' || engine?.['engine'] === 'Shared') {
        const original = swapped ? swapped.original : (targetInfo?.comment ?? '');
        if (swapped?.staging !== unit.staging) {
          await this.comment(qualifiedStaging, exchangeComment(unit.staging, original));
          await this.exchange(database, target, unit.staging);
        }
        // The marker on the target is all that stops a rerun from swapping the tables back, so it
        // stays until the old table is gone.
        if (await this.dropStagingAfterPublish(database, unit.staging)) {
          await this.restoreComment(qualifiedTarget, original);
        }
        return { rowsAffected: staged };
      }
      const stagedPartitions = await this.partitions(database, unit.staging);
      if (staged > 0 && stagedPartitions.length === 0) {
        // Dropping the partitions staging lacks would then drop all of the target's.
        throw new Error(
          `ClickHouse lists no partitions for ${database}.${unit.staging}, which holds ${staged} ` +
            'rows, so the target was left as it is.'
        );
      }
      for (const partition of stagedPartitions) {
        await this.run(
          `ALTER TABLE ${qualifiedTarget} REPLACE PARTITION ID '${escapeStringLiteral(partition)}' FROM ${qualifiedStaging}`
        );
      }
      for (const partition of await this.partitions(database, target)) {
        if (stagedPartitions.includes(partition)) continue;
        await this.run(
          `ALTER TABLE ${qualifiedTarget} DROP PARTITION ID '${escapeStringLiteral(partition)}'`
        );
      }
      await this.dropStagingAfterPublish(database, unit.staging);
      return { rowsAffected: staged };
    }

    if (unit.replace && values.length > 0 && stagingInfo.comment !== SLICES_DELETED_COMMENT) {
      await this.deleteRows(database, target, unit.replace.key, values);
      await this.comment(qualifiedStaging, SLICES_DELETED_COMMENT);
    }
    try {
      for (const partition of await this.partitions(database, unit.staging)) {
        await this.run(
          `ALTER TABLE ${qualifiedStaging} MOVE PARTITION ID '${escapeStringLiteral(partition)}' TO TABLE ${qualifiedTarget}`
        );
      }
    } catch (error) {
      // A move takes its partition out of staging, so empty staging means every partition moved,
      // although the reply to the last one was lost.
      if ((await this.remainingRows(database, unit.staging)) !== 0) throw error;
    }
    await this.assertEmpty(database, unit.staging);
    await this.dropStagingAfterPublish(database, unit.staging);
    return { rowsAffected: staged };
  }

  async dropStagingTable(ref: Pick<StagingTableRef, 'stagingSchema' | 'staging'>): Promise<void> {
    await this.run(
      `DROP TABLE IF EXISTS ${this.qualified(sanitizeSchemaName(ref.stagingSchema), ref.staging)}`
    );
  }

  async listStagingTables(schema: string): Promise<string[]> {
    const rows = await this.rows(
      `SELECT name FROM system.tables WHERE database = '${escapeStringLiteral(sanitizeSchemaName(schema))}' ` +
        "AND startsWith(name, '_dogsled_stg_')"
    );
    return rows.map((row) => String(row['name']));
  }

  private qualified(database: string, table: string): string {
    return `${quoteIdentifier(database)}.${quoteIdentifier(table)}`;
  }

  private run(query: string): Promise<void> {
    const client = this.getClient();
    return withRetry(() => client.exec({ query }));
  }

  private async rows(query: string): Promise<Array<Record<string, unknown>>> {
    const result = await withRetry(() => this.getClient().query({ query }));
    return (await result.json()) as Array<Record<string, unknown>>;
  }

  private comment(qualifiedTable: string, comment: string): Promise<void> {
    return this.run(
      `ALTER TABLE ${qualifiedTable} MODIFY COMMENT '${escapeStringLiteral(comment)}'`
    );
  }

  /**
   * Swap the two tables, sending the statement once. A statement the client sends again after a
   * lost reply would swap them back and leave the old rows in the target, so EXCHANGE gets no
   * retry. After an error, the target's comment says whether the swap happened: publish put the
   * marker on staging first, and a swap carries it to the target.
   */
  private async exchange(database: string, target: string, staging: string): Promise<void> {
    const query = `EXCHANGE TABLES ${this.qualified(database, target)} AND ${this.qualified(database, staging)}`;
    try {
      await this.getClient().exec({ query });
    } catch (error) {
      let comment = '';
      try {
        comment = (await this.tables(database, [target])).get(target)?.comment ?? '';
      } catch {
        throw error;
      }
      if (parseExchangeComment(comment)?.staging !== staging) throw error;
    }
  }

  /** Staging goes only when it is empty: rows that a move left behind would go with it. */
  private async assertEmpty(database: string, staging: string): Promise<void> {
    const [row] = await this.rows(
      `SELECT count() AS remaining FROM ${this.qualified(database, staging)}`
    );
    const remaining = Number(row?.['remaining'] ?? 0);
    if (remaining > 0) {
      throw new Error(
        `ClickHouse staging table ${database}.${staging} still holds ${remaining} rows after ` +
          'its partitions moved, so it was kept.'
      );
    }
  }

  /**
   * The rows left in staging, or undefined when they cannot be read. After a failed move, zero
   * means every partition moved; anything else leaves the publish to fail with its own error.
   */
  private async remainingRows(database: string, staging: string): Promise<number | undefined> {
    try {
      const [row] = await this.rows(
        `SELECT count() AS remaining FROM ${this.qualified(database, staging)}`
      );
      return Number(row?.['remaining'] ?? 0);
    } catch (error) {
      this.logger?.warn('publish_recheck_failed', {
        table: staging,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  /**
   * Drop a staging table once the publish has committed. A failure only logs, and says so with
   * `false`: a unit that reports failure makes the host discard the run and keep its cursor, and
   * the next run would load the same rows again. A table that a failed drop leaves is dropped and
   * made again by the next run of the attempt, or by the sweep of a later staged load after three
   * days, and a publish run again finds its work done.
   */
  private async dropStagingAfterPublish(database: string, staging: string): Promise<boolean> {
    try {
      await this.run(`DROP TABLE IF EXISTS ${this.qualified(database, staging)}`);
      return true;
    } catch (error) {
      this.logger?.warn('staging_table_drop_failed', {
        table: staging,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  /** Give a swapped target its own comment back. A failure only logs: the marker stays for a rerun. */
  private async restoreComment(qualifiedTarget: string, original: string): Promise<void> {
    try {
      await this.comment(qualifiedTarget, original);
    } catch (error) {
      this.logger?.warn('publish_comment_restore_failed', {
        table: qualifiedTarget,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * The privileges from PUBLISH_PRIVILEGES that the user lacks, as `<privilege> on <table>`. One
   * CHECK GRANT per table asks for all of them and answers 1 only if every one is granted; the
   * privileges are asked one at a time only to name the ones that are missing. A client that
   * cannot run the statement, as a custom `connectionFactory`'s may not, skips the check.
   */
  private async missingPrivileges(database: string, names: string[]): Promise<string[]> {
    const client = this.getClient();
    const execText = client.execText?.bind(client);
    if (!execText) return [];
    const granted = async (privileges: readonly string[], name: string): Promise<boolean> => {
      const query = `CHECK GRANT ${privileges.join(', ')} ON ${this.qualified(database, name)}`;
      try {
        return (await withRetry(() => execText({ query }))).trim() === '1';
      } catch (error) {
        if (!isClickHouseSyntaxError(error)) throw error;
        // An unknown privilege name is a syntax error too, so the server's words go in.
        const reason = error instanceof Error ? error.message : String(error);
        throw new StagingNotPermittedError(
          `This ClickHouse server did not accept CHECK GRANT (${reason}), so staged publish ` +
            'cannot tell whether the user may publish.',
          { cause: error }
        );
      }
    };
    const missing: string[] = [];
    for (const name of names) {
      if (await granted(PUBLISH_PRIVILEGES, name)) continue;
      for (const privilege of PUBLISH_PRIVILEGES) {
        if (!(await granted([privilege], name))) {
          missing.push(`${privilege} on ${database}.${name}`);
        }
      }
    }
    return missing;
  }

  private async tables(
    database: string,
    names: string[]
  ): Promise<Map<string, ClickHouseTableInfo>> {
    const rows = await this.rows(
      'SELECT name, engine, comment, partition_key, sorting_key, primary_key, storage_policy, ' +
        `dependencies_table FROM system.tables WHERE database = '${escapeStringLiteral(database)}' ` +
        `AND name IN (${names.map((name) => `'${escapeStringLiteral(name)}'`).join(', ')})`
    );
    return new Map(
      rows.map((row) => [
        String(row['name']),
        {
          name: String(row['name']),
          engine: String(row['engine'] ?? ''),
          comment: String(row['comment'] ?? ''),
          partition_key: String(row['partition_key'] ?? ''),
          sorting_key: String(row['sorting_key'] ?? ''),
          primary_key: String(row['primary_key'] ?? ''),
          storage_policy: String(row['storage_policy'] ?? ''),
          dependencies_table: Array.isArray(row['dependencies_table'])
            ? row['dependencies_table'].map(String)
            : [],
        },
      ])
    );
  }

  /** Partitions with live parts, by id; an unpartitioned table has the one id `all`. */
  private async partitions(database: string, table: string): Promise<string[]> {
    const rows = await this.rows(
      'SELECT DISTINCT partition_id FROM system.parts ' +
        `WHERE database = '${escapeStringLiteral(database)}' AND table = '${escapeStringLiteral(table)}' ` +
        'AND active ORDER BY partition_id'
    );
    return rows.map((row) => String(row['partition_id']));
  }

  /** Give staging the target's new or changed columns, so partitions can still move. */
  private async matchColumns(database: string, target: string, staging: string): Promise<void> {
    const columns = async (table: string) =>
      new Map(
        (
          await this.rows(
            `SELECT name, type FROM system.columns WHERE database = '${escapeStringLiteral(database)}' ` +
              `AND table = '${escapeStringLiteral(table)}' ORDER BY position`
          )
        ).map((row) => [String(row['name']), String(row['type'])])
      );
    const wanted = await columns(target);
    const current = await columns(staging);
    const changes: string[] = [];
    for (const [name, type] of wanted) {
      const existing = current.get(name);
      if (existing === undefined) changes.push(`ADD COLUMN ${quoteIdentifier(name)} ${type}`);
      else if (existing !== type) changes.push(`MODIFY COLUMN ${quoteIdentifier(name)} ${type}`);
    }
    if (changes.length > 0) {
      await this.run(`ALTER TABLE ${this.qualified(database, staging)} ${changes.join(', ')}`);
    }
  }
}
