import {
  bigQueryCheckpointCursors,
  bigQueryCheckpointIdentifier,
  bigQueryCheckpointInteger,
  bigQueryLegacyCursors,
  isBigQueryCheckpointContention,
  retryBigQueryCheckpoint,
  type BigQueryCheckpointBackend,
} from './bigquery-checkpoint-backend.js';
import {
  AgenticCursorKeySchema,
  updateCursorRecord,
  type AgenticCursorKey,
  type AgenticCursorStore,
  type AgenticCursorValues,
  type CursorRecord,
} from './cursor.js';
import { parseAgenticCursorRecord } from './row-cursors.js';
import { sqlPublicationDb, type PublicationDb } from './sql-publication-storage.js';
import { AgenticStateError, digestAgenticState } from './state.js';

const recordLimit = 256 * 1024;
const checkedRecord = `IF(BYTE_LENGTH(record) <= ${recordLimit}, record, NULL) AS record`;

async function legacyCursor(
  db: PublicationDb,
  backend: BigQueryCheckpointBackend,
  hash: string
): Promise<CursorRecord | null> {
  const found = await db.query(
    `SELECT table_type FROM ${backend.namespace}.INFORMATION_SCHEMA.TABLES WHERE table_name = ? LIMIT 2`,
    [bigQueryLegacyCursors]
  );
  if (!found.length) return null;
  if (found.length !== 1 || found[0]?.table_type !== 'BASE TABLE') {
    throw new AgenticStateError('corrupt');
  }
  const rows = await db.query(
    `SELECT ${checkedRecord} FROM ${backend.table(bigQueryLegacyCursors)} WHERE ${bigQueryCheckpointIdentifier('key')} = ? LIMIT 2`,
    [hash]
  );
  if (rows.length > 1) throw new AgenticStateError('corrupt');
  return rows.length ? parseAgenticCursorRecord(rows[0]!.record) : null;
}

function changed(rows: Record<string, unknown>[]): boolean {
  if (rows.length !== 1) throw new AgenticStateError('corrupt');
  const count = bigQueryCheckpointInteger(rows[0]!.changed);
  if (count > 1) throw new AgenticStateError('corrupt');
  return count === 1;
}

export function bigQueryCheckpointCursorStore(
  backend: BigQueryCheckpointBackend,
  signal?: AbortSignal
): AgenticCursorStore {
  const table = backend.table(bigQueryCheckpointCursors);
  const mutate = async (
    rawKey: AgenticCursorKey,
    signature: string,
    runId: string,
    values?: AgenticCursorValues,
    previousRunId?: string
  ): Promise<AgenticCursorValues> => {
    const hash = digestAgenticState(AgenticCursorKeySchema.parse(rawKey));
    const runner = await backend.connect();
    const stale = new Error('BigQuery cursor changed during update');
    try {
      const db = sqlPublicationDb(runner, 'bigquery', signal);
      await backend.prepareCursors(db);
      return await retryBigQueryCheckpoint(
        async () => {
          const rows = await db.query(
            `SELECT version, ${checkedRecord} FROM ${table} WHERE key_hash = ? LIMIT 2`,
            [hash]
          );
          if (rows.length > 1) throw new AgenticStateError('corrupt');
          const row = rows[0];
          const previous = row
            ? parseAgenticCursorRecord(row.record)
            : await legacyCursor(db, backend, hash);
          if (!row && previous?.activeRun && previous.activeRun !== runId) {
            throw new AgenticStateError('conflict', {
              reason: 'cursor_held_elsewhere',
              message: 'An unfinished run holds this incremental cursor in the previous store.',
              hint: 'Finish that run from the previous store before moving to this one.',
            });
          }
          const next = updateCursorRecord(previous, signature, runId, values, previousRunId);
          const json = JSON.stringify(next);
          if (row?.record === json) return next.values;
          if (Buffer.byteLength(json) > recordLimit) throw new AgenticStateError('limit');

          const result = row
            ? await db.query(
                `UPDATE ${table} SET record = ?, version = version + 1 WHERE key_hash = ? AND version = ?;
               SELECT @@row_count AS changed;`,
                [json, hash, bigQueryCheckpointInteger(row.version)]
              )
            : await db.query(
                `DECLARE inserted INT64;
               BEGIN TRANSACTION;
               UPDATE ${table} SET version = version + 1 WHERE key_hash = '';
               ASSERT @@row_count = 1 AS 'Invalid checkpoint cursor guard';
               INSERT INTO ${table} (key_hash, version, record)
               SELECT ?, 0, ? FROM UNNEST([1])
               WHERE NOT EXISTS (SELECT 1 FROM ${table} WHERE key_hash = ?);
               SET inserted = @@row_count;
               COMMIT TRANSACTION;
               SELECT inserted AS changed;`,
                [hash, json, hash]
              );
          if (!changed(result)) throw stale;
          return next.values;
        },
        signal,
        (error) => error === stale
      );
    } catch (error) {
      if (error === stale || isBigQueryCheckpointContention(error)) {
        throw new AgenticStateError(
          'unavailable',
          {
            reason: 'cursor_contention',
            message: 'Too many writers are updating this incremental cursor at once.',
            hint: 'Retry the run.',
          },
          { cause: error }
        );
      }
      throw error;
    } finally {
      await runner.close?.();
    }
  };
  return {
    begin: (key, signature, runId) => mutate(key, signature, runId),
    supersede: (key, signature, previousRunId, runId) =>
      mutate(key, signature, runId, undefined, previousRunId),
    async commit(key, signature, runId, values) {
      await mutate(key, signature, runId, values);
    },
  };
}
