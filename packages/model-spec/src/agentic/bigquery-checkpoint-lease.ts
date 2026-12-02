import {
  bigQueryCheckpointClock as clock,
  bigQueryCheckpointInteger,
  retryBigQueryCheckpoint,
} from './bigquery-checkpoint-backend.js';
import type { PublicationDb } from './sql-publication-storage.js';

type LeaseIdentity = readonly [hash: string, logHash: string, owner: string, epoch: number];
const fence = 'run_hash = ? AND log_hash = ? AND lease_owner = ? AND epoch = ?';
const active = `${fence} AND lease_expires > ${clock}`;

export function bigQueryCheckpointLease(
  db: PublicationDb,
  header: string,
  log: string,
  signal?: AbortSignal
) {
  const query: PublicationDb['query'] = (...args) =>
    retryBigQueryCheckpoint(() => db.query(...args), signal);

  async function update(set: string, params: readonly (string | number)[]) {
    const rows = await query(
      `UPDATE ${header} SET ${set} WHERE ${active}; SELECT @@row_count AS changed;`,
      params
    );
    return rows.length === 1 && bigQueryCheckpointInteger(rows[0]?.changed) === 1;
  }

  return {
    async confirm(identity: LeaseIdentity, margin: number, commitId?: string) {
      const visibility = commitId
        ? `, EXISTS (SELECT 1 FROM ${log} WHERE run_hash = ? AND kind = 'commit' AND write_id = ?) AS visible`
        : '';
      return query(
        `SELECT 1 AS held, lease_expires > ${clock} + ? AS has_margin${visibility}
         FROM ${header} WHERE ${active} LIMIT 2`,
        [margin, ...(commitId ? [identity[1], commitId] : []), ...identity]
      );
    },
    renew: (identity: LeaseIdentity, leaseMs: number, raise: boolean) =>
      update(
        `lease_expires = ${clock} + ?, touched = ${clock}${raise ? ', epoch = epoch + 1' : ''}`,
        [leaseMs, ...identity]
      ),
    markCommitted: (identity: LeaseIdentity) => update('has_commits = TRUE', identity),
    release: (uncancelled: PublicationDb, identity: LeaseIdentity) =>
      retryBigQueryCheckpoint(() =>
        uncancelled.query(
          `UPDATE ${header} SET lease_owner = '', lease_expires = 0, touched = ${clock} WHERE ${fence}`,
          identity
        )
      ),
  };
}
