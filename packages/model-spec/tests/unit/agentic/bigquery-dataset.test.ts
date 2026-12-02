import { CustomRunnerRegistry } from '@bobsled-inc/connections';
import { describe, expect, it, vi } from 'vitest';
import { publicationNames } from '../../../src/agentic/sql-publication-dialect.js';
import { initPublication, sqlPublicationDb } from '../../../src/agentic/sql-publication-storage.js';
import { createWarehouseCheckpointStore } from '../../../src/agentic/warehouse-state.js';
import { checkpointIntegrations } from '../../support/checkpoint-transport.js';

const integration = checkpointIntegrations.find((value) => value.source_type === 'bigquery')!;
const dataset = '`test-project`.`checkpoints`';
const metadata = `${dataset}.INFORMATION_SCHEMA.TABLES`;

function fixture(probe: () => void = () => {}) {
  const run = vi.fn(async (_sql: string) => ({}));
  const query = vi.fn(async (sql: string) => {
    if (sql.includes(metadata)) probe();
    return sql.startsWith('SELECT `token`') ? [{ token: '' }] : [];
  });
  const runner = { run, query, supportsBindings: true };
  const customRunners = new CustomRunnerRegistry();
  customRunners.register('bigquery', 'adc', async () => runner);
  const store = createWarehouseCheckpointStore(integration, {
    schema: 'checkpoints',
    customRunners,
  });
  return {
    run,
    query,
    async acquire() {
      const session = await store.acquire({ scope: 'test', model: 'model', id: 'run' });
      await session.release();
    },
    cursor: () =>
      store.cursors!.begin(
        { scope: 'test', model: 'model', target: 'analytics.result' },
        'a'.repeat(64),
        'run'
      ),
    publish: () =>
      initPublication(
        sqlPublicationDb(runner, 'bigquery'),
        publicationNames('test-project.analytics.result', 'bigquery', 'checkpoints'),
        'bigquery'
      ),
  };
}

describe('agentic BigQuery dataset setup', () => {
  it.each(['acquire', 'cursor', 'publish'] as const)(
    'uses an existing dataset for %s without dataset creation rights',
    async (operation) => {
      const f = fixture();
      f.run.mockImplementation(async (sql) => {
        if (sql.startsWith('CREATE SCHEMA')) {
          throw new Error('Permission bigquery.datasets.create denied');
        }
        return {};
      });

      await f[operation]();

      expect(f.query.mock.calls.some(([sql]) => sql.includes(metadata))).toBe(true);
      if (operation === 'publish') {
        expect(
          f.query.mock.calls.some(([sql]) =>
            sql.includes('`test-project`.`analytics`.INFORMATION_SCHEMA.TABLES')
          )
        ).toBe(true);
      }
      expect(f.run.mock.calls.some(([sql]) => sql.startsWith('CREATE TABLE'))).toBe(true);
    }
  );

  it('creates a dataset when BigQuery reports that it is missing', async () => {
    const f = fixture(() => {
      throw new Error('Not found: Dataset test-project:checkpoints was not found in location US');
    });

    await f.acquire();

    expect(f.query.mock.calls.some(([sql]) => sql.includes(metadata))).toBe(true);
    expect(f.run.mock.calls[0]).toEqual([`CREATE SCHEMA IF NOT EXISTS ${dataset}`]);
    expect(f.run.mock.calls[1]?.[0]).toMatch(/^CREATE TABLE/);
  });

  it.each([
    new Error('query failed: Not found: Dataset test-project:checkpoints'),
    new Error('query failed', {
      cause: new Error('Not found: Dataset test-project:checkpoints'),
    }),
  ])('creates a dataset through a runner that wraps its errors', async (error) => {
    const f = fixture(() => {
      throw error;
    });

    await f.acquire();

    expect(f.run.mock.calls[0]).toEqual([`CREATE SCHEMA IF NOT EXISTS ${dataset}`]);
  });

  it('reuses the verified dataset across acquisitions and cursor changes', async () => {
    const probe = vi.fn();
    const f = fixture(probe);

    await f.acquire();
    await f.cursor();
    await f.acquire();
    await f.cursor();

    expect(probe).toHaveBeenCalledOnce();
  });

  it('surfaces a metadata permission error without attempting DDL', async () => {
    const error = new Error('Access Denied: Dataset test-project:checkpoints');
    const f = fixture(() => {
      throw error;
    });

    await expect(f.acquire()).rejects.toBe(error);
    expect(f.run).not.toHaveBeenCalled();
  });
});

it('initializes both publication namespaces while keeping tables in the storage dataset', async () => {
  const f = fixture();

  await f.publish();

  expect(f.query.mock.calls).toEqual([
    [`SELECT table_name FROM ${dataset}.INFORMATION_SCHEMA.TABLES LIMIT 1`],
    ['SELECT table_name FROM `test-project`.`analytics`.INFORMATION_SCHEMA.TABLES LIMIT 1'],
  ]);
  expect(f.run.mock.calls).toHaveLength(3);
  expect(
    f.run.mock.calls.every(([sql]) => sql.startsWith(`CREATE TABLE IF NOT EXISTS ${dataset}.`))
  ).toBe(true);
});

it('creates PostgreSQL publication schemas without probing metadata', async () => {
  const f = fixture();
  const names = publicationNames('analytics.result', 'postgres', 'checkpoints');

  await initPublication(
    sqlPublicationDb({ run: f.run, query: f.query, supportsBindings: true }, 'postgres'),
    names,
    'postgres'
  );

  expect(f.query).not.toHaveBeenCalled();
  expect(f.run.mock.calls.slice(0, 2)).toEqual([
    ['CREATE SCHEMA IF NOT EXISTS "checkpoints"'],
    ['CREATE SCHEMA IF NOT EXISTS "analytics"'],
  ]);
});
