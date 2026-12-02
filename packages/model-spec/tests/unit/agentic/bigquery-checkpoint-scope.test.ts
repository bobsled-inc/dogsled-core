import { describe, expect, it, vi } from 'vitest';
import {
  scopeBigQueryCheckpointTables,
  type BigQueryCheckpointDataset,
} from '../../support/bigquery-checkpoint-dataset.js';
import { checkpointIntegrations } from '../../support/checkpoint-transport.js';

const namespace = '`test-project`.`checkpoints`';
const prefix = `checkpoint_test_${'a'.repeat(32)}_`;

async function fixture() {
  const run = vi.fn(async (_sql: string) => ({}));
  const query = vi.fn(async (_sql: string) => []);
  const dataset: BigQueryCheckpointDataset = {
    integration: checkpointIntegrations.find((value) => value.source_type === 'bigquery')!,
    schema: 'checkpoints',
    namespace,
    open: async () => ({ run, query, supportsBindings: true }),
  };
  const scope = scopeBigQueryCheckpointTables(dataset, prefix);
  return { scope, runner: await scope.open(), run, query };
}

describe('guarded BigQuery test tables', () => {
  it('rewrites recognized system tables in the configured dataset', async () => {
    const f = await fixture();
    await f.runner.run(`CREATE TABLE ${namespace}.\`__dogsled_cursors\` (value STRING)`);

    expect(f.run.mock.calls[0]?.[0]).toBe(
      `CREATE TABLE ${f.scope.table('__dogsled_cursors')} (value STRING)`
    );
  });

  it.each([
    `${namespace}.\`__dogsled_future\``,
    '`test-project`.`other_dataset`.`__dogsled_cursors`',
    `${namespace}.__dogsled_cursors`,
  ])('refuses an unprefixed system table before submitting SQL', async (table) => {
    const f = await fixture();

    await expect(async () => f.runner.query!(`SELECT * FROM ${table}`)).rejects.toThrow(
      'BigQuery checkpoint test SQL contains an unscoped system table'
    );
    expect(f.query).not.toHaveBeenCalled();
  });
});
