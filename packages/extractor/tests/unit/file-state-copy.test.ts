import { afterEach, describe, expect, it, vi } from 'vitest';

import { FileCopyResourceSpecSchema } from '../../src/framework/extractor/file-copy-resource.js';
import { ControlLogger } from '../../src/runtime/control.js';
import { Emitter } from '../../src/runtime/emitter.js';
import { extractFileCopyResource } from '../../src/runtime/file-copy-extractor.js';
import { createFileStorageClient } from '../../src/runtime/file-storage-client.js';
import { FakeWritable } from '../helpers/fixtures.js';
import {
  LoaderStandIn,
  at,
  integrationFor,
  memoryStateStore,
  memoryStore,
  msAt,
  stored,
  warningsIn,
  type MemoryStore,
  type StoreKind,
} from '../helpers/file-stores.js';

import type { ExtractorState } from '../../src/types/index.js';

vi.mock('../../src/runtime/file-storage-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/runtime/file-storage-client.js')>();
  return { createFileStorageClient: vi.fn(actual.createFileStorageClient) };
});

afterEach(() => {
  vi.mocked(createFileStorageClient).mockReset();
});

const copyResource = (overrides: Record<string, unknown> = {}) =>
  FileCopyResourceSpecSchema.parse({
    spec_version: '1',
    type: 'resource',
    name: 'drops',
    integration: 'landing',
    source: { kind: 'copy', path: 'incoming/**/*' },
    replication: { method: 'incremental_append', cursor: { field: 'last_modified' } },
    ...overrides,
  });

async function copyRun(
  store: MemoryStore,
  kind: StoreKind,
  state: ExtractorState,
  options: { nowMinutes: number; spec?: ReturnType<typeof copyResource> }
) {
  vi.mocked(createFileStorageClient).mockResolvedValueOnce(store.client);
  const loader = new LoaderStandIn();
  const stderr = new FakeWritable();
  await extractFileCopyResource({
    integration: integrationFor(kind),
    resource: options.spec ?? copyResource(),
    integrationName: 'landing',
    emitter: new Emitter('stdout', 'output', { stdoutStream: loader }),
    logger: new ControlLogger({ stream: stderr }),
    state,
    stateStore: memoryStateStore(state),
    advanceState: true,
    pollMs: 2,
    nowMs: () => msAt(options.nowMinutes),
  });
  await loader.settled();
  return { copied: [...loader.copied].sort(), warnings: warningsIn(stderr) };
}

describe('copy: late files on S3', () => {
  // Test 1. On main before this change the second run skipped `incoming/m.csv`: the copy kept a
  // one-hour cut-off behind the newest file it had copied (11:00 here), and S3 dates a
  // multipart object from the start of its upload.
  it('copies a multipart object that appears dated 3 hours back, on a path under the budget', async () => {
    const store = memoryStore('s3', [stored('incoming/a.csv', 0)]);
    const state: ExtractorState = { streams: {} };

    const first = await copyRun(store, 's3', state, { nowMinutes: 30 });
    expect(first.copied).toEqual(['incoming/a.csv']);

    // The upload started at 10:00 and completed after the first run.
    store.files.push(stored('incoming/m.csv', -120));
    const second = await copyRun(store, 's3', state, { nowMinutes: 60 });

    expect(second.copied).toEqual(['incoming/m.csv']);
    const third = await copyRun(store, 's3', state, { nowMinutes: 90 });
    expect(third.copied).toEqual([]);
  });
});

describe('copy: upgrade from the state of earlier releases', () => {
  // Test 8, copy on S3: a watermark and the files copied within the lookback.
  it('reads a watermark state once with its old meaning, then reads late files under the budget', async () => {
    const recent = stored('incoming/a.csv', 0);
    const store = memoryStore('s3', [
      stored('incoming/old.csv', -120),
      recent,
      stored('incoming/b.csv', -30),
      stored('incoming/c.csv', 10),
    ]);
    const state: ExtractorState = {
      streams: {
        'landing/drops': {
          last_run_at: at(5),
          record_count: 0,
          scope: JSON.stringify(['s3', '', 'landing', '', '', '', 'incoming/**/*']),
          watermark: at(0),
          recent: { 'incoming/a.csv': recent.etag! },
        },
      },
    };

    const first = await copyRun(store, 's3', state, { nowMinutes: 30 });
    // Before the old cut-off (11:00) or copied unchanged: not copied again.
    expect(first.copied).toEqual(['incoming/b.csv', 'incoming/c.csv']);
    const stream = state.streams['landing/drops'];
    expect(stream).toMatchObject({ file_state: 2, path: 'incoming/**/*' });
    expect(stream).not.toHaveProperty('watermark');
    expect(stream).not.toHaveProperty('recent');
    expect(stream?.seen).toHaveLength(4 * 11);

    // From now on a late file under the budget is copied, however old its time.
    store.files.push(stored('incoming/replicated.csv', -600));
    expect((await copyRun(store, 's3', state, { nowMinutes: 60 })).copied).toEqual([
      'incoming/replicated.csv',
    ]);
  });

  it('keeps the newest files of a large old copy path as tokens, and sums up the rest', async () => {
    const files = Array.from({ length: 30 }, (_, index) =>
      stored(`incoming/${index}.csv`, -600 + index)
    );
    const store = memoryStore('gcs', files);
    const state: ExtractorState = {
      streams: {
        'landing/drops': {
          last_run_at: at(5),
          record_count: 0,
          scope: JSON.stringify(['gcs', '', 'landing', '', '', '', 'incoming/**/*']),
          watermark: at(0),
          recent: {},
        },
      },
    };
    const spec = copyResource({ limits: { max_tracked_files: 4 } });

    expect((await copyRun(store, 'gcs', state, { nowMinutes: 30, spec })).copied).toEqual([]);
    expect(state.streams['landing/drops']?.seen).toHaveLength(4 * 11);
    expect(state.streams['landing/drops']?.settled).toEqual([at(-600 + 26), 'incoming/26.csv']);
    expect(state.streams['landing/drops']?.settled_count).toBe(26);
  });

  // Test 8, copy on SFTP: one entry per file.
  it('reads an SFTP map once with its old meaning, then saves version 2', async () => {
    const a = stored('incoming/a.csv', 0);
    const store = memoryStore('sftp', [a, stored('incoming/b.csv', 1)]);
    const state: ExtractorState = {
      streams: {
        'landing/drops': {
          last_run_at: at(5),
          record_count: 0,
          scope: JSON.stringify(['sftp', '', '', 'sftp.example.com', '', '/drop', 'incoming/**/*']),
          files: {
            'sftp://sftp.example.com/incoming/a.csv': {
              last_modified: a.modified,
              etag: a.etag,
              size: Buffer.byteLength(a.body),
            },
          },
        },
      },
    };

    expect((await copyRun(store, 'sftp', state, { nowMinutes: 30 })).copied).toEqual([
      'incoming/b.csv',
    ]);
    expect(state.streams['landing/drops']).toMatchObject({ file_state: 2 });
    expect(state.streams['landing/drops']).not.toHaveProperty('files');
    expect(state.streams['landing/drops']?.seen).toHaveLength(2 * 11);
    expect((await copyRun(store, 'sftp', state, { nowMinutes: 60 })).copied).toEqual([]);
  });

  it('warns when more files sit before the settled point than at the last run', async () => {
    const store = memoryStore(
      's3',
      [0, 1, 2].map((minute) => stored(`incoming/${minute}.csv`, minute - 600))
    );
    const state: ExtractorState = { streams: {} };
    const spec = copyResource({ limits: { max_tracked_files: 1 } });
    await copyRun(store, 's3', state, { nowMinutes: 0, spec });

    // Replication keeps the source's creation time, so this one lists before the settled point.
    store.files.push(stored('incoming/replicated.csv', -700));
    const next = await copyRun(store, 's3', state, { nowMinutes: 60, spec });
    expect(next.copied).toEqual([]);
    expect(next.warnings).toEqual([
      expect.stringContaining('Resource drops: at least 1 more files sit before the settled point'),
    ]);
  });
});
