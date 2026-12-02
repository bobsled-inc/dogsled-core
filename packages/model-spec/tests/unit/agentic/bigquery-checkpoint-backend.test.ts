import { describe, expect, it, vi } from 'vitest';
import {
  bigQueryCheckpointBackend,
  bigQueryCheckpointCursors,
  claimBigQueryCheckpoint,
  isBigQueryCheckpointContention,
} from '../../../src/agentic/bigquery-checkpoint-backend.js';
import { readBigQueryCommit } from '../../../src/agentic/bigquery-checkpoint-log.js';
import type { PublicationDb } from '../../../src/agentic/sql-publication-storage.js';
import { checkpointIntegrations } from '../../support/checkpoint-transport.js';

const integration = checkpointIntegrations.find((value) => value.source_type === 'bigquery')!;
const hash = 'a'.repeat(64);
const owner = '31ee654b-78ec-490a-b242-8fd28ed7dcfa';
const previous = {
  log_hash: '5dddfc02-6e45-4df7-8ba3-227d0cca693f',
  epoch: 2,
  lease_owner: '',
  has_commits: false,
  held: false,
};

function fixture() {
  const query = vi.fn<PublicationDb['query']>();
  const run = vi.fn<PublicationDb['run']>();
  const db = { query, run, p: () => '?' };
  const backend = bigQueryCheckpointBackend(integration, { schema: 'checkpoints' });
  return { db, backend, query, run };
}

describe('BigQuery checkpoint backend', () => {
  it('places a fresh generation when cleanup deletes the expired header during a claim', async () => {
    const f = fixture();
    f.query
      .mockResolvedValueOnce([previous])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ ...previous, epoch: 1, lease_owner: owner, held: true }]);

    await expect(
      claimBigQueryCheckpoint(f.db, f.backend, hash, owner, 120_000, async () => {
        throw new Error('No expired owner to fence');
      })
    ).resolves.toMatchObject({ epoch: 1, hasCommits: false });
    expect(f.query.mock.calls[4]?.[0]).toContain('INSERT INTO');
  });

  it('recognizes the concurrent query limit and scoped rate limit reason', () => {
    expect(isBigQueryCheckpointContention(new Error('Too many concurrent queries'))).toBe(true);
    expect(
      isBigQueryCheckpointContention(
        Object.assign(new Error('slowed'), { reason: 'rateLimitExceeded' })
      )
    ).toBe(true);
    expect(isBigQueryCheckpointContention(new Error('Daily quota exceeded'))).toBe(false);
  });

  it('rechecks table metadata after a concurrent table creation', async () => {
    const f = fixture();
    const metadata = Object.entries({ key_hash: 'STRING', version: 'INT64', record: 'STRING' }).map(
      ([column_name, data_type]) => ({
        table_name: bigQueryCheckpointCursors,
        table_type: 'BASE TABLE',
        column_name,
        data_type,
      })
    );
    f.query.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce(metadata);
    f.run.mockRejectedValueOnce(
      new Error('Already Exists: Table test-project.checkpoints.cursors')
    );

    await expect(f.backend.prepareCursors(f.db)).resolves.toBeUndefined();
    expect(f.run).toHaveBeenCalledOnce();
    expect(f.query).toHaveBeenCalledTimes(3);
  });

  it('rejects a missing commit history for a header that acknowledged a checkpoint', async () => {
    const f = fixture();
    f.query.mockResolvedValue([]);

    await expect(readBigQueryCommit(f.db, f.backend.table('log'), hash)).resolves.toBeNull();
    await expect(
      readBigQueryCommit(f.db, f.backend.table('log'), hash, true)
    ).rejects.toMatchObject({
      code: 'corrupt',
    });
  });
});
