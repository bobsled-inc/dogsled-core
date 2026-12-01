import { afterEach, describe, expect, it, vi } from 'vitest';

import { FileResourceSpecSchema } from '../../src/framework/extractor/index.js';
import { ControlLogger } from '../../src/runtime/control.js';
import { extractDocumentResource } from '../../src/runtime/document-extraction.js';
import { Emitter } from '../../src/runtime/emitter.js';
import { createFileStorageClient } from '../../src/runtime/file-storage-client.js';
import { extractFileStorageResource } from '../../src/runtime/file-storage-extractor.js';
import { ExtractorStateSchema } from '../../src/schemas/state.js';
import { FakeWritable } from '../helpers/fixtures.js';
import {
  at,
  controlLines,
  integrationFor,
  memoryStateStore,
  memoryStore,
  msAt,
  stored,
  warningsIn,
  type MemoryStore,
  type StoreKind,
} from '../helpers/file-stores.js';

import type { ExtractorState, FileResourceSpec, IntegrationSpec } from '../../src/types/index.js';

vi.mock('../../src/runtime/file-storage-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/runtime/file-storage-client.js')>();
  return { createFileStorageClient: vi.fn(actual.createFileStorageClient) };
});

afterEach(() => {
  vi.mocked(createFileStorageClient).mockReset();
});

type Overrides = Partial<Pick<FileResourceSpec, 'limits' | 'replication'>> & { path?: string };

const compactReplication = {
  method: 'incremental_append',
  cursor: { field: 'last_modified', compact_state: true },
} as const;

const rowsResource = ({ path, ...overrides }: Overrides = {}): FileResourceSpec =>
  FileResourceSpecSchema.parse({
    spec_version: '1',
    type: 'resource',
    name: 'orders',
    description: '',
    input: {},
    source: {
      kind: 'structured',
      path: path ?? 'in/**/*.csv',
      format: 'csv',
      options: { header: true },
    },
    replication: { method: 'incremental_append', cursor: { field: 'last_modified' } },
    extract: {},
    output: { id: { type: 'string' } },
    ...overrides,
  });

/** One structured run at `nowMinutes` after noon: the files it read, sorted, and its warnings. */
async function rowsRun(
  store: MemoryStore,
  kind: StoreKind,
  state: ExtractorState,
  options: { nowMinutes: number; resource?: FileResourceSpec; integration?: IntegrationSpec }
) {
  vi.mocked(createFileStorageClient).mockResolvedValueOnce(store.client);
  const stdout = new FakeWritable();
  const stderr = new FakeWritable();
  await extractFileStorageResource({
    integration: options.integration ?? integrationFor(kind),
    resource: options.resource ?? rowsResource(),
    integrationName: 'landing',
    emitter: new Emitter('stdout', 'output', { stdoutStream: stdout }),
    logger: new ControlLogger({ stream: stderr }),
    state,
    stateStore: memoryStateStore(state),
    advanceState: true,
    nowMs: () => msAt(options.nowMinutes),
  });
  const read = controlLines(stdout)
    .filter((line) => line['type'] === 'RECORD')
    .map((line) => String((line['record'] as Record<string, unknown>)['id']));
  // Hosts and the file store validate saved state against this schema.
  expect(ExtractorStateSchema.safeParse(state).success).toBe(true);
  return { read: read.sort(), warnings: warningsIn(stderr) };
}

const saved = (state: ExtractorState, stream = 'landing/orders') => state.streams[stream];
const tokens = (state: ExtractorState, stream?: string) =>
  (saved(state, stream)?.seen ?? '').length / 11;
const retried = (state: ExtractorState, stream?: string) =>
  (saved(state, stream)?.retry ?? '').length / 11;

describe('structured file state: exact tracking by default', () => {
  it.each(['s3', 'gcs'] as const)(
    'reads a late %s file after an older file is removed',
    async (kind) => {
      const store = memoryStore(kind, [stored('in/old.csv', 0), stored('in/new.csv', 1)]);
      const state: ExtractorState = { streams: {} };
      const resource = rowsResource({ limits: { max_tracked_files: 1 } });

      await rowsRun(store, kind, state, { nowMinutes: 120, resource });
      expect(tokens(state)).toBe(2);
      expect(saved(state)).not.toHaveProperty('settled');

      store.files[0] = stored('in/late.csv', -120);
      const next = await rowsRun(store, kind, state, { nowMinutes: 180, resource });
      expect(next.read).toEqual(['in/late.csv']);
      expect(tokens(state)).toBe(2);
    }
  );
});

describe('structured file state: reads that fail', () => {
  // Test 5.
  it('keeps a file that fails to read in retry, past the settled point, and reads it once it can', async () => {
    const store = memoryStore(
      's3',
      [0, 1, 2, 3].map((minute) => stored(`in/${minute}.csv`, minute))
    );
    store.failing.add('in/1.csv');
    const state: ExtractorState = { streams: {} };
    const resource = rowsResource({
      replication: compactReplication,
      limits: { max_tracked_files: 1 },
    });

    const first = await rowsRun(store, 's3', state, { nowMinutes: 120, resource });
    expect(first.read).toEqual(['in/0.csv', 'in/2.csv', 'in/3.csv']);
    expect(first.warnings).toEqual([
      expect.stringMatching(/^Skipping s3:\/\/landing\/in\/1\.csv: access denied/),
    ]);
    // The settled point moved past the failed file, which waits in retry.
    expect(saved(state)?.settled).toEqual([at(3), 'in/3.csv']);
    expect(retried(state)).toBe(1);

    const second = await rowsRun(store, 's3', state, { nowMinutes: 180, resource });
    expect(second.read).toEqual([]);
    expect(store.downloads.filter((key) => key === 'in/1.csv')).toHaveLength(2);

    store.failing.delete('in/1.csv');
    const third = await rowsRun(store, 's3', state, { nowMinutes: 240, resource });
    expect(third.read).toEqual(['in/1.csv']);
    expect(saved(state)).not.toHaveProperty('retry');
    expect((await rowsRun(store, 's3', state, { nowMinutes: 300, resource })).read).toEqual([]);
  });

  // Test 6.
  it('leaves oversized files unread until the size limit is raised', async () => {
    const store = memoryStore('s3', [
      stored('in/small.csv', 0),
      stored('in/big.csv', 1, `id\n${'x'.repeat(200)}\n`),
    ]);
    const state: ExtractorState = { streams: {} };
    const tight = rowsResource({ limits: { max_file_size_bytes: 50 } });

    const first = await rowsRun(store, 's3', state, { nowMinutes: 120, resource: tight });
    expect(first.read).toEqual(['in/small.csv']);
    expect(first.warnings).toEqual([
      'Skipping s3://landing/in/big.csv: file size exceeds max_file_size_bytes',
    ]);
    expect(saved(state)).not.toHaveProperty('retry');
    await rowsRun(store, 's3', state, { nowMinutes: 180, resource: tight });
    expect(store.downloads).toEqual(['in/small.csv']);

    const raised = await rowsRun(store, 's3', state, { nowMinutes: 240 });
    expect(raised.read).toEqual([`${'x'.repeat(200)}`]);
    expect(saved(state)).not.toHaveProperty('retry');
  });
});

describe('structured file state: SFTP and local folders', () => {
  // Test 9.
  it('reads a file with a two-year-old time, drops deleted files, and warns past max_tracked_files', async () => {
    const store = memoryStore('sftp', [
      stored('in/a.csv', 0),
      stored('in/b.csv', 1),
      stored('in/c.csv', 2),
    ]);
    const state: ExtractorState = { streams: {} };
    const resource = rowsResource({ limits: { max_tracked_files: 2 } });

    const first = await rowsRun(store, 'sftp', state, { nowMinutes: 600, resource });
    expect(first.read).toEqual(['in/a.csv', 'in/b.csv', 'in/c.csv']);
    // Every token is kept, and the run says so.
    expect(tokens(state)).toBe(3);
    expect(saved(state)).not.toHaveProperty('settled');
    expect(first.warnings).toEqual([
      expect.stringMatching(
        /^Resource orders remembers 3 files, more than limits\.max_tracked_files \(2\)/
      ),
    ]);

    // A client can upload a file with any time, such as one kept from two years back.
    store.files.push(stored('in/old.csv', -2 * 365 * 24 * 60));
    const second = await rowsRun(store, 'sftp', state, { nowMinutes: 660, resource });
    expect(second.read).toEqual(['in/old.csv']);
    expect(tokens(state)).toBe(4);

    store.files.splice(0, 3);
    const third = await rowsRun(store, 'sftp', state, { nowMinutes: 720, resource });
    expect(third.read).toEqual([]);
    expect(third.warnings).toEqual([]);
    expect(tokens(state)).toBe(1);
  });
});

describe('structured file state: source.path edits', () => {
  // Test 10.
  it('reads each newly matched file once after widening a compacted path', async () => {
    const store = memoryStore('s3', [
      ...[1, 2, 3, 4, 5, 6].map((minute) => stored(`in/a/${minute}.csv`, minute)),
      ...[1, 2, 3, 4, 5].map((minute) => stored(`in/b/${minute}.csv`, minute - 100)),
    ]);
    const state: ExtractorState = { streams: {} };
    const narrow = rowsResource({
      path: 'in/a/*.csv',
      replication: compactReplication,
      limits: { max_tracked_files: 2 },
    });
    const tight = rowsResource({
      path: 'in/*/*.csv',
      replication: compactReplication,
      limits: { max_tracked_files: 2, max_files_per_run: 2 },
    });

    const first = await rowsRun(store, 's3', state, { nowMinutes: 200, resource: narrow });
    expect(first.read).toHaveLength(6);
    expect(saved(state)?.settled).toEqual([at(5), 'in/a/5.csv']);

    await expect(rowsRun(store, 's3', state, { nowMinutes: 260, resource: tight })).rejects.toThrow(
      'needs more retry tokens for files before its settled point'
    );
    expect(store.downloads).toHaveLength(6);
    expect(saved(state)?.path).toBe('in/a/*.csv');

    const wide = rowsResource({
      path: 'in/*/*.csv',
      replication: compactReplication,
      limits: { max_tracked_files: 3, max_files_per_run: 2 },
    });
    const reads: string[] = [];
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const result = await rowsRun(store, 's3', state, {
        nowMinutes: 260 + attempt * 60,
        resource: wide,
      });
      reads.push(...result.read);
      expect(saved(state)?.path).toBe('in/*/*.csv');
    }
    // Every newly matched file once, oldest first; no file of the old path again.
    expect(reads).toEqual([1, 2, 3, 4, 5].map((minute) => `in/b/${minute}.csv`));
    expect(saved(state)).not.toHaveProperty('retry');
  });

  it('uses the GCS directory-boundary rule when widening a compacted path', async () => {
    const narrowPath = 'in/part**/records.csv';
    const store = memoryStore('gcs', [
      stored('in/partrecords.csv', 0),
      stored('in/part-a/records.csv', 1),
      stored('in/part-b/records.csv', 2),
    ]);
    const list = store.client.list;
    store.client.list = (options) =>
      list({
        ...options,
        // GCS requires a slash when **/ follows a literal part of a name.
        path: options.path === narrowPath ? 'in/part*/records.csv' : options.path,
      });
    const state: ExtractorState = { streams: {} };
    const incremental = { replication: compactReplication, limits: { max_tracked_files: 1 } };
    const narrow = rowsResource({ ...incremental, path: narrowPath });
    const wide = rowsResource({ ...incremental, path: 'in/**' });

    const first = await rowsRun(store, 'gcs', state, { nowMinutes: 120, resource: narrow });
    expect(first.read).toEqual(['in/part-a/records.csv', 'in/part-b/records.csv']);
    expect(saved(state)?.settled).toEqual([at(2), 'in/part-b/records.csv']);
    const next = await rowsRun(store, 'gcs', state, { nowMinutes: 180, resource: wide });
    expect(next.read).toEqual(['in/partrecords.csv']);
    expect((await rowsRun(store, 'gcs', state, { nowMinutes: 240, resource: wide })).read).toEqual(
      []
    );
  });
});

describe('structured file state: edits that start over', () => {
  // Test 12.
  it('starts over when the bucket changes', async () => {
    const store = memoryStore('s3', [stored('in/a.csv', 0)]);
    const state: ExtractorState = { streams: {} };
    await rowsRun(store, 's3', state, { nowMinutes: 120 });

    const other = integrationFor('s3', { bucket: 'other' });
    const again = await rowsRun(store, 's3', state, { nowMinutes: 180, integration: other });
    expect(again.read).toEqual(['in/a.csv']);
  });

  it('saves no state per file for a full_refresh Resource', async () => {
    const store = memoryStore('s3', [stored('in/a.csv', 0), stored('in/b.csv', 1)]);
    const state: ExtractorState = { streams: {} };
    const resource = rowsResource({ replication: { method: 'full_refresh' } });

    const first = await rowsRun(store, 's3', state, { nowMinutes: 120, resource });
    expect(first.read).toEqual(['in/a.csv', 'in/b.csv']);
    expect(Object.keys(saved(state) ?? {}).sort()).toEqual(['last_run_at', 'record_count']);
    expect((await rowsRun(store, 's3', state, { nowMinutes: 180, resource })).read).toHaveLength(2);
  });
});

describe('structured file state: GCS', () => {
  // Test 13.
  it('does not read a file again when only its storage class changes', async () => {
    const file = { ...stored('in/a.csv', 0), generation: '17', created: at(0) };
    const store = memoryStore('gcs', [file]);
    const state: ExtractorState = { streams: {} };
    expect((await rowsRun(store, 'gcs', state, { nowMinutes: 120 })).read).toEqual(['in/a.csv']);

    // A lifecycle rule moves the object to colder storage: `updated` and the ETag move, the
    // generation and creation time do not.
    store.files[0] = { ...file, modified: at(90), etag: 'moved' };
    expect((await rowsRun(store, 'gcs', state, { nowMinutes: 180 })).read).toEqual([]);

    // A new generation is new content.
    store.files[0] = { ...file, generation: '18', created: at(150), modified: at(150) };
    expect((await rowsRun(store, 'gcs', state, { nowMinutes: 240 })).read).toEqual(['in/a.csv']);
  });
});

describe('document file state: upgrade', () => {
  const documentResource = (): FileResourceSpec =>
    ({
      spec_version: '1',
      type: 'resource',
      name: 'docs',
      description: '',
      input: {},
      source: {
        kind: 'document',
        path: 'docs/*.md',
        parse: { formats: ['md'], on_error: 'record' },
        chunk: { max_tokens: 200, overlap_tokens: 20, tokenizer: 'cl100k_base' },
        permissions: { capture: false, enforcement: { enabled: false } },
      },
      replication: { method: 'incremental_append', cursor: { field: 'last_modified' } },
      limits: { max_tracked_files: 1 },
      extract: {},
      output: { document_id: { type: 'string' } },
    }) as unknown as FileResourceSpec;

  // Test 8, document state with document_version_id.
  it('reads a document state with document_version_id once, then saves version 2', async () => {
    const a = stored('docs/a.md', 0, '# A\n\nfirst.\n');
    const store = memoryStore('s3', [a, stored('docs/b.md', 1, '# B\n\nsecond.\n')]);
    const state: ExtractorState = {
      streams: {
        'landing/docs': {
          last_run_at: at(-60),
          record_count: 3,
          files: {
            's3://landing/docs/a.md': {
              last_modified: a.modified,
              etag: a.etag,
              size: Buffer.byteLength(a.body),
              document_version_id: 'a'.repeat(64),
            },
          },
        },
      },
    };
    vi.mocked(createFileStorageClient).mockResolvedValueOnce(store.client);
    const stdout = new FakeWritable();
    await extractDocumentResource({
      integration: integrationFor('s3'),
      resource: documentResource(),
      integrationName: 'landing',
      emitter: new Emitter('stdout', 'output', { stdoutStream: stdout }),
      logger: new ControlLogger({ stream: new FakeWritable() }),
      state,
      stateStore: memoryStateStore(state),
      advanceState: true,
      startedAt: Date.now(),
      nowMs: () => msAt(120),
    });

    expect(store.downloads).toEqual(['docs/b.md']);
    const stream = state.streams['landing/docs'];
    expect(stream).toMatchObject({ file_state: 2, path: 'docs/*.md' });
    expect(stream).not.toHaveProperty('files');
    expect(stream).not.toHaveProperty('settled');
    expect(JSON.stringify(stream)).not.toContain('document_version_id');
    expect(tokens(state, 'landing/docs')).toBe(2);
  });
});
