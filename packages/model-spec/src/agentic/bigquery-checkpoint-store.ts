import { randomUUID } from 'node:crypto';
import {
  isCancellationError,
  throwIfCancelled,
  type BigQueryIntegration,
  type SqlAppendRow,
} from '@bobsled-inc/connections';
import {
  bigQueryCheckpointBackend,
  bigQueryCheckpointClock,
  bigQueryCheckpointInteger,
  bigQueryCheckpointShard,
  claimBigQueryCheckpoint,
  retryBigQueryCheckpoint,
  type BigQueryCheckpointAnchor,
} from './bigquery-checkpoint-backend.js';
import { bigQueryCheckpointCursorStore } from './bigquery-checkpoint-cursors.js';
import {
  bigQueryCheckpointData,
  bigQueryCommitRecord,
  readBigQueryCommit,
  readBigQuerySnapshot,
  readBigQuerySummary,
} from './bigquery-checkpoint-log.js';
import { bigQueryCheckpointRetention } from './bigquery-checkpoint-retention.js';
import {
  agenticCheckpointLimitError,
  applyAgenticCheckpointWithin,
  isProvableCommand,
  parseVerifiedCheckpoint,
} from './checkpoint-verified.js';
import {
  agenticCommandWrites,
  agenticCreateItems,
  agenticRunSummary,
  createAgenticRowWrite,
  isAgenticRunReclaimable,
  type AgenticRowWrite,
} from './row-state-layout.js';
import { AGENTIC_ROW_RETENTION_MS } from './row-state-tables.js';
import { sqlPublicationDb } from './sql-publication-storage.js';
import {
  AgenticRunKeySchema,
  AgenticStateError,
  digestAgenticState,
  type AgenticCheckpointCommand,
  type AgenticRunSnapshot,
  type AgenticStateStore,
} from './state.js';
import { AGENTIC_ROW_STORE_LIMITS } from './store-limits.js';
import type { WarehouseCheckpointOptions } from './warehouse-state.js';

export type BigQueryCheckpointStoreOptions = WarehouseCheckpointOptions & {
  retentionMs?: number;
  /** Saves waiting starts and finishes in one commit. Enabled by default. */
  groupCommit?: boolean;
};

interface Durable {
  snapshot: AgenticRunSnapshot | null;
  head: string;
  commit: string;
}

const limits = AGENTIC_ROW_STORE_LIMITS;

/** Keeps immutable run rows and their commit chain in the BigQuery checkpoint dataset. */
export function createBigQueryCheckpointStore(
  integration: BigQueryIntegration,
  options: BigQueryCheckpointStoreOptions
): AgenticStateStore {
  const { signal } = options;
  const leaseMs = options.leaseMs ?? 120_000;
  const retentionMs = options.retentionMs ?? AGENTIC_ROW_RETENTION_MS;
  if (
    !Number.isSafeInteger(leaseMs) ||
    leaseMs < 10_000 ||
    leaseMs > 600_000 ||
    !Number.isSafeInteger(retentionMs) ||
    retentionMs < 1
  ) {
    throw new AgenticStateError('limit', {
      reason: 'invalid_store_config',
      message:
        'A BigQuery checkpoint lease must be 10 to 600 seconds and retention must be positive.',
    });
  }
  const backend = bigQueryCheckpointBackend(integration, options);
  const log = backend.table(backend.target.table);
  const sweep = bigQueryCheckpointRetention(backend, retentionMs, signal);
  const clock = bigQueryCheckpointClock;
  const storageError = (error: unknown) =>
    error instanceof AgenticStateError || isCancellationError(error, signal)
      ? error
      : new AgenticStateError('unavailable', {}, { cause: error });

  return {
    limits,
    expiresRuns: true,
    cursors: bigQueryCheckpointCursorStore(backend, signal),
    async acquire(rawKey) {
      throwIfCancelled(signal);
      const key = AgenticRunKeySchema.parse(rawKey);
      const hash = digestAgenticState(key);
      const header = backend.table(bigQueryCheckpointShard(hash).header);
      const owner = randomUUID();
      const controller = new AbortController();
      let lost: AgenticStateError | undefined;
      let durable: Durable | undefined;
      let uncertain = false;
      let closed = false;
      const loseOwnership = (error = new AgenticStateError('lease_lost')) => {
        if (!lost) {
          lost = error;
          durable = undefined;
          controller.abort(new DOMException(lost.message, { name: 'AbortError', cause: lost }));
        }
        return lost;
      };
      const guard = () => {
        throwIfCancelled(signal);
        if (lost) throw lost;
        if (closed) throw new AgenticStateError('conflict');
      };
      const runner = await backend.connect({ retryAfterMs: leaseMs, onTimeout: loseOwnership });
      let db: ReturnType<typeof sqlPublicationDb>;
      let logHash: string;
      let epoch: number;
      let anchor: BigQueryCheckpointAnchor | undefined;
      let extendedAt: number;
      try {
        if (!runner.appendRows) {
          throw new AgenticStateError('unavailable', {
            reason: 'streaming_append_required',
            message: 'The BigQuery checkpoint runner must support streaming append.',
          });
        }
        db = sqlPublicationDb(runner, 'bigquery', signal);
        await backend.prepareLog(db);
        await backend.prepareHeader(db, hash);
        await sweep(db, header, hash);
        extendedAt = Date.now();
        ({ logHash, epoch, anchor } = await claimBigQueryCheckpoint(
          db,
          backend,
          hash,
          owner,
          leaseMs,
          async (previousLog) => {
            const commit = await readBigQueryCommit(db, log, previousLog);
            return {
              commit,
              summary: commit ? await readBigQuerySummary(db, log, previousLog, commit) : '',
            };
          },
          signal
        ));
      } catch (error) {
        await runner.close?.();
        throw storageError(error);
      }

      let queue: Promise<unknown> = Promise.resolve();
      const serial = <T>(operation: () => Promise<T>): Promise<T> => {
        const next = queue.then(operation);
        queue = next.catch(() => {});
        return next;
      };
      const fence = `run_hash = ? AND log_hash = ? AND lease_owner = ? AND epoch = ?`;
      const active = `${fence} AND lease_expires > ${clock}`;
      const identity = () => [hash, logHash, owner, epoch] as const;

      const confirm = async () => {
        guard();
        const rows = await db.query(
          `SELECT 1 AS held FROM ${header} WHERE ${active} LIMIT 2`,
          identity()
        );
        if (!rows.length) throw loseOwnership();
        if (rows.length !== 1) throw loseOwnership(new AgenticStateError('corrupt'));
      };

      const renew = async () => {
        guard();
        const started = Date.now();
        const raise = uncertain;
        try {
          const rows = await retryBigQueryCheckpoint(
            () =>
              db.query(
                `UPDATE ${header}
               SET lease_expires = ${clock} + ?, touched = ${clock}${raise ? ', epoch = epoch + 1' : ''}
               WHERE ${active};
               SELECT @@row_count AS changed;`,
                [leaseMs, ...identity()]
              ),
            signal
          );
          if (rows.length !== 1 || bigQueryCheckpointInteger(rows[0]?.changed) !== 1) {
            throw loseOwnership();
          }
        } catch (error) {
          if (isCancellationError(error, signal)) throw error;
          throw loseOwnership(new AgenticStateError('lease_lost', {}, { cause: error }));
        }
        if (raise) epoch++;
        uncertain = false;
        extendedAt = started;
      };

      const renewIfDue = async () => {
        guard();
        if (Date.now() - extendedAt >= leaseMs / 3) await renew();
      };
      const append = (rows: readonly SqlAppendRow[]) =>
        signal
          ? runner.appendRows!(backend.target, rows, { signal })
          : runner.appendRows!(backend.target, rows);

      if (anchor) {
        // A takeover fences the old writer even before the new owner has anything to save.
        // A late child of this checkpoint then loses to the takeover's epoch.
        try {
          await renewIfDue();
          await append([
            bigQueryCommitRecord(logHash, {
              parent: anchor.commit?.id ?? '',
              head: anchor.commit?.head ?? '',
              revision: anchor.commit?.revision ?? -1,
              reclaimable: anchor.commit?.reclaimable ?? true,
              summary: anchor.summary,
              epoch,
              fence: true,
            }),
          ]);
          await confirm();
        } catch (error) {
          await runner.close?.();
          throw storageError(error);
        }
      }

      let renewing = false;
      const timer = setInterval(
        () => {
          if (renewing || closed || lost || signal?.aborted) return;
          renewing = true;
          void serial(renew)
            .catch(() => {
              if (!closed && !signal?.aborted) loseOwnership();
            })
            .finally(() => {
              renewing = false;
            });
        },
        Math.floor(leaseMs / 3)
      );
      timer.unref();

      const load = async (): Promise<Durable> => {
        guard();
        // An append with a lost reply may still arrive. The next write must beat its epoch.
        if (uncertain) await renew();
        await confirm();
        const commit = await readBigQueryCommit(db, log, logHash);
        if (!commit) return { snapshot: null, head: '', commit: '' };
        if (commit.epoch > epoch) throw loseOwnership();
        if (commit.revision === -1) return { snapshot: null, head: '', commit: commit.id };
        await renewIfDue();
        const snapshot = await readBigQuerySnapshot(db, log, logHash, key, commit, renewIfDue);
        await renewIfDue();
        return { snapshot, head: commit.head, commit: commit.id };
      };
      const current = async (): Promise<Durable> => (durable ??= await load());

      const save = async (
        before: Durable,
        next: AgenticRunSnapshot,
        writes: readonly AgenticRowWrite[]
      ): Promise<AgenticRunSnapshot> => {
        const tooLarge = agenticCheckpointLimitError(next, limits);
        if (tooLarge) throw tooLarge;
        await renewIfDue();
        if (writes.length) {
          // A failure here can leave immutable orphans. It has not attempted to commit them.
          await append(bigQueryCheckpointData(logHash, writes));
        }
        await renewIfDue();
        const head = writes.at(-1)?.id ?? before.head;
        const commit = bigQueryCommitRecord(logHash, {
          parent: before.commit,
          head,
          revision: next.revision,
          epoch,
          reclaimable: isAgenticRunReclaimable(next),
          summary: agenticRunSummary(next),
        });
        durable = undefined;
        uncertain = true;
        await append([commit]);
        await confirm();
        uncertain = false;
        durable = { snapshot: next, head, commit: commit.id };
        return next;
      };

      const use = <T>(operation: () => Promise<T>) =>
        serial(async () => {
          guard();
          try {
            return await operation();
          } catch (error) {
            throw storageError(error);
          }
        });
      const apply = (commands: readonly AgenticCheckpointCommand[]) =>
        use(async () => {
          const before = await current();
          if (!before.snapshot) throw new AgenticStateError('missing');
          const { snapshot, writes } = await agenticCommandWrites(
            { snapshot: before.snapshot, head: before.head },
            commands,
            async (state, command) => {
              if (!isProvableCommand(command)) await renewIfDue();
              return applyAgenticCheckpointWithin(state, command, Date.now(), limits);
            }
          );
          if (snapshot.revision !== before.snapshot.revision) return save(before, snapshot, writes);
          await confirm();
          return snapshot;
        });

      return {
        limits,
        ownershipLost: controller.signal,
        ...(options.groupCommit !== false ? { checkpointMany: apply } : {}),
        read: () =>
          use(async () => {
            durable = await load();
            return structuredClone(durable.snapshot);
          }),
        create: (initial) =>
          use(async () => {
            const before = await current();
            if (before.snapshot) throw new AgenticStateError('conflict');
            const snapshot = parseVerifiedCheckpoint(initial);
            if (
              digestAgenticState(snapshot.key) !== hash ||
              snapshot.revision !== 0 ||
              snapshot.status !== 'preparing' ||
              snapshot.work.length ||
              snapshot.charged
            ) {
              throw new AgenticStateError('conflict');
            }
            const write = createAgenticRowWrite('', 0, 'create', agenticCreateItems(snapshot));
            return structuredClone(await save(before, snapshot, [write]));
          }),
        checkpoint: (command) => apply([command]),
        release: () =>
          serial(async () => {
            if (closed) return;
            closed = true;
            clearInterval(timer);
            durable = undefined;
            try {
              if (!lost && !uncertain) {
                await retryBigQueryCheckpoint(() =>
                  sqlPublicationDb(runner, 'bigquery').query(
                    `UPDATE ${header} SET lease_owner = '', lease_expires = 0, touched = ${clock} WHERE ${fence}`,
                    identity()
                  )
                );
              }
            } finally {
              await runner.close?.();
            }
          }),
      };
    },
  };
}
