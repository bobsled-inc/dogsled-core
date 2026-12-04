import { AsyncLocalStorage } from 'node:async_hooks';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Writable } from 'node:stream';

import { PROTOCOL_VERSION } from '@bobsled-inc/protocol';

import type {
  BatchEncoding,
  BatchMessage,
  FileMessage,
  RecordMessage,
  ReplaceMessage,
  SchemaBehavior,
  StateMessage,
  SchemaMessage,
} from '../types/index.js';
import { buildSchemaMessage, type SchemaResourceLike } from './schema-message.js';

export type OutputMode = 'stdout' | 'file';

/** How long a stream's messages waited for the reader, counting time when several waited once. */
interface StreamWait {
  /** Waited time that no METRIC reported yet. */
  ms: number;
  /** When the last waiting message counted was written. */
  countedUntil: number;
}

export interface EmitterOptions {
  stdoutStream?: Writable;
  createWriteStream?: (filePath: string) => Writable;
  defaultSchemaBehavior?: SchemaBehavior;
}

export class Emitter {
  private readonly mode: OutputMode;
  private readonly outputDir: string;
  private readonly stdoutStream: Writable;
  private readonly createWriteStream: (filePath: string) => Writable;
  private readonly defaultSchemaBehavior: SchemaBehavior | undefined;
  private readonly fileHandles = new Map<string, Writable>();
  private readonly writeChains = new Map<string, Promise<void>>();
  /** Per channel, the writes that began and ended a wait for 'drain', in order. */
  private readonly drains = new Map<string, { begun: number; ended: number }>();
  /** The waits of each stream, outside `withOwnOutputWait`. */
  private readonly outputWaits = new Map<string, StreamWait>();
  /** The waits of each stream inside one `withOwnOutputWait` call. */
  private readonly outputWaitScope = new AsyncLocalStorage<Map<string, StreamWait>>();
  private outputDirCreated = false;

  constructor(mode: OutputMode = 'stdout', outputDir = 'output', options: EmitterOptions = {}) {
    this.mode = mode;
    this.outputDir = outputDir;
    this.stdoutStream = options.stdoutStream ?? process.stdout;
    this.createWriteStream =
      options.createWriteStream ??
      ((filePath: string) => fs.createWriteStream(filePath, { flags: 'a' }));
    this.defaultSchemaBehavior = options.defaultSchemaBehavior;
  }

  /**
   * Emit a SCHEMA message for a stream.
   */
  async emitSchema(
    resource: SchemaResourceLike,
    options?: { fullRefresh?: boolean }
  ): Promise<void> {
    await this.writeMessage(
      resource.name,
      buildSchemaMessage(resource, {
        ...options,
        defaultSchemaBehavior: this.defaultSchemaBehavior,
      })
    );
  }

  /**
   * Emit a RECORD message.
   */
  async emitRecord(
    stream: string,
    record: RecordMessage['record'],
    timeExtracted?: string
  ): Promise<void> {
    const message = {
      _v: PROTOCOL_VERSION,
      type: 'RECORD',
      stream,
      record,
      time_extracted: timeExtracted ?? new Date().toISOString(),
    } satisfies RecordMessage;

    await this.writeMessage(stream, message);
  }

  /**
   * Emit a REPLACE message: the loader deletes the stream's rows whose `key` equals one of
   * `values` before it writes the rows that follow for them.
   */
  async emitReplace(stream: string, key: string, values: string[]): Promise<void> {
    const message = {
      _v: PROTOCOL_VERSION,
      type: 'REPLACE',
      stream,
      key,
      values,
    } satisfies ReplaceMessage;

    await this.writeMessage(stream, message);
  }

  /**
   * Emit a FILE message: the loader writes the temp file at `uri` to `relativeKey` under the
   * stream's folder at its destination, then deletes the temp file.
   */
  async emitFile(
    stream: string,
    uri: string,
    relativeKey: string,
    size: number,
    source: { key?: string; modified?: string } = {}
  ): Promise<void> {
    const message = {
      _v: PROTOCOL_VERSION,
      type: 'FILE',
      stream,
      uri,
      relative_key: relativeKey,
      size,
      ...(source.key === undefined ? {} : { source_key: source.key }),
      ...(source.modified === undefined ? {} : { modified: source.modified }),
    } satisfies FileMessage;

    await this.writeMessage(stream, message);
  }

  /**
   * Whether another process may be reading what this emitter writes. A copy needs a reader: it
   * waits for it to delete each temp file. Nothing reads output that goes to a file, a terminal
   * or a device, so those are refused. Anything else, such as a pipe or a socket, is allowed.
   */
  get writesToPipe(): boolean {
    if (this.mode !== 'stdout') return false;
    const fd = (this.stdoutStream as { fd?: unknown }).fd;
    if (typeof fd !== 'number') return true; // not a file descriptor, such as a stream in a test
    try {
      const info = fs.fstatSync(fd);
      return !(info.isFile() || info.isCharacterDevice());
    } catch {
      return true; // cannot tell, so do not refuse
    }
  }

  /**
   * Write an empty line, which readers skip. A run that is only waiting for its reader calls this
   * so that a reader that has gone makes a write fail, as it would for any message.
   */
  async ping(): Promise<void> {
    if (this.mode === 'stdout') await this.enqueueWrite('__stdout__', this.stdoutStream, '\n');
  }

  /**
   * The `output_wait_ms` METRIC field: how long the stream's messages waited for the reader, such
   * as a loader that is writing a file, to take earlier output. A message waited from when it was
   * queued until it was written if its write, or one queued before it, had to wait for 'drain'.
   * Time when several messages waited, such as those of `for_each` iterations, counts once. It
   * counts from the last `startOutputWait` for the stream. Each wait is reported once, and never as
   * more than `durationMs`, the stream's `duration_ms`, which includes it.
   */
  takeOutputWait(stream: string, durationMs: number): { output_wait_ms?: number } {
    const wait = this.currentOutputWaits().get(stream);
    const waitedMs = Math.min(Math.round(wait?.ms ?? 0), durationMs);
    if (wait) wait.ms = 0;
    return waitedMs > 0 ? { output_wait_ms: waitedMs } : {};
  }

  /**
   * Starts the stream's wait where its `duration_ms` starts: it drops what the stream waited so far
   * and counts only the time from now. A wait before the duration, such as a slow SCHEMA write,
   * would otherwise move extraction time into `output_wait_ms`.
   */
  startOutputWait(stream: string): void {
    this.currentOutputWaits().set(stream, { ms: 0, countedUntil: performance.now() });
  }

  /**
   * Runs `work` with waits of its own: `takeOutputWait` inside it reports only what the messages
   * written inside it waited. The input-matrix cells of a Resource run at once and each send a
   * METRIC with its own `duration_ms`, so each must report its own wait.
   */
  withOwnOutputWait<T>(work: () => Promise<T>): Promise<T> {
    return this.outputWaitScope.run(new Map(), work);
  }

  /**
   * Emit a BATCH message referencing finalized batch files.
   */
  async emitBatch(stream: string, encoding: BatchEncoding, manifest: string[]): Promise<void> {
    const message = {
      _v: PROTOCOL_VERSION,
      type: 'BATCH',
      stream,
      encoding,
      manifest,
    } satisfies BatchMessage;

    await this.writeMessage(stream, message);
  }

  /**
   * Emit a STATE message with bookmark info. `partition` is set when this
   * stream is being extracted as one iteration of a `for_each` loop — it
   * scopes the bookmark slot without changing the destination table identity.
   */
  async emitState(stream: string, value: StateMessage['value'], partition?: string): Promise<void> {
    const message = {
      _v: PROTOCOL_VERSION,
      type: 'STATE',
      stream,
      ...(partition !== undefined ? { partition } : {}),
      value,
    } satisfies StateMessage;

    await this.writeMessage(stream, message);
  }

  async close(): Promise<void> {
    await Promise.all(this.writeChains.values());
    await Promise.all(
      [...this.fileHandles.values()].map(
        (handle) => new Promise<void>((resolve) => handle.end(resolve))
      )
    );
    this.fileHandles.clear();
    this.writeChains.clear();
  }

  private async writeMessage(
    stream: string,
    message:
      SchemaMessage | RecordMessage | StateMessage | BatchMessage | ReplaceMessage | FileMessage
  ): Promise<void> {
    const line = JSON.stringify(message) + '\n';

    if (this.mode === 'file') {
      const handle = this.getFileHandle(stream);
      await this.enqueueWrite(stream, handle, line, stream);
    } else {
      await this.enqueueWrite('__stdout__', this.stdoutStream, line, stream);
    }
  }

  private getFileHandle(stream: string): Writable {
    let handle = this.fileHandles.get(stream);
    if (!handle) {
      if (!this.outputDirCreated) {
        fs.mkdirSync(this.outputDir, { recursive: true });
        this.outputDirCreated = true;
      }
      const filePath = path.join(this.outputDir, `${stream}.jsonl`);
      const resolved = path.resolve(filePath);
      if (!resolved.startsWith(path.resolve(this.outputDir) + path.sep)) {
        throw new Error(`Invalid stream name: path traversal detected in "${stream}"`);
      }
      handle = this.createWriteStream(filePath);
      this.fileHandles.set(stream, handle);
    }
    return handle;
  }

  private currentOutputWaits(): Map<string, StreamWait> {
    return this.outputWaitScope.getStore() ?? this.outputWaits;
  }

  /**
   * Counts the part of a message's wait, from `queuedAt` until now, that the stream's earlier
   * waiting messages did not cover. A stream's messages are queued and written in order, so the
   * counted time is the union of their waits.
   */
  private countOutputWait(waits: Map<string, StreamWait>, stream: string, queuedAt: number): void {
    const now = performance.now();
    let wait = waits.get(stream);
    if (!wait) {
      wait = { ms: 0, countedUntil: queuedAt };
      waits.set(stream, wait);
    }
    wait.ms += Math.max(0, now - Math.max(queuedAt, wait.countedUntil));
    wait.countedUntil = now;
  }

  private drainsOf(channel: string): { begun: number; ended: number } {
    let drains = this.drains.get(channel);
    if (!drains) {
      drains = { begun: 0, ended: 0 };
      this.drains.set(channel, drains);
    }
    return drains;
  }

  private async enqueueWrite(
    channel: string,
    stream: Writable,
    line: string,
    messageStream?: string
  ): Promise<void> {
    const drains = this.drainsOf(channel);
    // Writes run in the order they were queued, so this one waited if a wait for 'drain' was
    // still going on when it was queued, or began before it was written.
    const endedBefore = drains.ended;
    const queuedAt = performance.now();
    const waits = this.currentOutputWaits();
    const next = (this.writeChains.get(channel) ?? Promise.resolve())
      .catch(() => undefined)
      .then(async () => {
        if (stream.write(line)) {
          return;
        }

        drains.begun += 1;
        await new Promise<void>((resolve, reject) => {
          const onDrain = () => {
            stream.removeListener('error', onError);
            resolve();
          };
          const onError = (err: Error) => {
            stream.removeListener('drain', onDrain);
            reject(err);
          };
          stream.once('drain', onDrain);
          stream.once('error', onError);
        }).finally(() => {
          drains.ended += 1;
        });
      });

    this.writeChains.set(channel, next);
    await next;
    if (messageStream !== undefined && drains.begun > endedBefore) {
      this.countOutputWait(waits, messageStream, queuedAt);
    }
  }
}
