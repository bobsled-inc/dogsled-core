/**
 * Buffers for staged warehouse loads. Nobody reads a staging table until publish, so a stream
 * can flush in large loads: each record goes straight to a JSONL file on disk, and the file is
 * loaded once it reaches the flush size. Files on disk keep memory flat however large a flush
 * gets, and one cap across all streams keeps hundreds of streams from filling the disk.
 */

import { createWriteStream, type WriteStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { sanitizeStreamName } from '../utils.js';

/** A stream's buffer is loaded once it holds this many bytes. */
export const STAGED_FLUSH_BYTES = 1024 ** 3;
/** All buffers together hold at most this many bytes; the largest is loaded first. */
export const STAGED_BUFFER_CAP_BYTES = 8 * 1024 ** 3;

export interface FlushedBuffer {
  stream: string;
  path: string;
  batchId: number;
}

export class DiskBufferPool {
  private readonly buffers = new Map<string, DiskRecordBuffer>();

  constructor(
    private readonly tempDir: string,
    private readonly flushBytes: number = STAGED_FLUSH_BYTES,
    private readonly capBytes: number = STAGED_BUFFER_CAP_BYTES,
    /** Asked after each record with the bytes it added; throws when the disk is too full. */
    private readonly guard?: (addedBytes: number, bufferedBytes: () => number) => Promise<void>
  ) {}

  get(stream: string): DiskRecordBuffer | undefined {
    return this.buffers.get(stream);
  }

  getOrCreate(stream: string): DiskRecordBuffer {
    let buffer = this.buffers.get(stream);
    if (!buffer) {
      buffer = new DiskRecordBuffer(stream, this.tempDir);
      this.buffers.set(stream, buffer);
    }
    return buffer;
  }

  entries(): IterableIterator<[string, DiskRecordBuffer]> {
    return this.buffers.entries();
  }

  get totalBytes(): number {
    let total = 0;
    for (const buffer of this.buffers.values()) total += buffer.bytes;
    return total;
  }

  /**
   * Add a record to a stream's buffer. Returns the buffers to load now: the stream's own when it
   * reached the flush size, and the largest others while all buffers together pass the cap.
   */
  async add(stream: string, record: Record<string, unknown>): Promise<FlushedBuffer[]> {
    const buffer = this.getOrCreate(stream);
    const before = buffer.bytes;
    await buffer.add(record);
    await this.guard?.(buffer.bytes - before, () => this.totalBytes);
    const flushed: FlushedBuffer[] = [];
    if (buffer.bytes >= this.flushBytes) {
      const done = await buffer.flush();
      if (done) flushed.push({ stream, ...done });
    }
    while (this.totalBytes > this.capBytes) {
      let largest: [string, DiskRecordBuffer] | undefined;
      for (const entry of this.buffers) {
        if (!largest || entry[1].bytes > largest[1].bytes) largest = entry;
      }
      if (!largest || largest[1].bytes === 0) break;
      const done = await largest[1].flush();
      if (done) flushed.push({ stream: largest[0], ...done });
    }
    return flushed;
  }

  async cleanup(): Promise<void> {
    await Promise.allSettled([...this.buffers.values()].map((buffer) => buffer.cleanup()));
  }
}

export class DiskRecordBuffer {
  private readonly safeStream: string;
  private output: WriteStream | undefined;
  private outputPath: string | undefined;
  private fileIndex = 0;
  private batchId = 0;
  private writtenBytes = 0;
  private readonly flushedFiles = new Set<string>();
  private failure: Error | undefined;

  constructor(
    stream: string,
    private readonly tempDir: string
  ) {
    this.safeStream = sanitizeStreamName(stream);
  }

  /** Bytes waiting in the open file. */
  get bytes(): number {
    return this.writtenBytes;
  }

  get lastBatchId(): number {
    return this.batchId;
  }

  async add(record: Record<string, unknown>): Promise<void> {
    if (this.failure) throw this.failure;
    if (!this.output) await this.open();
    const line = `${JSON.stringify(record)}\n`;
    this.writtenBytes += Buffer.byteLength(line);
    if (!this.output!.write(line)) {
      await new Promise<void>((resolve, reject) => {
        const output = this.output!;
        const onDrain = (): void => {
          output.off('error', onError);
          resolve();
        };
        const onError = (error: Error): void => {
          output.off('drain', onDrain);
          reject(error);
        };
        output.once('drain', onDrain);
        output.once('error', onError);
      });
    }
  }

  /** Close the open file and hand it over for loading. */
  async flush(): Promise<{ path: string; batchId: number } | null> {
    if (this.failure) throw this.failure;
    const output = this.output;
    const filePath = this.outputPath;
    if (!output || !filePath || this.writtenBytes === 0) return null;
    await new Promise<void>((resolve, reject) => {
      output.once('error', reject);
      output.end(() => resolve());
    });
    this.output = undefined;
    this.outputPath = undefined;
    this.writtenBytes = 0;
    this.flushedFiles.add(filePath);
    this.batchId += 1;
    return { path: filePath, batchId: this.batchId };
  }

  async cleanup(): Promise<void> {
    // A write still in flight fails once the stream is destroyed; nobody needs that error now.
    this.output?.on('error', () => undefined);
    this.output?.destroy();
    const files = [...this.flushedFiles, ...(this.outputPath ? [this.outputPath] : [])];
    await Promise.allSettled(files.map((file) => fs.rm(file, { force: true })));
    this.flushedFiles.clear();
    this.output = undefined;
    this.outputPath = undefined;
  }

  private async open(): Promise<void> {
    // sanitizeStreamName leaves no slash, and the name ends in -<n>.jsonl, so it stays here.
    const filePath = path.join(this.tempDir, `${this.safeStream}-${this.fileIndex}.jsonl`);
    this.fileIndex += 1;
    await fs.mkdir(this.tempDir, { recursive: true });
    const output = createWriteStream(filePath, { flags: 'wx', mode: 0o600 });
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => reject(error);
      output.once('error', onError);
      output.once('open', () => {
        output.off('error', onError);
        resolve();
      });
    });
    // A failed write surfaces at the next add or flush rather than as an uncaught error.
    output.on('error', (error) => {
      this.failure ??= error;
    });
    this.outputPath = filePath;
    this.output = output;
  }
}
