import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  throwIfCancelled,
  type BigQueryIntegration,
  type SqlAppendTarget,
} from '@bobsled-inc/connections';
import { quoteIdentifier } from '../compiler/dialect.js';
import { agenticRowColumns, agenticTableReplaced } from './row-state-tables.js';
import { ensureWarehouseSchema, type PublicationDb } from './sql-publication-storage.js';
import { AgenticStateError } from './state-errors.js';
import { resolveWarehouseCheckpointTarget } from './warehouse-checkpoint-target.js';
import { openLimitedRunner, type StatementTimeoutHandling } from './warehouse-statement-limit.js';
import type { WarehouseCheckpointOptions } from './warehouse-state.js';
import type { BigQueryLogCommit } from './bigquery-checkpoint-log.js';

export const bigQueryCheckpointLog = '__dogsled_bq_checkpoint_log';
export const bigQueryCheckpointCursors = '__dogsled_bq_checkpoint_cursors';
export const bigQueryLegacyCursors = '__dogsled_cursors';
const tablePrefix = '__dogsled_bq_checkpoint_';
const shards = 32;
export const bigQueryCheckpointClock = 'UNIX_MILLIS(CURRENT_TIMESTAMP())';
export const bigQueryCheckpointIdentifier = (name: string) => quoteIdentifier(name, 'bigquery');

type ColumnType = 'STRING' | 'INT64' | 'BOOL';
type TableShape = { name: string; columns: Record<string, ColumnType>; create: string };

export function bigQueryCheckpointShard(hash: string) {
  const index = Number.parseInt(hash.slice(0, 8), 16) % shards;
  return { header: `${tablePrefix}header_${index}`, guard: `${tablePrefix}guard_${index}` };
}

export function bigQueryCheckpointInteger(value: unknown): number {
  const n =
    typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value))
      ? Number(value)
      : NaN;
  if (!Number.isSafeInteger(n) || n < 0) throw new AgenticStateError('corrupt');
  return n;
}

export function isBigQueryCheckpointContention(error: unknown): boolean {
  for (let depth = 0; depth < 8 && error instanceof Error; depth++, error = error.cause) {
    if (
      /too many (?:concurrent (?:queries|query jobs)|table (?:update|dml) operations|dml statements outstanding)|could not serialize access|transaction is aborted due to concurrent update|rate limit exceeded/i.test(
        error.message
      )
    ) {
      return true;
    }
    const { reason, errors } = error as {
      reason?: unknown;
      errors?: ({ reason?: unknown } | null)[];
    };
    if (
      reason === 'rateLimitExceeded' ||
      (Array.isArray(errors) && errors.some((item) => item?.reason === 'rateLimitExceeded'))
    ) {
      return true;
    }
  }
  return false;
}

function isBigQueryTableAlreadyCreated(error: unknown): boolean {
  for (let depth = 0; depth < 8 && error instanceof Error; depth++, error = error.cause) {
    if (/\balready exists:\s*table\b|\btable\b[^\r\n]*\balready exists\b/i.test(error.message)) {
      return true;
    }
  }
  return false;
}

export async function retryBigQueryCheckpoint<T>(
  operation: () => Promise<T>,
  signal?: AbortSignal,
  retryConflict?: (error: unknown) => boolean
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    throwIfCancelled(signal);
    try {
      return await operation();
    } catch (error) {
      if (attempt >= 19 || (!isBigQueryCheckpointContention(error) && !retryConflict?.(error))) {
        throw error;
      }
      const cap = Math.min(5_000, 500 * 2 ** attempt);
      await delay(
        Math.floor(cap * (0.5 + Math.random() / 2)),
        undefined,
        signal ? { signal } : undefined
      );
    }
  }
}

export function bigQueryCheckpointBackend(
  integration: BigQueryIntegration,
  options: WarehouseCheckpointOptions
) {
  const { catalog, schema } = resolveWarehouseCheckpointTarget(integration, options);
  const namespace = [catalog!, schema].map(bigQueryCheckpointIdentifier).join('.');
  const target: SqlAppendTarget = {
    project: catalog!,
    dataset: schema,
    table: bigQueryCheckpointLog,
  };
  const table = (name: string) => `${namespace}.${bigQueryCheckpointIdentifier(name)}`;
  const prepared = new Map<string, Promise<void>>();
  const once = (name: string, operation: () => Promise<void>) => {
    let promise = prepared.get(name);
    if (!promise) {
      promise = operation().catch((error: unknown) => {
        prepared.delete(name);
        throw error;
      });
      prepared.set(name, promise);
    }
    return promise;
  };

  function shape(name: string, columns: TableShape['columns'], suffix = ''): TableShape {
    const ddl = Object.entries(columns)
      .map(([column, type]) => `${bigQueryCheckpointIdentifier(column)} ${type} NOT NULL`)
      .join(', ');
    return {
      name,
      columns,
      create: `CREATE TABLE IF NOT EXISTS ${table(name)} (${ddl})${suffix}`,
    };
  }
  function seed(name: string, columns: TableShape['columns']): TableShape {
    const select = Object.entries(columns)
      .map(
        ([column, type]) =>
          `CAST(${type === 'STRING' ? "''" : '0'} AS ${type}) AS ${bigQueryCheckpointIdentifier(column)}`
      )
      .join(', ');
    return {
      name,
      columns,
      create: `CREATE TABLE IF NOT EXISTS ${table(name)} AS SELECT ${select}`,
    };
  }

  async function prepare(db: PublicationDb, shapes: readonly TableShape[]) {
    await once('schema', () => ensureWarehouseSchema(db, namespace, 'bigquery'));
    await once(shapes[0]!.name, () =>
      retryBigQueryCheckpoint(
        async () => {
          const metadata = () =>
            db.query(
              `SELECT t.table_name, t.table_type, c.column_name, c.data_type, c.column_default
         FROM ${namespace}.INFORMATION_SCHEMA.TABLES AS t
         LEFT JOIN ${namespace}.INFORMATION_SCHEMA.COLUMNS AS c
         USING (table_catalog, table_schema, table_name)
         WHERE t.table_name IN (${shapes.map(() => '?').join(', ')})`,
              shapes.map(({ name }) => name)
            );
          const rows = await metadata();
          const missing = shapes.filter(({ name }) => !rows.some((row) => row.table_name === name));
          for (const { create } of missing) await db.run(create);
          const verified = missing.length ? await metadata() : rows;
          for (const { name, columns } of shapes) {
            const actual = verified.filter((row) => row.table_name === name);
            if (
              actual.length !== Object.keys(columns).length ||
              actual.some(
                (row) =>
                  row.table_type !== 'BASE TABLE' ||
                  typeof row.column_name !== 'string' ||
                  columns[row.column_name] !== row.data_type ||
                  (row.column_default != null && row.column_default !== 'NULL')
              )
            ) {
              throw agenticTableReplaced();
            }
          }
        },
        options.signal,
        isBigQueryTableAlreadyCreated
      )
    );
  }

  const logColumns: TableShape['columns'] = Object.fromEntries(
    agenticRowColumns.map(({ name, type }) => [name, type === 'integer' ? 'INT64' : 'STRING'])
  );
  return {
    namespace,
    table,
    target,
    connect: (handling?: StatementTimeoutHandling) =>
      openLimitedRunner(integration, options, handling),
    prepareLog: (db: PublicationDb) =>
      prepare(db, [
        shape(
          bigQueryCheckpointLog,
          {
            ...logColumns,
            epoch: 'INT64',
            head: 'STRING',
            reclaimable: 'BOOL',
            summary_hash: 'STRING',
            fence: 'BOOL',
          },
          ' CLUSTER BY run_hash'
        ),
      ]),
    prepareCursors: (db: PublicationDb) =>
      prepare(db, [
        seed(bigQueryCheckpointCursors, { key_hash: 'STRING', version: 'INT64', record: 'STRING' }),
      ]),
    prepareHeader: (db: PublicationDb, hash: string) => {
      const { header, guard } = bigQueryCheckpointShard(hash);
      return prepare(db, [
        shape(
          header,
          {
            run_hash: 'STRING',
            log_hash: 'STRING',
            lease_owner: 'STRING',
            epoch: 'INT64',
            lease_expires: 'INT64',
            touched: 'INT64',
            last_sweep: 'INT64',
            has_commits: 'BOOL',
          },
          ' CLUSTER BY run_hash'
        ),
        seed(guard, { token: 'STRING' }),
      ]);
    },
  };
}

export type BigQueryCheckpointBackend = ReturnType<typeof bigQueryCheckpointBackend>;
export type BigQueryCheckpointAnchor = { commit: BigQueryLogCommit | null; summary: string };

export async function claimBigQueryCheckpoint(
  db: PublicationDb,
  backend: BigQueryCheckpointBackend,
  hash: string,
  owner: string,
  leaseMs: number,
  readAnchor: (logHash: string, hasCommits: boolean) => Promise<BigQueryCheckpointAnchor>,
  signal?: AbortSignal
): Promise<{
  logHash: string;
  epoch: number;
  hasCommits: boolean;
  anchor: BigQueryCheckpointAnchor | undefined;
}> {
  const names = bigQueryCheckpointShard(hash);
  const header = backend.table(names.header);
  const guard = backend.table(names.guard);
  const clock = bigQueryCheckpointClock;
  const read = () =>
    db.query(
      `SELECT SUBSTR(log_hash, 1, 37) AS log_hash, epoch, SUBSTR(lease_owner, 1, 37) AS lease_owner,
              has_commits, lease_expires > ${clock} AS held FROM ${header} WHERE run_hash = ? LIMIT 2`,
      [hash]
    );
  const busy = () =>
    new AgenticStateError('conflict', {
      reason: 'run_in_progress',
      message: 'Another process owns this agentic run.',
      hint: 'Wait for it to finish or for its lease to expire, then resume.',
    });
  const changed = new AgenticStateError('conflict', {
    reason: 'checkpoint_placement_changed',
    message: 'The BigQuery checkpoint header changed during lease acquisition.',
    hint: 'Retry the run.',
  });
  let anchor: BigQueryCheckpointAnchor | undefined;
  const result = (row: Record<string, unknown>) => {
    if (
      typeof row.log_hash !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(row.log_hash) ||
      typeof row.has_commits !== 'boolean'
    ) {
      throw new AgenticStateError('corrupt');
    }
    return {
      logHash: row.log_hash,
      epoch: bigQueryCheckpointInteger(row.epoch),
      hasCommits: row.has_commits,
      anchor,
    };
  };
  return retryBigQueryCheckpoint(
    async () => {
      const existing = await read();
      if (existing.length > 1) throw new AgenticStateError('corrupt');
      if (existing[0]?.held === true) {
        if (existing[0].lease_owner === owner) return result(existing[0]);
        throw busy();
      }
      if (!existing.length) {
        anchor = undefined;
        const logHash = randomUUID();
        await db.query(
          `BEGIN TRANSACTION;
         UPDATE ${guard} SET token = ? WHERE TRUE;
         ASSERT @@row_count = 1 AS 'Invalid checkpoint placement guard';
         INSERT INTO ${header} (run_hash, log_hash, lease_owner, epoch, lease_expires, touched, last_sweep, has_commits)
         SELECT ?, ?, ?, 1, ${clock} + ?, ${clock}, 0, FALSE FROM UNNEST([1])
         WHERE NOT EXISTS (SELECT 1 FROM ${header} WHERE run_hash = ?);
         COMMIT TRANSACTION;`,
          [owner, hash, logHash, owner, leaseMs, hash]
        );
      } else {
        const previous = result(existing[0]!);
        anchor = existing[0]!.lease_owner
          ? await readAnchor(previous.logHash, previous.hasCommits)
          : undefined;
        await db.query(
          `UPDATE ${header}
         SET lease_owner = ?, epoch = epoch + 1, lease_expires = ${clock} + ?, touched = ${clock}
         WHERE run_hash = ? AND log_hash = ? AND epoch = ? AND lease_expires <= ${clock}`,
          [owner, leaseMs, hash, previous.logHash, previous.epoch]
        );
      }
      const rows = await read();
      if (rows.length > 1) throw new AgenticStateError('corrupt');
      if (rows[0]?.held !== true) throw changed;
      if (rows[0].lease_owner !== owner) throw busy();
      return result(rows[0]);
    },
    signal,
    (error) => error === changed
  );
}
