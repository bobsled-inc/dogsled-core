import type { Readable, Writable } from 'node:stream';

import {
  CommandError,
  EXIT_VALIDATION,
  PROTOCOL_VERSION,
  type EmbeddedFromMetadata,
  type LogMessage,
  type MetricMessage,
  type RecordMessage,
  type SchemaColumn,
  type SchemaMessage,
} from '@bobsled-inc/protocol';

import { outputColumnName } from '../output-column.js';
import { rewriteBatch } from './batch-rewriter.js';
import { assertEmbedResult, type EmbedBatchResult } from './embed-result.js';
import { prepareEmbeddingText, type HostTextRules, type TextTruncation } from './embedding-text.js';
import { readMessages } from './read-messages.js';
import { addRejections, describeRejections } from './rejections.js';
import {
  countsTruncationNow,
  type PendingTruncation,
  type VectorColumns,
} from './vector-columns.js';

import type { BatchMessage, JsonObject } from '@bobsled-inc/protocol';

export type { EmbedBatchResult } from './embed-result.js';

export interface StreamFieldConfig {
  field: string;
  as?: string;
}

export interface EnrichSchemaOptions {
  streamConfigs: Record<string, StreamFieldConfig[]>;
  dimensions: number;
  provider: string;
  model: string;
  /** With vector column instructions, each column's own model and length. */
  vectorColumns?: Pick<VectorColumns, 'column'> &
    Partial<Pick<VectorColumns, 'next' | 'chooseMoves'>>;
}

export interface RunEmbedderOptions {
  input?: Readable;
  output?: Writable;
  errorOutput?: Writable;
  config: {
    streams: Record<string, StreamFieldConfig[]>;
    provider: string;
    model: string;
  };
  dimensions: number;
  batchSize: number;
  /** Set when a host supplies the model. */
  hostText?: HostTextRules;
  embedFn: (texts: string[]) => Promise<EmbedBatchResult>;
  /** Set when the host gives vector column instructions: each column embeds with its own model. */
  vectorColumns?: VectorColumns;
  tmpDir?: string;
  logOptions?: EmbedderLogOptions;
}

export interface EmbedderLogOptions {
  logFormat?: 'json' | 'pretty';
  quiet?: boolean;
  verbose?: boolean;
}

interface PendingRecord {
  message: RecordMessage;
  additions: JsonObject;
}

interface PendingText {
  recordIndex: number;
  outputName: string;
  text: string;
  truncation?: PendingTruncation;
}

interface StreamMetrics {
  embedding_api_calls: number;
  embedding_tokens_processed: number;
  embedding_tokens_truncated: number;
  embedding_duration_ms: number;
  embedding_records_processed: number;
  /** Set only when the provider can refuse single inputs. */
  embedding_inputs_rejected?: number;
  /** Set only with vector column instructions. */
  embedding_characters_sent?: number;
}

function createStreamMetrics(): StreamMetrics {
  return {
    embedding_api_calls: 0,
    embedding_tokens_processed: 0,
    embedding_tokens_truncated: 0,
    embedding_duration_ms: 0,
    embedding_records_processed: 0,
  };
}

/** The batch size now: a run with vector columns can learn its models after it starts. */
function currentBatchSize(options: RunEmbedderOptions): number {
  return options.vectorColumns?.batchSize?.() ?? options.batchSize;
}

function assertRecordFitsBatchSize(batchSize: number, requestCount: number, stream: string): void {
  if (requestCount <= batchSize) {
    return;
  }

  throw new CommandError(
    `Embed batch-size ${batchSize} is too small for stream "${stream}": a single record produced ${requestCount} embedding requests. Increase the batch size or reduce the configured embed fields for that stream.`,
    EXIT_VALIDATION
  );
}

async function writeJsonLine(output: Writable, message: unknown): Promise<void> {
  const line = `${JSON.stringify(message)}\n`;
  if (output.write(line)) {
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const onDrain = (): void => {
      output.removeListener('error', onError);
      resolve();
    };
    const onError = (error: Error): void => {
      output.removeListener('drain', onDrain);
      reject(error);
    };

    output.once('drain', onDrain);
    output.once('error', onError);
  });
}

function getOrCreateMetrics(
  metricsByStream: Map<string, StreamMetrics>,
  stream: string
): StreamMetrics {
  let metrics = metricsByStream.get(stream);
  if (!metrics) {
    metrics = createStreamMetrics();
    metricsByStream.set(stream, metrics);
  }
  return metrics;
}

export function buildWarnLogMessage(message: string): LogMessage {
  return {
    _v: PROTOCOL_VERSION,
    type: 'LOG',
    level: 'warn',
    message,
    time: new Date().toISOString(),
  };
}

export function buildErrorLogMessage(message: string): LogMessage {
  return {
    _v: PROTOCOL_VERSION,
    type: 'LOG',
    level: 'error',
    message,
    time: new Date().toISOString(),
  };
}

function buildDebugLogMessage(message: string): LogMessage {
  return {
    _v: PROTOCOL_VERSION,
    type: 'LOG',
    level: 'debug',
    message,
    time: new Date().toISOString(),
  };
}

function shouldEmitLog(
  message: LogMessage | MetricMessage,
  options: EmbedderLogOptions | undefined
): boolean {
  if ('metrics' in message) {
    return options?.quiet !== true;
  }

  if (message.level === 'error') {
    return true;
  }

  if (message.level === 'debug') {
    return options?.quiet !== true && options?.verbose === true;
  }

  return options?.quiet !== true;
}

function formatPrettyLog(message: LogMessage | MetricMessage): string {
  if ('metrics' in message) {
    const metrics = Object.entries(message.metrics)
      .map(([key, value]) => `${key}=${value}`)
      .join(' ');
    return `[metric] stream=${message.stream} ${metrics}`;
  }

  return `[${message.level}] ${message.message}`;
}

export function writeStructuredLog(
  output: Writable,
  message: LogMessage | MetricMessage,
  options: EmbedderLogOptions = {}
): void {
  if (!shouldEmitLog(message, options)) {
    return;
  }

  const line = options.logFormat === 'pretty' ? formatPrettyLog(message) : JSON.stringify(message);
  output.write(`${line}\n`);
}

export function enrichSchema(message: SchemaMessage, options: EnrichSchemaOptions): SchemaMessage {
  const fields = options.streamConfigs[message.stream];
  if (!fields || fields.length === 0) {
    return message;
  }

  const existingColumns = new Set(message.schema.columns.map((column) => column.name));
  const vectorColumns: SchemaColumn[] = [];
  // Each moving column finishes in a load that is a full refresh, keeps a working column
  // otherwise, or embeds as without a move when the table is keyless.
  options.vectorColumns?.chooseMoves?.({
    stream: message.stream,
    key_properties: message.key_properties,
    load_strategy: message.load_strategy,
    columns: message.schema.columns,
  });

  for (const field of fields) {
    if (!existingColumns.has(field.field)) {
      throw new CommandError(
        `Embed field "${field.field}" not found in stream "${message.stream}". Available: ${[...existingColumns].join(', ')}`,
        EXIT_VALIDATION
      );
    }

    const outputName = outputColumnName(field.field, field.as);
    if (existingColumns.has(outputName)) {
      throw new CommandError(
        `Embed output column "${outputName}" already exists in stream "${message.stream}"`,
        EXIT_VALIDATION
      );
    }

    existingColumns.add(outputName);
    const recorded = options.vectorColumns?.column(message.stream, outputName);
    if (options.vectorColumns && !recorded) {
      throw new CommandError(
        `The vector column plan has no entry for column "${outputName}" of stream "${message.stream}": the run didn't plan to load this stream.`,
        EXIT_VALIDATION
      );
    }
    const embeddedFrom: EmbeddedFromMetadata = {
      column: field.field,
      provider: recorded?.provider ?? options.provider,
      model: recorded?.model ?? options.model,
    };
    vectorColumns.push({
      name: outputName,
      type: 'vector',
      dimension: recorded?.dimensions ?? options.dimensions,
      embedded_from: embeddedFrom,
    });

    // A moving column's working column takes the target model's vectors of the same text.
    const next = options.vectorColumns?.next?.(message.stream, outputName);
    if (!next) continue;
    if (existingColumns.has(next.entry.column)) {
      throw new CommandError(
        `Working column "${next.entry.column}" of a moving vector column already exists in stream "${message.stream}"`,
        EXIT_VALIDATION
      );
    }
    existingColumns.add(next.entry.column);
    vectorColumns.push({
      name: next.entry.column,
      type: 'vector',
      dimension: next.dimensions,
      embedded_from: { column: field.field, provider: next.provider, model: next.model },
    });
  }

  return {
    ...message,
    schema: {
      ...message.schema,
      columns: [...message.schema.columns, ...vectorColumns],
    },
  };
}

export async function runEmbedder(options: RunEmbedderOptions): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const errorOutput = options.errorOutput ?? process.stderr;
  const logOptions = options.logOptions ?? {};
  const { model } = options.config;
  const { vectorColumns } = options;
  const truncationLogKeys = new Set<string>();
  const rejectionsByStream = new Map<string, Map<string, number>>();
  const metricsByStream = new Map<string, StreamMetrics>();
  let activeStream: string | null = null;
  const pendingRecords: PendingRecord[] = [];
  const pendingTexts: PendingText[] = [];

  const flushPending = async (): Promise<void> => {
    if (pendingRecords.length === 0 || !activeStream) {
      pendingRecords.length = 0;
      pendingTexts.length = 0;
      activeStream = null;
      return;
    }

    if (pendingTexts.length > 0) {
      const startedAt = Date.now();
      writeStructuredLog(
        errorOutput,
        buildDebugLogMessage(
          `Embedding ${pendingTexts.length} values for stream "${activeStream}" in one request batch`
        ),
        logOptions
      );
      const texts = pendingTexts.map((entry) => entry.text);
      const stream = activeStream;
      for (const { outputName, truncation } of pendingTexts) {
        if (truncation && vectorColumns?.column(stream, outputName)?.usable) {
          noteTruncation(stream, truncation.field, truncation.truncation);
        }
      }
      const result = vectorColumns
        ? await vectorColumns.embed(
            stream,
            texts,
            pendingTexts.map((entry) => entry.outputName)
          )
        : await options.embedFn(texts);
      noteEmbedding(stream, result, Date.now() - startedAt);
      assertEmbedResult(result, pendingTexts.length, {
        stream,
        model,
        dimensions: vectorColumns
          ? pendingTexts.map((entry) => vectorColumns.column(stream, entry.outputName)!.dimensions)
          : options.dimensions,
      });

      for (const [index, pendingText] of pendingTexts.entries()) {
        pendingRecords[pendingText.recordIndex]!.additions[pendingText.outputName] =
          result.vectors[index]!;
      }
    }

    const streamMetrics = getOrCreateMetrics(metricsByStream, activeStream);
    for (const pendingRecord of pendingRecords) {
      await writeJsonLine(output, {
        ...pendingRecord.message,
        record: {
          ...pendingRecord.message.record,
          ...pendingRecord.additions,
        },
      });
      streamMetrics.embedding_records_processed += 1;
    }

    pendingRecords.length = 0;
    pendingTexts.length = 0;
    activeStream = null;
  };

  function noteEmbedding(stream: string, result: EmbedBatchResult, durationMs: number): void {
    const metrics = getOrCreateMetrics(metricsByStream, stream);
    metrics.embedding_api_calls += result.apiCalls ?? 1;
    metrics.embedding_tokens_processed += result.tokensUsed;
    metrics.embedding_duration_ms += durationMs;
    if (result.charactersSent !== undefined) {
      metrics.embedding_characters_sent =
        (metrics.embedding_characters_sent ?? 0) + result.charactersSent;
    }
    if (!result.rejections) return;

    let counts = rejectionsByStream.get(stream);
    if (!counts) {
      counts = new Map();
      rejectionsByStream.set(stream, counts);
    }
    metrics.embedding_inputs_rejected =
      (metrics.embedding_inputs_rejected ?? 0) + addRejections(counts, result.rejections);
  }

  const noteTruncation = (
    stream: string,
    field: string,
    { unit, limit, originalLength }: TextTruncation
  ): void => {
    getOrCreateMetrics(metricsByStream, stream).embedding_tokens_truncated += 1;

    const key = `${stream}::${field}`;
    if (truncationLogKeys.has(key)) return;
    truncationLogKeys.add(key);
    writeStructuredLog(
      errorOutput,
      buildWarnLogMessage(
        `Truncating field "${field}" in stream "${stream}" to ${limit} ${unit} (first occurrence, original length ${originalLength} ${unit})`
      ),
      logOptions
    );
  };

  for await (const message of readMessages(input)) {
    if (message.type === 'SCHEMA') {
      await flushPending();
      await vectorColumns?.prepareSchema?.({
        stream: message.stream,
        key_properties: message.key_properties,
        load_strategy: message.load_strategy,
        columns: message.schema.columns,
      });
      await writeJsonLine(
        output,
        enrichSchema(message, {
          streamConfigs: options.config.streams,
          dimensions: options.dimensions,
          provider: options.config.provider,
          model: options.config.model,
          ...(vectorColumns ? { vectorColumns } : {}),
        })
      );
      continue;
    }

    if (message.type === 'BATCH') {
      await flushPending();
      const fields = options.config.streams[message.stream];
      if (!fields || fields.length === 0) {
        await writeJsonLine(output, message);
        continue;
      }

      writeStructuredLog(
        errorOutput,
        buildDebugLogMessage(
          `Rewriting BATCH payload for stream "${message.stream}" with ${fields.length} embedding field${fields.length === 1 ? '' : 's'}`
        ),
        logOptions
      );
      const streamMetrics = getOrCreateMetrics(metricsByStream, message.stream);
      const rewrittenBatch = await rewriteBatch({
        message: message as BatchMessage,
        fields,
        batchSize: currentBatchSize(options),
        model,
        dimensions: options.dimensions,
        hostText: options.hostText,
        embedFn: options.embedFn,
        ...(vectorColumns ? { vectorColumns } : {}),
        tmpDir: options.tmpDir,
        onTruncation: noteTruncation,
        onApiCall: (result, durationMs) => {
          noteEmbedding(message.stream, result, durationMs);
        },
        onRecord: () => {
          streamMetrics.embedding_records_processed += 1;
        },
      });
      await writeJsonLine(output, rewrittenBatch);
      continue;
    }

    if (message.type === 'RECORD') {
      const fields = options.config.streams[message.stream];
      if (!fields || fields.length === 0) {
        await flushPending();
        await writeJsonLine(output, message);
        continue;
      }

      if (activeStream !== null && activeStream !== message.stream) {
        await flushPending();
      }

      const additions: JsonObject = {};
      const requests: Array<Omit<PendingText, 'recordIndex'>> = [];
      for (const field of fields) {
        const outputName = outputColumnName(field.field, field.as);
        const column = vectorColumns?.column(message.stream, outputName);
        const { text, truncation } = prepareEmbeddingText(
          message.record[field.field],
          column ? column.hostText : options.hostText
        );
        if (truncation && countsTruncationNow(column, text)) {
          noteTruncation(message.stream, field.field, truncation);
        }
        const next = vectorColumns?.next(message.stream, outputName);
        if (next) {
          // A moving column's text goes to its working column, with the target model, cut to
          // that model's own limit, whatever the current model's limit leaves of it.
          const target = prepareEmbeddingText(message.record[field.field], next.hostText);
          if (target.truncation && countsTruncationNow(next, target.text)) {
            noteTruncation(message.stream, field.field, target.truncation);
          }
          if (target.text === null) {
            additions[next.entry.column] = null;
          } else {
            requests.push({
              outputName: next.entry.column,
              text: target.text,
              ...(target.truncation
                ? { truncation: { field: field.field, truncation: target.truncation } }
                : {}),
            });
          }
        }
        if (text === null) {
          additions[outputName] = null;
          continue;
        }
        if (column && !column.usable) {
          // A column whose model is not used this run gets no vector of another model.
          additions[outputName] = null;
          column.rowsWithoutVector += 1;
          continue;
        }

        requests.push({
          outputName,
          text,
          ...(column && truncation ? { truncation: { field: field.field, truncation } } : {}),
        });
      }

      assertRecordFitsBatchSize(currentBatchSize(options), requests.length, message.stream);

      if (
        pendingTexts.length > 0 &&
        pendingTexts.length + requests.length > currentBatchSize(options)
      ) {
        await flushPending();
      }

      activeStream = message.stream;
      const recordIndex =
        pendingRecords.push({
          message,
          additions,
        }) - 1;

      for (const request of requests) {
        pendingTexts.push({ recordIndex, ...request });
      }

      if (requests.length === 0) {
        await flushPending();
      }

      continue;
    }

    await flushPending();
    await writeJsonLine(output, message);
  }

  await flushPending();

  for (const [stream, counts] of rejectionsByStream) {
    if (counts.size > 0) {
      const { message, ...details } = describeRejections(stream, counts);
      writeStructuredLog(errorOutput, { ...buildWarnLogMessage(message), ...details }, logOptions);
    }
  }
  for (const report of vectorColumns?.reports() ?? []) {
    writeStructuredLog(errorOutput, report, logOptions);
  }
  for (const [stream, metrics] of metricsByStream.entries()) {
    writeStructuredLog(
      errorOutput,
      {
        _v: PROTOCOL_VERSION,
        type: 'METRIC',
        stream,
        metrics,
        time: new Date().toISOString(),
      },
      logOptions
    );
  }
}
