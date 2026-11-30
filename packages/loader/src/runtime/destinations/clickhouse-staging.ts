/**
 * Staged mode for ClickHouse. Rows wait in a staging table made AS the target, with its columns,
 * engine, partition and order keys, so whole partitions can move from it. An append moves each
 * staged partition into the target with MOVE PARTITION, which takes it out of staging, so a retry
 * moves only what is left. A full refresh swaps the tables with EXCHANGE TABLES on Atomic and
 * Shared databases, and elsewhere replaces each partition with REPLACE PARTITION and drops the
 * target partitions staging lacks. These operations move parts as they are, so
 * `_dogsled_loaded_at` keeps the staging load time, and they fire no materialized view: a target
 * that feeds one, or a replicated one, loads directly instead.
 */

import { sanitizeSchemaName, sanitizeTableName, StagingNotPermittedError } from './database.js';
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

  async prepareStagingTable(ref: StagingTableRef, _columns: SchemaColumn[]): Promise<void> {
    const database = sanitizeSchemaName(ref.schema);
    const target = sanitizeTableName(ref.table);
    const staging = this.qualified(database, ref.staging);
    const tables = await this.tables(database, [target, ref.staging]);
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

  async loadStagingFile(
    ref: StagingTableRef,
    filePath: string,
    columns: SchemaColumn[],
    _sourceEncoding?: BatchEncoding
  ): Promise<LoadResult> {
    const client = this.getClient();
    const staging = this.qualified(sanitizeSchemaName(ref.stagingSchema), ref.staging);
    const loadedAt = new Date().toISOString();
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
      batch.push(buildClickHouseRow(record, columns, loadedAt));
      if (batch.length >= STAGED_INSERT_ROWS) await send();
    }
    await send();
    return { rowsAffected };
  }

  /**
   * Move one staging table into its target. A missing staging table means an earlier publish
   * finished. Slice deletes run once: staging's comment records them before the first move.
   */
  async publishStagedTable(unit: StagedTablePublish): Promise<LoadResult> {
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
      if (swapped?.staging === unit.staging) await this.comment(qualifiedTarget, swapped.original);
      return { rowsAffected: 0 };
    }
    const counted = await this.rows(`SELECT count() AS staged FROM ${qualifiedStaging}`);
    const staged = Number(counted[0]?.['staged'] ?? 0);

    if (unit.strategy === 'full_refresh') {
      const [engine] = await this.rows(
        `SELECT engine FROM system.databases WHERE name = '${escapeStringLiteral(database)}'`
      );
      if (engine?.['engine'] === 'Atomic' || engine?.['engine'] === 'Shared') {
        const original = swapped ? swapped.original : (targetInfo?.comment ?? '');
        if (swapped?.staging !== unit.staging) {
          await this.comment(qualifiedStaging, exchangeComment(unit.staging, original));
          await this.run(`EXCHANGE TABLES ${qualifiedTarget} AND ${qualifiedStaging}`);
        }
        await this.run(`DROP TABLE IF EXISTS ${qualifiedStaging}`);
        await this.comment(qualifiedTarget, original);
        return { rowsAffected: staged };
      }
      const stagedPartitions = await this.partitions(database, unit.staging);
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
      await this.run(`DROP TABLE IF EXISTS ${qualifiedStaging}`);
      return { rowsAffected: staged };
    }

    if (unit.replace && values.length > 0 && stagingInfo.comment !== SLICES_DELETED_COMMENT) {
      await this.deleteRows(database, target, unit.replace.key, values);
      await this.comment(qualifiedStaging, SLICES_DELETED_COMMENT);
    }
    for (const partition of await this.partitions(database, unit.staging)) {
      await this.run(
        `ALTER TABLE ${qualifiedStaging} MOVE PARTITION ID '${escapeStringLiteral(partition)}' TO TABLE ${qualifiedTarget}`
      );
    }
    await this.run(`DROP TABLE IF EXISTS ${qualifiedStaging}`);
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
