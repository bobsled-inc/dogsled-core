/**
 * In-memory file stores and a loader stand-in for file Resource tests. A store lists its files in
 * key order, as S3 and GCS do, and counts each download, so a test can tell which files a run read.
 */

import { readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { vi } from 'vitest';

import { globToRegExp } from '../../src/runtime/clients/path-glob.js';
import { FakeWritable } from './fixtures.js';

import type { FileStorageClient, ListedFile } from '../../src/framework/core/index.js';
import type { StateStore } from '../../src/runtime/state.js';
import type { ExtractorState, IntegrationSpec } from '../../src/types/index.js';

/** A time this many minutes after noon UTC on 2026-11-19; negative minutes go back. */
export const at = (minutes: number): string =>
  new Date(Date.UTC(2026, 10, 19, 12, minutes)).toISOString();

export const msAt = (minutes: number): number => Date.parse(at(minutes));

export interface StoredFile {
  key: string;
  body: string;
  /** S3 `LastModified`, GCS `updated`, or the SFTP and local `mtime`. */
  modified: string;
  /** GCS only: `timeCreated` and `generation`. */
  created?: string;
  generation?: string;
  etag?: string;
  /** The size the listing reports; the body's length unless set. */
  listedSize?: number | null;
}

export const stored = (key: string, minutes: number, body = `id\n${key}\n`): StoredFile => ({
  key,
  body,
  modified: at(minutes),
  etag: `etag-${key}-${body.length}-${minutes}`,
});

export type StoreKind = 's3' | 'gcs' | 'sftp' | 'local';

export interface MemoryStore {
  files: StoredFile[];
  client: FileStorageClient;
  /** Keys downloaded, in order, across every run. */
  downloads: string[];
  /** Keys whose download fails until they are removed from this set. */
  failing: Set<string>;
}

export function memoryStore(kind: StoreKind, files: StoredFile[] = []): MemoryStore {
  const downloads: string[] = [];
  const failing = new Set<string>();
  const uriOf = (key: string): string =>
    kind === 'sftp'
      ? `sftp://sftp.example.com/${key}`
      : kind === 'local'
        ? `file:///data/${key}`
        : `${kind === 's3' ? 's3' : 'gs'}://landing/${key}`;
  const listed = (file: StoredFile): ListedFile => ({
    path: file.key,
    uri: uriOf(file.key),
    last_modified: file.modified,
    ...(kind === 'gcs'
      ? { created: file.created ?? file.modified, generation: file.generation ?? '1' }
      : {}),
    etag: file.etag,
    size: file.listedSize === null ? undefined : (file.listedSize ?? Buffer.byteLength(file.body)),
  });
  const client: FileStorageClient = {
    async *list({ path }) {
      const matcher = globToRegExp(path, 'memory');
      const sorted = [...files].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      for (const file of sorted) if (matcher.test(file.key)) yield listed(file);
    },
    async download(file, target) {
      downloads.push(file.path);
      if (failing.has(file.path)) throw new Error(`access denied: ${file.path}`);
      const found = files.find((candidate) => candidate.key === file.path);
      if (!found) throw new Error(`no such key: ${file.path}`);
      await writeFile(target, found.body);
      return { file, path: target, bytes_downloaded: Buffer.byteLength(found.body) };
    },
    async close() {},
  };
  return { files, client, downloads, failing };
}

export function integrationFor(
  kind: StoreKind,
  connection: Record<string, unknown> = {}
): IntegrationSpec {
  return {
    spec_version: '1',
    type: 'integration',
    name: 'landing',
    source_type: kind,
    connection:
      kind === 'sftp'
        ? { host: 'sftp.example.com', base_directory: '/drop', ...connection }
        : kind === 'local'
          ? { base_directory: '/data', ...connection }
          : { bucket: 'landing', ...connection },
    auth: { type: 'none' },
  } as unknown as IntegrationSpec;
}

/** A state store that keeps what a run saves in `state`, as the extractor's file store does. */
export function memoryStateStore(state: ExtractorState): StateStore & { saves: number } {
  const store = {
    saves: 0,
    load: vi.fn(async () => state),
    save: vi.fn(async (next: ExtractorState) => {
      store.saves += 1;
      state.streams = JSON.parse(JSON.stringify(next.streams)) as ExtractorState['streams'];
    }),
  };
  return store;
}

/**
 * Stands in for the loader of a copy: reads each FILE's temp file, then deletes it, as the
 * loader does once its write is done.
 */
export class LoaderStandIn extends FakeWritable {
  readonly copied: string[] = [];
  private readonly pending: Promise<void>[] = [];

  override write(chunk: string): boolean {
    super.write(chunk);
    if (chunk.trim() === '') return true;
    const message = JSON.parse(chunk) as Record<string, unknown>;
    if (message['type'] === 'FILE') this.pending.push(this.consume(message));
    return true;
  }

  async settled(): Promise<void> {
    await Promise.all(this.pending);
  }

  private async consume(message: Record<string, unknown>): Promise<void> {
    const file = fileURLToPath(message['uri'] as string);
    await readFile(file);
    this.copied.push(message['source_key'] as string);
    await rm(file, { force: true });
  }
}

/** Lines a ControlLogger wrote, parsed. */
export function controlLines(stream: FakeWritable): Array<Record<string, unknown>> {
  return stream.chunks
    .flatMap((chunk) => chunk.split('\n'))
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

export const warningsIn = (stream: FakeWritable): string[] =>
  controlLines(stream)
    .filter((line) => line['type'] === 'LOG' && line['level'] === 'warn')
    .map((line) => String(line['message']));
