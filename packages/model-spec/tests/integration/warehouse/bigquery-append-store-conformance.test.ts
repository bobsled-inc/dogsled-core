import { randomUUID } from 'node:crypto';
import { CustomRunnerRegistry, type SqlParamValue } from '@bobsled-inc/connections';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  bigQueryCheckpointLog,
  bigQueryCheckpointIdentifier,
  bigQueryCheckpointShard,
} from '../../../src/agentic/bigquery-checkpoint-backend.js';
import { createBigQueryCheckpointStore } from '../../../src/agentic/bigquery-checkpoint-store.js';
import {
  digestAgenticState,
  type AgenticRunKey,
  type AgenticStateSession,
} from '../../../src/agentic/state.js';
import { AGENTIC_ROW_STORE_LIMITS } from '../../../src/agentic/store-limits.js';
import { createWarehouseCheckpointStore } from '../../../src/agentic/warehouse-state.js';
import {
  describeAgenticStoreConformance,
  type StoreHandle,
} from '../../support/agentic-store-conformance.js';
import { mapScenario } from '../../support/agentic-store-scenario.js';
import {
  bigQueryCheckpointDataset,
  bigQueryCheckpointEnabled,
  scopeBigQueryCheckpointTables,
  verifyBigQueryCheckpointIdentity,
} from '../../support/bigquery-checkpoint-dataset.js';

const enabled = bigQueryCheckpointEnabled && process.env.CHECKPOINT_BENCHMARK !== '1';
const dataset = enabled ? await bigQueryCheckpointDataset() : undefined;
const headerFor = (key: AgenticRunKey) => bigQueryCheckpointShard(digestAgenticState(key)).header;
type Scope = ReturnType<typeof scopeBigQueryCheckpointTables>;

function retentionFixtureRunners(scope: Scope) {
  const log = scope.table(bigQueryCheckpointLog);
  const customRunners = new CustomRunnerRegistry();
  customRunners.register('bigquery', 'adc', async (_, context) => {
    const runner = await scope.open(context);
    return {
      ...runner,
      // Seed aged fixtures without waiting for the real streaming buffer to clear.
      async appendRows(_target, rows, options) {
        const keys = Object.keys(rows[0]!.data);
        const columns = keys.map(bigQueryCheckpointIdentifier).join(', ');
        const tuple = `(${keys.map(() => '?').join(', ')})`;
        const params = rows.flatMap(({ data }) => keys.map((key) => data[key])) as SqlParamValue[];
        const values = rows.map(() => tuple).join(', ');
        await runner.query!(`INSERT INTO ${log} (${columns}) VALUES ${values}`, params, options);
      },
    };
  });
  return customRunners;
}

function ageHeader(scope: Scope, key: AgenticRunKey) {
  return scope.run(
    `UPDATE ${scope.table(headerFor(key))} SET touched = UNIX_MILLIS(CURRENT_TIMESTAMP()) - 10800000 WHERE run_hash = '${digestAgenticState(key)}'`
  );
}

function otherKeyInShard(key: AgenticRunKey) {
  for (let index = 0; index < 2048; index++) {
    const other = { ...key, id: `retention-${index}` };
    if (headerFor(other) === headerFor(key)) return other;
  }
  throw new Error('No retention fixture key hashes to the same header table');
}

describe.skipIf(!enabled)('BigQuery append checkpoints', () => {
  beforeAll(() => verifyBigQueryCheckpointIdentity(dataset!), 120_000);
  const scopeFor = new WeakMap<StoreHandle, Scope>();
  function open(leaseMs = 120_000): StoreHandle {
    const scope = scopeBigQueryCheckpointTables(dataset!);
    const create = () =>
      createBigQueryCheckpointStore(dataset!.integration, {
        schema: dataset!.schema,
        leaseMs,
        customRunners: scope.customRunners,
      });
    const handle = { store: create(), reopen: create, cleanup: scope.cleanup };
    scopeFor.set(handle, scope);
    return handle;
  }

  describeAgenticStoreConformance({
    name: 'BigQuery append log with group commit',
    limits: AGENTIC_ROW_STORE_LIMITS,
    groupCommit: true,
    timeoutMs: 480_000,
    open: async () => open(),
    openLarge: async () => open(600_000),
    expireLease: (handle, key) => {
      const scope = scopeFor.get(handle)!;
      return scope.run(
        `UPDATE ${scope.table(headerFor(key))} SET lease_expires = 0 WHERE run_hash = '${digestAgenticState(key)}'`
      );
    },
    withRetention: (handle, retentionMs) =>
      createBigQueryCheckpointStore(dataset!.integration, {
        schema: dataset!.schema,
        retentionMs,
        customRunners: retentionFixtureRunners(scopeFor.get(handle)!),
      }),
    async ageForRetention(handle, key) {
      await ageHeader(scopeFor.get(handle)!, key);
      return otherKeyInShard(key);
    },
    damage: async (handle) => {
      const scope = scopeFor.get(handle)!;
      const runner = await scope.open();
      try {
        const [latest] = await runner.query!(
          `SELECT * FROM ${scope.table(bigQueryCheckpointLog)} WHERE kind = 'commit' ORDER BY revision DESC LIMIT 1`
        );
        await runner.appendRows!(
          {
            project: dataset!.integration.connection.project_id!,
            dataset: dataset!.schema,
            table: bigQueryCheckpointLog,
          },
          [{ id: randomUUID(), data: { ...latest, data: 'damaged summary' } }]
        );
      } finally {
        await runner.close?.();
      }
    },
    replaceRowsTable: async (handle) => {
      const scope = scopeFor.get(handle)!;
      const log = scope.table(bigQueryCheckpointLog);
      await scope.run(`DROP TABLE ${log}`);
      await scope.run(`CREATE VIEW ${log} AS SELECT 1 AS wrong_column`);
    },
  });

  it(
    'raises the epoch before reading after a lost commit reply',
    { timeout: 240_000 },
    async () => {
      const scope = scopeBigQueryCheckpointTables(dataset!);
      const customRunners = new CustomRunnerRegistry();
      let loseReply = false;
      customRunners.register('bigquery', 'adc', async (_, context) => {
        const runner = await scope.open(context);
        return {
          ...runner,
          async appendRows(target, rows, options) {
            await runner.appendRows!(target, rows, options);
            if (loseReply && rows[0]?.data.kind === 'commit') {
              loseReply = false;
              throw new Error('Simulated lost commit reply');
            }
          },
        };
      });
      const store = createBigQueryCheckpointStore(dataset!.integration, {
        schema: dataset!.schema,
        customRunners,
      });
      const scenario = await mapScenario();
      let session: AgenticStateSession | undefined;
      try {
        session = await store.acquire(scenario.key);
        await session.create(scenario.initial);
        loseReply = true;
        await expect(session.checkpoint(scenario.commands[0]!)).rejects.toMatchObject({
          code: 'unavailable',
        });
        expect((await session.read())?.revision).toBe(1);
        const runner = await scope.open();
        try {
          const [row] = await runner.query!(
            `SELECT epoch FROM ${scope.table(headerFor(scenario.key))} WHERE run_hash = ?`,
            [digestAgenticState(scenario.key)]
          );
          expect(Number(row?.epoch)).toBe(2);
        } finally {
          await runner.close?.();
        }
      } finally {
        try {
          await session?.release();
        } finally {
          await scope.cleanup();
        }
      }
    }
  );

  it(
    'carries completed legacy cursors once and protects unfinished ones',
    { timeout: 240_000 },
    async () => {
      const scope = scopeBigQueryCheckpointTables(dataset!);
      const options = { schema: dataset!.schema, customRunners: scope.customRunners };
      const legacy = createWarehouseCheckpointStore(dataset!.integration, options).cursors!;
      const current = createBigQueryCheckpointStore(dataset!.integration, options).cursors!;
      const completed = { scope: 'test', model: 'completed', target: 'analytics.completed' };
      const unfinished = { ...completed, model: 'unfinished' };
      const signature = 'a'.repeat(64);
      try {
        await legacy.begin(completed, signature, 'prior');
        await legacy.commit(completed, signature, 'prior', { pairs: 5 });
        await legacy.begin(unfinished, signature, 'still-running');

        expect(await current.begin(completed, signature, 'new')).toEqual({ pairs: 5 });
        await legacy.begin(completed, signature, 'older-store');
        await current.commit(completed, signature, 'new', { pairs: 6 });
        expect(await current.begin(completed, signature, 'next')).toEqual({ pairs: 6 });
        await expect(current.begin(unfinished, signature, 'new')).rejects.toMatchObject({
          code: 'conflict',
          reason: 'cursor_held_elsewhere',
        });
      } finally {
        await scope.cleanup();
      }
    }
  );

  it(
    'keeps an aged live run and deletes its old generation after release',
    { timeout: 240_000 },
    async () => {
      const scope = scopeBigQueryCheckpointTables(dataset!);
      const log = scope.table(bigQueryCheckpointLog);
      const customRunners = retentionFixtureRunners(scope);
      const make = () =>
        createBigQueryCheckpointStore(dataset!.integration, {
          schema: dataset!.schema,
          customRunners,
          retentionMs: 1,
        });
      const scenario = await mapScenario();
      const header = scope.table(headerFor(scenario.key));
      const hash = digestAgenticState(scenario.key);
      const age = () => ageHeader(scope, scenario.key);
      const runner = await scope.open();
      let first: AgenticStateSession | undefined;
      let second: AgenticStateSession | undefined;
      try {
        first = await make().acquire(scenario.key);
        await first.create(scenario.initial);
        const [old] = await runner.query!(`SELECT log_hash FROM ${header} WHERE run_hash = ?`, [
          hash,
        ]);
        await age();
        await expect(make().acquire(scenario.key)).rejects.toMatchObject({
          reason: 'run_in_progress',
        });
        expect(await first.read()).toEqual(scenario.initial);

        await first.release();
        await age();
        const oldRun = await make().acquire(scenario.key);
        try {
          expect(await oldRun.read()).toEqual(scenario.initial);
        } finally {
          await oldRun.release();
        }
        await age();
        const trigger = await make().acquire(otherKeyInShard(scenario.key));
        await trigger.release();
        second = await make().acquire(scenario.key);
        expect(await second.read()).toBeNull();
        const [purged] = await runner.query!(
          `SELECT COUNT(*) AS remaining FROM ${log} WHERE run_hash = ?`,
          [String(old?.log_hash)]
        );
        expect(Number(purged?.remaining)).toBe(0);
      } finally {
        try {
          await first?.release();
          await second?.release();
        } finally {
          await runner.close?.();
          await scope.cleanup();
        }
      }
    }
  );
});
