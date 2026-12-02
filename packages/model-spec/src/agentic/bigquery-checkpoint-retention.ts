import { isCancellationError, throwIfCancelled } from '@bobsled-inc/connections';
import { warn } from '../output.js';
import {
  bigQueryCheckpointClock,
  bigQueryCheckpointInteger,
  isBigQueryCheckpointContention,
  retryBigQueryCheckpoint,
  type BigQueryCheckpointBackend,
} from './bigquery-checkpoint-backend.js';
import { readBigQueryCommit } from './bigquery-checkpoint-log.js';
import { sqlPublicationDb, type PublicationDb } from './sql-publication-storage.js';

// Leave time for the legacy streaming buffer to clear after the last lease activity.
const streamingWindowMs = 2 * 60 * 60 * 1000;
const sweepIntervalMs = 24 * 60 * 60 * 1000;
const maxRunsPerSweep = 32;

function streamingBufferError(error: unknown): boolean {
  for (let depth = 0; depth < 8 && error instanceof Error; depth++, error = error.cause) {
    if (/streaming buffer/i.test(error.message)) return true;
  }
  return false;
}

export function bigQueryCheckpointRetention(
  backend: BigQueryCheckpointBackend,
  retentionMs: number,
  signal?: AbortSignal
) {
  const cutoff = `${bigQueryCheckpointClock} - ${Math.max(streamingWindowMs, retentionMs)}`;
  const log = backend.table(backend.target.table);
  const nextSweep = new Map<string, number>();
  let running = false;
  const sweep = async (db: PublicationDb, header: string, openingHash: string) => {
    let failed = false;
    const candidates = await db.query(
      `SELECT SUBSTR(run_hash, 1, 65) AS run_hash, SUBSTR(log_hash, 1, 37) AS log_hash, epoch, has_commits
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
        !/^[a-f0-9-]{36}$/.test(logHash) ||
        typeof candidate.has_commits !== 'boolean'
      ) {
        continue;
      }

      let epoch: number | undefined;
      try {
        epoch = bigQueryCheckpointInteger(candidate.epoch);
        const commit = await retryBigQueryCheckpoint(
          () => readBigQueryCommit(db, log, logHash, candidate.has_commits === true),
          signal
        );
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
        if (isCancellationError(error, signal)) throw error;
        if (epoch !== undefined) deferred.push([hash, logHash, epoch]);
        failed ||= !isBigQueryCheckpointContention(error) && !streamingBufferError(error);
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
    return failed;
  };
  return async (header: string, openingHash: string) => {
    const now = Date.now();
    if (running || signal?.aborted || now < (nextSweep.get(header) ?? 0)) return;
    running = true;
    nextSweep.set(header, now + sweepIntervalMs);
    try {
      const runner = await backend.connect();
      try {
        if (await sweep(sqlPublicationDb(runner, 'bigquery', signal), header, openingHash)) {
          warn('BigQuery checkpoint cleanup deferred one or more runs.');
        }
      } finally {
        await runner.close?.();
      }
    } catch (error) {
      if (!isCancellationError(error, signal)) {
        warn('BigQuery checkpoint cleanup could not finish.');
      }
    } finally {
      running = false;
    }
  };
}
