import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runFileLoader } from '../../../src/commands/run.js';

import type { FileDestConfig } from '../../../src/schemas/config.js';

const config = {
  dest: 'local',
  format: 'parquet',
  outputDir: '/unused',
  bufferSize: 2,
  logFormat: 'text',
} as const satisfies FileDestConfig;

const schema = (stream = 'items', columns = [{ name: 'id', type: 'integer' }]) => ({
  _v: 1,
  type: 'SCHEMA',
  stream,
  schema: { columns },
  key_properties: [],
  load_strategy: 'append',
});
const record = (id: number, stream = 'items') => ({
  _v: 1,
  type: 'RECORD',
  stream,
  record: { id },
  time_extracted: '2026-11-30T00:00:00Z',
});
const state = { _v: 1, type: 'STATE', stream: 'items', value: { record_count: 3 } };

/** A file conversion, with the publishes that had not ended when it started. */
interface Convert {
  ids: number[];
  columns: string[];
  pending: number;
}

/** A destination write that waits until the test lets it end. */
interface Write extends Convert {
  destinationPath: string;
  copy: boolean;
  release(): void;
  fail(error: unknown): void;
}

/**
 * Runs the file loader on input that the test sends one line at a time. Each destination write
 * waits for the test; `input.readableLength` is how many sent lines the loader has not taken.
 * A conversion records itself before its first await, so a check right after the loader takes a
 * line shows whether that line started one.
 */
function startLoader(options: { conversionError?: Error; logFormat?: 'text' | 'json' } = {}) {
  const input = new Readable({ objectMode: true, highWaterMark: 1, read() {} });
  const send = (...messages: object[]): void => {
    for (const message of messages) input.push(`${JSON.stringify(message)}\n`);
  };
  const events: string[] = [];
  const converts: Convert[] = [];
  const writes: Write[] = [];
  const converted = new Map<string, Convert>();
  const logs: string[] = [];
  let unsettled = 0;

  const loaderConfig = { ...config, logFormat: options.logFormat ?? config.logFormat };
  const run = runFileLoader(loaderConfig, {
    createDuckDbWriter: async () => ({
      async convertFile({ sourcePath, outputPath, columns = [] }) {
        const convert: Convert = {
          ids: [],
          columns: columns.map((column) => column.name),
          pending: unsettled,
        };
        converts.push(convert);
        if (options.conversionError) throw options.conversionError;
        const lines = (await fs.readFile(sourcePath, 'utf8')).trim().split('\n');
        convert.ids = lines.map((line) => (JSON.parse(line) as { id: number }).id);
        converted.set(outputPath, convert);
        await fs.writeFile(outputPath, 'converted');
      },
      async close() {},
    }),
    createDestination: () => ({
      publish(localPath, destinationPath, publishOptions) {
        const pending = unsettled;
        unsettled += 1;
        return new Promise<string>((resolve, reject) => {
          writes.push({
            ids: converted.get(localPath)?.ids ?? [],
            columns: converted.get(localPath)?.columns ?? [],
            pending,
            destinationPath,
            copy: publishOptions?.copy === true,
            release: () => {
              unsettled -= 1;
              events.push(`wrote ${destinationPath}`);
              resolve(`mem://${destinationPath}`);
            },
            fail: (error) => {
              unsettled -= 1;
              reject(error);
            },
          });
        });
      },
    }),
    input,
    stdout: new Writable({
      write(chunk: Buffer, _encoding, callback) {
        events.push(`forwarded ${(JSON.parse(chunk.toString()) as { type: string }).type}`);
        callback();
      },
    }),
    stderr: new Writable({
      write(chunk: Buffer, _encoding, callback) {
        logs.push(chunk.toString());
        callback();
      },
    }),
  });
  return { input, send, run, events, converts, writes, logs };
}

const files = (writes: Write[]) =>
  writes.map(({ destinationPath, ids, pending }) => ({ destinationPath, ids, pending }));

describe('runFileLoader: writing a file while reading on', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'file-loader-writes-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('reads the next records while a file is written', async () => {
    const { input, send, run, writes } = startLoader();
    send(schema(), record(1), record(2));
    await vi.waitFor(() => expect(writes).toHaveLength(1));

    send(record(3));
    await vi.waitFor(() => expect(input.readableLength).toBe(0));
    expect(writes).toHaveLength(1);

    writes[0]!.release();
    input.push(null);
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    writes[1]!.release();
    const result = await run;

    expect(files(writes)).toEqual([
      { destinationPath: 'items/items-0.parquet', ids: [1, 2], pending: 0 },
      { destinationPath: 'items/items-1.parquet', ids: [3], pending: 0 },
    ]);
    expect(result.publishedFiles.map((file) => file.destinationPath)).toEqual([
      'items/items-0.parquet',
      'items/items-1.parquet',
    ]);
  });

  it('holds at most one more buffer while a file is written', async () => {
    const { input, send, run, writes } = startLoader();
    send(schema(), record(1), record(2));
    await vi.waitFor(() => expect(writes).toHaveLength(1));

    // Records 3 and 4 fill the next buffer; record 5 must wait until the first file is written.
    send(record(3), record(4), record(5));
    await vi.waitFor(() => expect(input.readableLength).toBe(1));
    // The loader waits inside its own write, which the test cannot observe, so give a loader
    // that wrongly reads on the time to take record 5.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(input.readableLength).toBe(1);
    expect(writes).toHaveLength(1);

    writes[0]!.release();
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    await vi.waitFor(() => expect(input.readableLength).toBe(0));
    writes[1]!.release();
    input.push(null);
    await vi.waitFor(() => expect(writes).toHaveLength(3));
    writes[2]!.release();
    await run;

    expect(writes.map(({ ids }) => ids)).toEqual([[1, 2], [3, 4], [5]]);
  });

  it('forwards a STATE only after the file in flight and the rest of its records are written', async () => {
    const { input, send, run, events, writes } = startLoader();
    send(schema(), record(1), record(2));
    await vi.waitFor(() => expect(writes).toHaveLength(1));

    send(record(3), state);
    await vi.waitFor(() => expect(input.readableLength).toBe(0));
    expect(events).toEqual([]);

    // The STATE would be forwarded as soon as the second file started, before its write.
    writes[0]!.release();
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    expect(events).toEqual(['wrote items/items-0.parquet']);

    writes[1]!.release();
    await vi.waitFor(() => expect(events).toHaveLength(3));
    input.push(null);
    const result = await run;

    expect(events).toEqual([
      'wrote items/items-0.parquet',
      'wrote items/items-1.parquet',
      'forwarded STATE',
    ]);
    expect(writes.map(({ ids }) => ids)).toEqual([[1, 2], [3]]);
    expect(result.statesForwarded).toBe(1);
  });

  it('does not wait for the file in flight at a SCHEMA for a stream with nothing buffered', async () => {
    const { input, send, run, writes } = startLoader();
    send(schema('items'), schema('other'), record(1, 'other'), record(2, 'other'));
    await vi.waitFor(() => expect(writes).toHaveLength(1));

    send(schema('other'), record(1));
    await vi.waitFor(() => expect(input.readableLength).toBe(0));

    writes[0]!.release();
    input.push(null);
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    writes[1]!.release();
    await run;

    expect(files(writes)).toEqual([
      { destinationPath: 'other/other-0.parquet', ids: [1, 2], pending: 0 },
      { destinationPath: 'items/items-0.parquet', ids: [1], pending: 0 },
    ]);
  });

  it('writes the records before a SCHEMA with the columns they had', async () => {
    const { input, send, run, writes } = startLoader();
    send(schema(), record(1), record(2));
    await vi.waitFor(() => expect(writes).toHaveLength(1));

    send(
      record(3),
      schema('items', [
        { name: 'id', type: 'integer' },
        { name: 'name', type: 'string' },
      ])
    );
    await vi.waitFor(() => expect(input.readableLength).toBe(0));
    writes[0]!.release();
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    writes[1]!.release();
    send(record(4));
    input.push(null);
    await vi.waitFor(() => expect(writes).toHaveLength(3));
    writes[2]!.release();
    await run;

    expect(writes.map(({ ids, columns }) => ({ ids, columns }))).toEqual([
      { ids: [1, 2], columns: ['id'] },
      { ids: [3], columns: ['id'] },
      { ids: [4], columns: ['id', 'name'] },
    ]);
  });

  it('numbers and lists the files of two alternating streams in order', async () => {
    const { input, send, run, writes } = startLoader();
    send(schema('items'), schema('other'));
    for (const id of [1, 2, 3, 4]) send(record(id), record(id, 'other'));
    input.push(null);

    for (let index = 0; index < 4; index++) {
      await vi.waitFor(() => expect(writes).toHaveLength(index + 1));
      writes[index]!.release();
    }
    const result = await run;

    expect(files(writes)).toEqual([
      { destinationPath: 'items/items-0.parquet', ids: [1, 2], pending: 0 },
      { destinationPath: 'other/other-0.parquet', ids: [1, 2], pending: 0 },
      { destinationPath: 'items/items-1.parquet', ids: [3, 4], pending: 0 },
      { destinationPath: 'other/other-1.parquet', ids: [3, 4], pending: 0 },
    ]);
    expect(result.publishedFiles.map((file) => file.destinationPath)).toEqual(
      writes.map((write) => write.destinationPath)
    );
  });

  it('converts a BATCH after the file in flight, and copies a FILE meanwhile', async () => {
    const copyFolder = await fs.mkdtemp(path.join(tempDir, 'dogsled-copy-'));
    const copied = path.join(copyFolder, 'drop.csv');
    await fs.writeFile(copied, 'id\n7\n');
    const batch = path.join(tempDir, 'batch.jsonl');
    await fs.writeFile(batch, '{"id":10}\n{"id":11}\n');
    const { input, send, run, events, converts, writes } = startLoader();
    send(schema(), record(1), record(2));
    await vi.waitFor(() => expect(writes).toHaveLength(1));

    send({
      _v: 1,
      type: 'FILE',
      stream: 'items',
      uri: pathToFileURL(copied).href,
      relative_key: 'drop.csv',
      size: 5,
    });
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    expect(writes[1]).toMatchObject({ destinationPath: 'items/drop.csv', copy: true });
    writes[1]!.release();

    send({
      _v: 1,
      type: 'BATCH',
      stream: 'items',
      encoding: { format: 'jsonl' },
      manifest: [pathToFileURL(batch).href],
    });
    await vi.waitFor(() => expect(input.readableLength).toBe(0));
    expect(converts).toHaveLength(1);

    writes[0]!.release();
    await vi.waitFor(() => expect(writes).toHaveLength(3));
    writes[2]!.release();
    send(state);
    input.push(null);
    const result = await run;

    expect(files([writes[0]!, writes[2]!])).toEqual([
      { destinationPath: 'items/items-0.parquet', ids: [1, 2], pending: 0 },
      { destinationPath: 'items/items-1.parquet', ids: [10, 11], pending: 0 },
    ]);
    expect(events).toEqual([
      'wrote items/drop.csv',
      'wrote items/items-0.parquet',
      'wrote items/items-1.parquet',
      'forwarded STATE',
    ]);
    expect(result.publishedFiles.map((file) => file.destinationPath)).toEqual([
      'items/drop.csv',
      'items/items-0.parquet',
      'items/items-1.parquet',
    ]);
    await expect(fs.access(copied)).rejects.toThrow();
  });
});

describe('runFileLoader: load time', () => {
  let tempDir: string;
  let now: number;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'file-loader-load-time-'));
    now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  /** The `stream` and `loadMs` that `dogsled pipeline` reads from each log line. */
  const loadTimes = (logs: string[]) =>
    logs
      .map((line) => JSON.parse(line) as { stream?: string; loadMs?: number })
      .filter((line) => line.loadMs !== undefined)
      .map(({ stream, loadMs }) => ({ stream, loadMs }));

  it("reports the time each file is in flight as its stream's load time", async () => {
    const { input, send, run, writes, logs } = startLoader({ logFormat: 'json' });
    send(schema(), record(1), record(2));
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    now += 250;
    writes[0]!.release();

    send(record(3));
    input.push(null);
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    now += 40;
    writes[1]!.release();
    await run;

    expect(loadTimes(logs)).toEqual([
      { stream: 'items', loadMs: 250 },
      { stream: 'items', loadMs: 40 },
    ]);
  });

  it('counts the time that a copy and the file written in the background overlap once', async () => {
    const copyFolder = await fs.mkdtemp(path.join(tempDir, 'dogsled-copy-'));
    const copied = path.join(copyFolder, 'drop.csv');
    await fs.writeFile(copied, 'id\n7\n');
    const { input, send, run, writes, logs } = startLoader({ logFormat: 'json' });
    send(schema(), record(1), record(2));
    await vi.waitFor(() => expect(writes).toHaveLength(1));

    now += 30;
    send({
      _v: 1,
      type: 'FILE',
      stream: 'items',
      uri: pathToFileURL(copied).href,
      relative_key: 'drop.csv',
      size: 5,
    });
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    now += 50;
    writes[1]!.release();
    await vi.waitFor(() => expect(loadTimes(logs)).toHaveLength(1));

    now += 20;
    writes[0]!.release();
    input.push(null);
    await run;

    // The stream had a write in flight for 100 ms; the copy took 50 ms and the file 100 ms.
    expect(loadTimes(logs)).toEqual([
      { stream: 'items', loadMs: 80 },
      { stream: 'items', loadMs: 20 },
    ]);
  });
});

describe('runFileLoader: a failed write while reading on', () => {
  it('fails with the write error while the sender keeps the stream open', async () => {
    const { input, send, run, events, writes } = startLoader();
    send(schema(), record(1), record(2));
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    send(record(3));
    await vi.waitFor(() => expect(input.readableLength).toBe(0));

    const error = new Error('access denied by the bucket');
    writes[0]!.fail(error);

    await expect(run).rejects.toBe(error);
    expect(input.destroyed).toBe(true);
    expect(writes).toHaveLength(1);
    expect(events).toEqual([]);
  });

  it('fails without starting another file when the next buffer is full', async () => {
    const { input, send, run, events, converts, writes } = startLoader();
    send(schema(), record(1), record(2));
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    send(record(3), record(4));
    await vi.waitFor(() => expect(input.readableLength).toBe(0));

    const error = new Error('access denied by the bucket');
    writes[0]!.fail(error);

    await expect(run).rejects.toBe(error);
    expect(converts).toHaveLength(1);
    expect(writes).toHaveLength(1);
    expect(events).toEqual([]);
  });

  it('fails when the last file fails after the input has ended', async () => {
    const { input, send, run, events, writes } = startLoader();
    send(schema(), record(1), record(2));
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    send(record(3));
    input.push(null);
    writes[0]!.release();
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    expect(input.readableEnded).toBe(true);

    const error = new Error('access denied by the bucket');
    writes[1]!.fail(error);

    await expect(run).rejects.toBe(error);
    expect(events).toEqual(['wrote items/items-0.parquet']);
  });

  it('fails with the conversion error', async () => {
    const { input, send, run, events, writes } = startLoader({
      conversionError: new Error('bad row'),
    });
    send(schema(), record(1), record(2));

    await expect(run).rejects.toThrow('Failed to convert stream "items" to parquet: bad row');
    expect(input.destroyed).toBe(true);
    expect(writes).toHaveLength(0);
    expect(events).toEqual([]);
  });

  it('never forwards a STATE that waits behind a failed write', async () => {
    const { input, send, run, events, writes } = startLoader();
    send(schema(), record(1), record(2));
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    send(record(3), state);
    await vi.waitFor(() => expect(input.readableLength).toBe(0));

    const error = new Error('access denied by the bucket');
    writes[0]!.fail(error);

    await expect(run).rejects.toBe(error);
    expect(writes).toHaveLength(1);
    expect(events).toEqual([]);
  });

  it('fails with an Error when a write rejects with something else', async () => {
    const { input, send, run, writes } = startLoader();
    send(schema(), record(1), record(2));
    input.push(null);
    await vi.waitFor(() => expect(writes).toHaveLength(1));

    writes[0]!.fail('access denied by the bucket');

    const error = await run.then(
      () => undefined,
      (reason: unknown) => reason
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('access denied by the bucket');
  });
});
