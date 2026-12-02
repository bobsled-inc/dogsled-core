import { afterAll, beforeAll, describe, it } from 'vitest';
import { publicationNames } from '../../../src/agentic/sql-publication-dialect.js';
import { initPublication, sqlPublicationDb } from '../../../src/agentic/sql-publication-storage.js';
import { digestAgenticState, type AgenticRunKey } from '../../../src/agentic/state.js';
import { createWarehouseCheckpointStore } from '../../../src/agentic/warehouse-state.js';
import {
  describeAgenticStoreConformance,
  type StoreHandle,
} from '../../support/agentic-store-conformance.js';
import {
  bigQueryCheckpointDataset,
  bigQueryCheckpointEnabled,
  bigQueryTableContention,
  scopeBigQueryCheckpointTables,
  verifyBigQueryCheckpointIdentity,
} from '../../support/bigquery-checkpoint-dataset.js';

const enabled = bigQueryCheckpointEnabled && process.env.CHECKPOINT_BENCHMARK !== '1';
const dataset = enabled ? await bigQueryCheckpointDataset() : undefined;
const tableFor = (key: AgenticRunKey, suffix: 'c' | 'p') =>
  `__dogsled_cp_${digestAgenticState(key).slice(0, 48)}_${suffix}`;

describe.skipIf(!enabled)('BigQuery', () => {
  beforeAll(() => verifyBigQueryCheckpointIdentity(dataset!), 120_000);
  const contentionCases = new Set<string>();
  afterAll(() => {
    const cases = [...contentionCases].sort();
    process.stderr.write(
      `BigQuery warehouse conformance: ${cases.length} expected contention cases${cases.length ? ` (${cases.join(', ')})` : ''}\n`
    );
  });

  const scopes = new WeakMap<StoreHandle, ReturnType<typeof scopeBigQueryCheckpointTables>>();
  describeAgenticStoreConformance({
    name: 'BigQuery warehouse',
    timeoutMs: 600_000,
    expectedContention(operation, errors) {
      if (errors.length === 0 || !errors.every(bigQueryTableContention)) return undefined;
      contentionCases.add(operation);
      return operation === 'lease_takeover'
        ? 'Expected BigQuery table contention while taking over an expired warehouse-store lease'
        : 'Expected BigQuery table contention while updating the shared warehouse cursor table';
    },
    open: async () => {
      const scope = scopeBigQueryCheckpointTables(dataset!);
      const create = () =>
        createWarehouseCheckpointStore(dataset!.integration, {
          schema: dataset!.schema,
          customRunners: scope.customRunners,
        });
      const handle = { store: create(), reopen: create, cleanup: scope.cleanup };
      scopes.set(handle, scope);
      return handle;
    },
    expireLease: (handle, key) => {
      const scope = scopes.get(handle)!;
      return scope.run(`UPDATE ${scope.table(tableFor(key, 'c'))} SET expires = 0 WHERE TRUE`);
    },
    damage: (handle, key) => {
      const scope = scopes.get(handle)!;
      return scope.run(
        `UPDATE ${scope.table(tableFor(key, 'p'))} SET data = 'invalid-base64' WHERE TRUE`
      );
    },
    createAcceptsStartedRun: true,
  });

  it(
    'initializes publication storage with dataset-level permissions',
    { timeout: 120_000 },
    async () => {
      const scope = scopeBigQueryCheckpointTables(dataset!);
      const runner = await scope.open();
      try {
        await initPublication(
          sqlPublicationDb(runner, 'bigquery'),
          publicationNames(`${dataset!.namespace}.published_result`, 'bigquery'),
          'bigquery'
        );
      } finally {
        await runner.close?.();
        await scope.cleanup();
      }
    }
  );
});
