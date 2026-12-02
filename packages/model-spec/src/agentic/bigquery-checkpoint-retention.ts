import { throwIfCancelled } from '@bobsled-inc/connections';
import {
  bigQueryCheckpointClock,
  bigQueryCheckpointInteger,
  isBigQueryCheckpointContention,
  type BigQueryCheckpointBackend,
} from './bigquery-checkpoint-backend.js';
import { readBigQueryCommit } from './bigquery-checkpoint-log.js';
import type { PublicationDb } from './sql-publication-storage.js';
import { AgenticStateError } from './state-errors.js';

// Leave time for the legacy streaming buffer to clear after the last lease activity.
const streamingWindowMs = 2 * 60 * 60 * 1000;
const sweepIntervalMs = 24 * 60 * 60 * 1000;
const maxRunsPerSweep = 32;

export function bigQueryCheckpointRetention(
  backend: BigQueryCheckpointBackend,
  retentionMs: number,
  signal?: AbortSignal
) {
  const cutoff = `${bigQueryCheckpointClock} - ${Math.max(streamingWindowMs, retentionMs)}`;
  const log = backend.table(backend.target.table);
  const nextSweep = new Map<string, number>();
  return async (db: PublicationDb, header: string, openingHash: string) => {
    const now = Date.now();
    if (now < (nextSweep.get(header) ?? 0)) return;
    nextSweep.set(header, now + sweepIntervalMs);
    const candidates = await db.query(
      `SELECT SUBSTR(run_hash, 1, 65) AS run_hash, SUBSTR(log_hash, 1, 37) AS log_hash, epoch
       FROM ${header} WHERE touched <= ${cutoff} AND lease_expires <= ${bigQueryCheckpointClock}
         AND run_hash <> ?
       ORDER BY last_sweep, touched LIMIT ${maxRunsPerSweep}`,
      [openingHash]
    );
    const deferred: [string, string, number][] = [];
    for (const candidate of candidates) {
      throwIfCancelled(signal);
      const { run_hash: hash, log_hash: logHash } = candidate;
      if (
        typeof hash !== 'string' ||
        typeof logHash !== 'string' ||
        !/^[a-f0-9]{64}$/.test(hash) ||
        !/^[a-f0-9-]{36}$/.test(logHash)
      ) {
        continue;
      }

      let epoch: number | undefined;
      try {
        epoch = bigQueryCheckpointInteger(candidate.epoch);
        const commit = await readBigQueryCommit(db, log, logHash);
        if (commit && !commit.reclaimable) {
          deferred.push([hash, logHash, epoch]);
          continue;
        }
        // A claim advances the epoch, so it wins against cleanup unless cleanup committed first.
        await db.query(
          `BEGIN TRANSACTION;
           DELETE FROM ${header}
           WHERE run_hash = ? AND log_hash = ? AND epoch = ?
             AND touched <= ${cutoff} AND lease_expires <= ${bigQueryCheckpointClock};
           IF @@row_count = 1 THEN
             DELETE FROM ${log} WHERE run_hash = ?;
           END IF;
           COMMIT TRANSACTION;`,
          [hash, logHash, epoch, logHash]
        );
      } catch (error) {
        throwIfCancelled(signal);
        if (
          isBigQueryCheckpointContention(error) ||
          (error instanceof Error && /streaming buffer/i.test(error.message)) ||
          (error instanceof AgenticStateError && ['corrupt', 'limit'].includes(error.code))
        ) {
          if (epoch !== undefined) deferred.push([hash, logHash, epoch]);
          continue;
        }
        throw error;
      }
    }
    if (deferred.length) {
      // Start the next sweep with unchecked runs before revisiting recovery and buffer entries.
      const matches = deferred.map(() => '(run_hash = ? AND log_hash = ? AND epoch = ?)');
      try {
        await db.query(
          `UPDATE ${header} SET last_sweep = ${bigQueryCheckpointClock}
           WHERE lease_expires <= ${bigQueryCheckpointClock} AND (${matches.join(' OR ')})`,
          deferred.flat()
        );
      } catch (error) {
        if (!isBigQueryCheckpointContention(error)) throw error;
      }
    }
  };
}
