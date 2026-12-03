import * as fs from 'node:fs/promises';
import { Readable, Writable } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';

import { runFileLoader } from '../../../src/commands/run.js';

import type { FileDestConfig } from '../../../src/schemas/config.js';

const config = {
  dest: 'local',
  format: 'parquet',
  outputDir: '/unused',
  bufferSize: 2,
  logFormat: 'text',
} as const satisfies FileDestConfig;

const schema = {
  _v: 1,
  type: 'SCHEMA',
  stream: 'items',
  schema: { columns: [{ name: 'id', type: 'integer' }] },
  key_properties: [],
  load_strategy: 'append',
};
const record = (id: number) => ({
  _v: 1,
  type: 'RECORD',
  stream: 'items',
  record: { id },
  time_extracted: '2026-11-30T00:00:00Z',
});
const state = { _v: 1, type: 'STATE', stream: 'items', value: { record_count: 3 } };

/** A destination write that waits until the test lets it end. */
interface Write {
  destinationPath: string;
  ids: number[];
  release(): void;
  fail(error: Error): void;
}

/**
 * Runs the file loader on input that the test sends one line at a time. Each destination write
 * waits for the test; `input.readableLength` is how many sent lines the loader has not taken.
 */
function startLoader() {
  const input = new Readable({ objectMode: true, highWaterMark: 1, read() {} });
  const send = (...messages: object[]): void => {
    for (const message of messages) input.push(`${JSON.stringify(message)}\n`);
  };
  const events: string[] = [];
  const writes: Write[] = [];
  const idsByFile = new Map<string, number[]>();

  const run = runFileLoader(config, {
    createDuckDbWriter: async () => ({
      async convertFile({ sourcePath, outputPath }) {
        const lines = (await fs.readFile(sourcePath, 'utf8')).trim().split('\n');
        idsByFile.set(
          outputPath,
          lines.map((line) => (JSON.parse(line) as { id: number }).id)
        );
        await fs.writeFile(outputPath, 'converted');
      },
      async close() {},
    }),
    createDestination: () => ({
      publish(localPath, destinationPath) {
        return new Promise<string>((resolve, reject) => {
          writes.push({
            destinationPath,
            ids: idsByFile.get(localPath) ?? [],
            release: () => {
              events.push(`wrote ${destinationPath}`);
              resolve(`mem://${destinationPath}`);
            },
            fail: reject,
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
      write(_chunk, _encoding, callback) {
        callback();
      },
    }),
  });
  return { input, send, run, events, writes };
}

/** Gives a loader that would wrongly read on, or forward a STATE, the time to do it. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 25));

describe('runFileLoader: writing a file while reading on', () => {
  it('reads the next records while a file is written', async () => {
    const { input, send, run, writes } = startLoader();
    send(schema, record(1), record(2));
    await vi.waitFor(() => expect(writes).toHaveLength(1));

    send(record(3));
    await vi.waitFor(() => expect(input.readableLength).toBe(0));
    expect(writes).toHaveLength(1);

    writes[0]!.release();
    input.push(null);
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    writes[1]!.release();
    const result = await run;

    expect(writes.map(({ destinationPath, ids }) => ({ destinationPath, ids }))).toEqual([
      { destinationPath: 'items/items-0.parquet', ids: [1, 2] },
      { destinationPath: 'items/items-1.parquet', ids: [3] },
    ]);
    expect(result.publishedFiles.map((file) => file.destinationPath)).toEqual([
      'items/items-0.parquet',
      'items/items-1.parquet',
    ]);
  });

  it('holds at most one more buffer while a file is written', async () => {
    const { input, send, run, writes } = startLoader();
    send(schema, record(1), record(2));
    await vi.waitFor(() => expect(writes).toHaveLength(1));

    // Records 3 and 4 fill the next buffer; record 5 must wait until the first file is written.
    send(record(3), record(4), record(5));
    await vi.waitFor(() => expect(input.readableLength).toBe(1));
    await settle();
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
    send(schema, record(1), record(2));
    await vi.waitFor(() => expect(writes).toHaveLength(1));

    send(record(3), state);
    await vi.waitFor(() => expect(input.readableLength).toBe(0));
    await settle();
    expect(events).toEqual([]);

    writes[0]!.release();
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    await settle();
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

  it('fails with the write error while the sender keeps the stream open', async () => {
    const { input, send, run, events, writes } = startLoader();
    send(schema, record(1), record(2));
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
});
