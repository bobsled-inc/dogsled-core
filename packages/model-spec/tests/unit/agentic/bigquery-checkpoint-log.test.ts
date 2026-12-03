import { describe, expect, it } from 'vitest';
import {
  bigQueryCheckpointData,
  bigQueryCommitRecord,
  latestBigQueryCommit,
} from '../../../src/agentic/bigquery-checkpoint-log.js';
import { createAgenticRowWrite } from '../../../src/agentic/row-state-layout.js';

const firstLog = '5dddfc02-6e45-4df7-8ba3-227d0cca693f';
const secondLog = '78279f3f-19ef-44c9-8aa2-ba373a467ba3';
const write = createAgenticRowWrite('', 0, 'create', [{ kind: 'definition', data: '{}' }]);
const commit = (log: string, parent: string, revision: number, epoch: number) =>
  bigQueryCommitRecord(log, {
    parent,
    revision,
    epoch,
    head: write.id,
    reclaimable: true,
    summary: '{}',
  });

describe('BigQuery checkpoint log', () => {
  it('gives two runs with identical first writes different streaming IDs', () => {
    const [first, second] = [firstLog, secondLog].map((log) => ({
      data: bigQueryCheckpointData(log, [write])[0]!,
      commit: commit(log, '', 0, 1),
    }));
    expect(first!.data.data.write_id).toBe(second!.data.data.write_id);
    expect(first!.data.id).not.toBe(second!.data.id);
    expect(first!.commit.id).not.toBe(second!.commit.id);
    expect(bigQueryCheckpointData(firstLog, [write])[0]).toEqual(first!.data);
  });

  it('chooses a higher-epoch child and leaves a later lower-epoch child off the chain', () => {
    const root = commit(firstLog, '', 0, 1);
    const stale = commit(firstLog, root.id, 1, 1);
    const winner = commit(firstLog, root.id, 1, 2);
    const late = commit(firstLog, winner.id, 2, 1);
    expect(
      latestBigQueryCommit(firstLog, [late.data, winner.data, root.data, stale.data, winner.data])
    ).toMatchObject({ id: winner.id, revision: 1, epoch: 2 });
  });

  it('rejects two distinct children at the same accepted epoch', () => {
    const root = commit(firstLog, '', 0, 1);
    const first = commit(firstLog, root.id, 1, 2);
    const second = commit(firstLog, root.id, 2, 2);
    expect(() => latestBigQueryCommit(firstLog, [root.data, first.data, second.data])).toThrow(
      expect.objectContaining({ code: 'corrupt' })
    );
  });

  it('keeps state unchanged after a takeover until the new owner saves', () => {
    const root = commit(firstLog, '', 0, 1);
    const stale = commit(firstLog, root.id, 1, 1);
    const fence = bigQueryCommitRecord(firstLog, {
      parent: root.id,
      head: write.id,
      epoch: 2,
      revision: 0,
      reclaimable: true,
      summary: '{}',
      fence: true,
    });
    expect(latestBigQueryCommit(firstLog, [root.data, stale.data, fence.data])).toMatchObject({
      id: fence.id,
      revision: 0,
      epoch: 2,
    });
  });

  it('keeps a run empty when a previous owner creates it after takeover', () => {
    const stale = commit(firstLog, '', 0, 1);
    const fence = bigQueryCommitRecord(firstLog, {
      parent: '',
      head: '',
      epoch: 2,
      revision: -1,
      reclaimable: true,
      summary: '',
      fence: true,
    });
    expect(latestBigQueryCommit(firstLog, [stale.data, fence.data])).toMatchObject({
      id: fence.id,
      revision: -1,
      head: '',
    });
  });
});
