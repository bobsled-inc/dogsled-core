import * as fs from 'node:fs';

import { STAGING_DEADLINE, STAGING_DISK_FULL } from '@bobsled-inc/loader';
import {
  PIPELINE_SUMMARY_VERSION,
  VECTOR_COLUMN_EVENT,
  VECTOR_COLUMN_PREPARED_EVENT,
  VectorColumnPreparedSchema,
  VectorColumnReportSchema,
  isObject,
  isSkippedReason,
  parseStderrMessage,
  type VectorColumnPrepared,
} from '@bobsled-inc/protocol';
import { escapeRegExp } from '../lib/regex.js';
import { extractErrorMessage } from './pipeline-fanout.js';

import type {
  PipelineSummaryMessage,
  SerializedErrorCause,
  SkippedReason,
  VectorColumnPlan,
  VectorColumnReport,
} from '@bobsled-inc/protocol';

export interface StreamSummary {
  records_emitted: number;
  rows_loaded: number;
  api_calls: number;
  /** Extraction and embedding time, less `output_wait_ms`. */
  extract_ms: number;
  load_ms: number;
  /** Time the extractor waited for the next stage to take its output. */
  output_wait_ms?: number;
  error?: string;
  error_code?: string;
  cause?: SerializedErrorCause;
  /** Set when the extractor emits a `resource_skip` PROGRESS event for this stream. */
  skipped?: boolean;
  skipped_reason?: SkippedReason;
  /** A copy Resource's per-file report, relative to the folder the extractor ran in. */
  copy_report?: string;
  /** The checksum the destination stored for each file a copy wrote, by relative key. */
  destination_checksums?: Map<string, string>;
}

/** Destination checksums kept for one stream; a copy report holds 10,000 lines at most. */
export const MAX_DESTINATION_CHECKSUMS = 100_000;

/** A staged load that stopped for disk or time, in the loader's plain words. */
export interface PipelineStop {
  code: typeof STAGING_DISK_FULL | typeof STAGING_DEADLINE;
  message: string;
}

export interface PipelineSummary {
  streams: Map<string, StreamSummary>;
  startTime: number;
  /** Set when a staged load stopped for disk or time before it published anything. */
  stop?: PipelineStop;
  /** One report per vector column, from the embed stage of a run with instructions. */
  vectorColumns?: VectorColumnReport[];
  /** The vector columns whose tables the load prepared, with a moving column's phase. */
  vectorPrepared?: VectorColumnPrepared[];
  /** Why the vector column reports can't be trusted, such as an event that isn't valid. */
  vectorProblem?: string;
  /** The plan of a run with vector column instructions. */
  vectorPlan?: VectorColumnPlan;
}

function mergeStreamError(existingError?: string, nextError?: string): string | undefined {
  if (!existingError) {
    return nextError;
  }
  if (!nextError || nextError === existingError) {
    return existingError;
  }
  return `${existingError} | ${nextError}`;
}

function getOrCreateStream(summary: PipelineSummary, name: string): StreamSummary {
  let stream = summary.streams.get(name);
  if (!stream) {
    stream = { records_emitted: 0, rows_loaded: 0, api_calls: 0, extract_ms: 0, load_ms: 0 };
    summary.streams.set(name, stream);
  }
  return stream;
}

function buildLoaderRowRegex(tablePrefix: string): RegExp {
  return new RegExp(`^${escapeRegExp(tablePrefix)}(\\w+): loaded (\\d+) rows$`);
}

function extractLoaderErrorStream(message: string): string | undefined {
  const match = message.match(/^Failed to load stream "([^"]+)" to [^:]+:/);
  return match?.[1];
}

/**
 * Reads a vector column report (embed stage) or confirmation (load stage) from the raw line.
 * Display redaction can rewrite any text that matches a secret, a model id included, so the
 * structured events are parsed before it; what is shown and logged stays redacted.
 */
function parseVectorColumnLine(summary: PipelineSummary, line: string, stage?: string): void {
  const event =
    stage === 'embed' ? VECTOR_COLUMN_EVENT : stage === 'load' ? VECTOR_COLUMN_PREPARED_EVENT : '';
  if (!event || !line.startsWith('{') || !line.includes(event)) return;
  let message: ReturnType<typeof parseStderrMessage> | null = null;
  try {
    const parsed: unknown = JSON.parse(line);
    if (!isObject(parsed)) return;
    message = parseStderrMessage(parsed);
  } catch {
    return;
  }
  if (message?.type !== 'LOG' || message.event !== event) return;
  if (stage === 'embed') {
    const report = VectorColumnReportSchema.safeParse(message.attributes);
    if (report.success) (summary.vectorColumns ??= []).push(report.data);
    else summary.vectorProblem ??= 'a vector column report from the embed stage is not valid';
    return;
  }
  const prepared = VectorColumnPreparedSchema.safeParse(message.attributes);
  if (prepared.success) {
    (summary.vectorPrepared ??= []).push(prepared.data);
  } else summary.vectorProblem ??= 'a vector column confirmation from the load is not valid';
}

function parseStderrLine(summary: PipelineSummary, line: string, loaderRowRegex: RegExp): void {
  if (!line.startsWith('{')) return;
  try {
    const rawParsed: unknown = JSON.parse(line);
    if (!isObject(rawParsed)) return;
    const parsed = rawParsed;

    // The loader emits its own JSON logger envelope (`level` + `event`, without
    // a protocol `type`). Preserve its complete wrapped provider error in the
    // stream summary so single-destination public runs expose the same detail
    // that fan-out manifests already retain.
    const loaderError = extractErrorMessage(line);
    const loaderErrorStream = loaderError ? extractLoaderErrorStream(loaderError) : undefined;
    if (loaderError && loaderErrorStream) {
      const stream = getOrCreateStream(summary, loaderErrorStream);
      stream.error = mergeStreamError(stream.error, loaderError);
    }

    // A staged load that stopped for disk or time logs its code with its plain message.
    const stopCode = parsed['error_code'];
    if (
      parsed['level'] === 'error' &&
      typeof parsed['event'] === 'string' &&
      (stopCode === STAGING_DISK_FULL || stopCode === STAGING_DEADLINE)
    ) {
      summary.stop ??= { code: stopCode, message: parsed['event'] };
    }

    let message: ReturnType<typeof parseStderrMessage> | null = null;
    try {
      message = parseStderrMessage(parsed);
    } catch {
      message = null;
    }

    if (message?.type === 'METRIC') {
      const stream = getOrCreateStream(summary, message.stream);
      if (message.metrics.copy_report !== undefined) {
        stream.copy_report = message.metrics.copy_report;
      }
      stream.records_emitted += message.metrics.records_emitted ?? 0;
      stream.api_calls +=
        (message.metrics.api_calls ?? 0) + (message.metrics.embedding_api_calls ?? 0);
      // An extractor reports the time it waited for its reader inside `duration_ms`, which is
      // not extraction; an extractor without `output_wait_ms` did not measure it.
      const durationMs = message.metrics.duration_ms ?? 0;
      const outputWaitMs = Math.min(Math.max(message.metrics.output_wait_ms ?? 0, 0), durationMs);
      if (outputWaitMs > 0) stream.output_wait_ms = (stream.output_wait_ms ?? 0) + outputWaitMs;
      stream.extract_ms += durationMs - outputWaitMs + (message.metrics.embedding_duration_ms ?? 0);
    }

    if (message?.type === 'LOG' && message.level === 'error') {
      const match = message.message.match(/^Failed: [^/]+\/([^:]+): (.+)$/);
      if (match) {
        const stream = getOrCreateStream(summary, match[1]!);
        stream.error = mergeStreamError(stream.error, match[2]!);
        const errorCode = message.attributes?.['error_code'];
        if (typeof errorCode === 'string') stream.error_code ??= errorCode;
      }
    }

    if (message?.type === 'LOG' && message.event === 'progress.resource_error') {
      const resource = message.attributes?.['resource'];
      const error = message.attributes?.['error'];
      const cause = message.attributes?.['cause'];
      if (typeof resource === 'string') {
        const stream = getOrCreateStream(summary, resource);
        if (typeof error === 'string') stream.error = mergeStreamError(stream.error, error);
        if (isSerializedErrorCause(cause)) stream.cause = cause;
        const errorCode = message.attributes?.['error_code'];
        if (typeof errorCode === 'string') stream.error_code ??= errorCode;
      }
    }

    // A skipped resource emits no METRIC and no loader-row line, so without
    // this branch it would never appear in `streams` at all. Record it as a
    // first-class skip with its structured reason so the summary distinguishes
    // "did not run" from "ran successfully with zero rows".
    if (message?.type === 'PROGRESS' && message.event === 'resource_skip' && message.resource) {
      const stream = getOrCreateStream(summary, message.resource);
      stream.skipped = true;
      const reason = message.data?.['reason'];
      if (typeof reason === 'string' && isSkippedReason(reason)) {
        stream.skipped_reason = reason;
      }
    }

    // The loader names the checksum its destination stored for each file a copy wrote.
    if (
      parsed['level'] === 'info' &&
      typeof parsed['stream'] === 'string' &&
      typeof parsed['relative_key'] === 'string' &&
      typeof parsed['destination_checksum'] === 'string'
    ) {
      const stream = getOrCreateStream(summary, parsed['stream']);
      stream.destination_checksums ??= new Map();
      if (stream.destination_checksums.size < MAX_DESTINATION_CHECKSUMS) {
        stream.destination_checksums.set(parsed['relative_key'], parsed['destination_checksum']);
      }
    }

    if (parsed['level'] === 'info' && typeof parsed['event'] === 'string') {
      const loadMatch = String(parsed['event']).match(loaderRowRegex);
      // New loaders include the raw protocol stream explicitly because a
      // per-resource `table:` override can replace the prefix-based table name
      // entirely. Keep the regex fallback for older loader versions and for
      // hand-authored structured logs.
      const structuredStream =
        typeof parsed['stream'] === 'string' && parsed['stream'].length > 0
          ? parsed['stream']
          : undefined;
      const loadMs =
        typeof parsed['loadMs'] === 'number' ? parsed['loadMs'] : Number(parsed['loadMs']);
      const rowsAffected =
        typeof parsed['rowsAffected'] === 'number'
          ? parsed['rowsAffected']
          : Number(parsed['rowsAffected']);
      // A file destination reports the time it wrote each file but no rows.
      if (structuredStream && Number.isFinite(loadMs)) {
        const stream = getOrCreateStream(summary, structuredStream);
        if (Number.isFinite(rowsAffected)) stream.rows_loaded += rowsAffected;
        stream.load_ms += loadMs;
      } else if (loadMatch && Number.isFinite(loadMs)) {
        const stream = getOrCreateStream(summary, loadMatch[1]!);
        stream.rows_loaded += Number(loadMatch[2]);
        stream.load_ms += loadMs;
      }
    }
  } catch {
    // Not JSON or parse error - ignore.
  }
}

function isSerializedErrorCause(value: unknown): value is SerializedErrorCause {
  if (!isObject(value)) return false;
  if (typeof value['name'] !== 'string' || typeof value['message'] !== 'string') return false;
  if (value['code'] !== undefined && !['string', 'number'].includes(typeof value['code'])) {
    return false;
  }
  if (value['status'] !== undefined && typeof value['status'] !== 'number') return false;
  return value['cause'] === undefined || isSerializedErrorCause(value['cause']);
}

export function createPipelineSummary(): PipelineSummary {
  return { streams: new Map(), startTime: Date.now() };
}

export function clonePipelineSummary(summary: PipelineSummary): PipelineSummary {
  return {
    startTime: summary.startTime,
    streams: new Map([...summary.streams.entries()].map(([name, stream]) => [name, { ...stream }])),
    ...(summary.stop ? { stop: { ...summary.stop } } : {}),
  };
}

export function mergeSummary(target: PipelineSummary, source: PipelineSummary): void {
  if (source.stop) target.stop ??= { ...source.stop };
  for (const [name, stream] of source.streams) {
    const existing = target.streams.get(name);
    if (existing) {
      existing.records_emitted += stream.records_emitted;
      existing.api_calls += stream.api_calls;
      existing.extract_ms += stream.extract_ms;
      if (stream.output_wait_ms !== undefined) {
        existing.output_wait_ms = (existing.output_wait_ms ?? 0) + stream.output_wait_ms;
      }
      existing.rows_loaded += stream.rows_loaded;
      existing.load_ms += stream.load_ms;
      existing.error = mergeStreamError(existing.error, stream.error);
      existing.cause = existing.cause ?? stream.cause;
      existing.error_code = existing.error_code ?? stream.error_code;
      existing.skipped = existing.skipped || stream.skipped;
      existing.skipped_reason = existing.skipped_reason ?? stream.skipped_reason;
      existing.copy_report ??= stream.copy_report;
      existing.destination_checksums ??= stream.destination_checksums;
    } else {
      target.streams.set(name, { ...stream });
    }
  }
}

export function buildPipelineSummaryMessage(
  summary: PipelineSummary,
  integration: string
): PipelineSummaryMessage {
  const elapsed = ((Date.now() - summary.startTime) / 1000).toFixed(1);
  const succeeded: string[] = [];
  const failed: string[] = [];
  const skipped: string[] = [];
  let totalRecords = 0;
  let totalRows = 0;
  let totalApiCalls = 0;

  for (const [name, stream] of summary.streams) {
    // error takes precedence: never hide a failure behind a skip.
    if (stream.error) {
      failed.push(name);
    } else if (stream.skipped) {
      skipped.push(name);
    } else {
      succeeded.push(name);
    }
    totalRecords += stream.records_emitted;
    totalRows += stream.rows_loaded;
    totalApiCalls += stream.api_calls;
  }

  return {
    _v: PIPELINE_SUMMARY_VERSION,
    type: 'PIPELINE_SUMMARY',
    integration,
    elapsed_seconds: Number(elapsed),
    total_streams: summary.streams.size,
    succeeded: succeeded.length,
    failed: failed.length,
    skipped: skipped.length,
    total_records_extracted: totalRecords,
    total_rows_loaded: totalRows,
    total_api_calls: totalApiCalls,
    streams: Object.fromEntries(
      [...summary.streams.entries()].map(([name, stream]) => {
        const status = stream.error ? 'failure' : stream.skipped ? 'skipped' : 'success';
        return [
          name,
          {
            status,
            records_extracted: stream.records_emitted,
            records_emitted: stream.records_emitted,
            rows_loaded: stream.rows_loaded,
            api_calls: stream.api_calls,
            extract_ms: stream.extract_ms,
            load_ms: stream.load_ms,
            duration_ms: stream.extract_ms + (stream.output_wait_ms ?? 0) + stream.load_ms,
            ...(stream.output_wait_ms ? { output_wait_ms: stream.output_wait_ms } : {}),
            ...(stream.error ? { error: stream.error } : {}),
            ...(stream.error && stream.error_code ? { error_code: stream.error_code } : {}),
            ...(status === 'skipped' && stream.skipped_reason
              ? { skipped_reason: stream.skipped_reason }
              : {}),
          },
        ];
      })
    ),
  } satisfies PipelineSummaryMessage;
}

export function emitPipelineSummary(
  summary: PipelineSummary,
  integration: string,
  logStream?: fs.WriteStream
): void {
  const line = JSON.stringify(buildPipelineSummaryMessage(summary, integration)) + '\n';
  process.stderr.write(line);
  logStream?.write(line);
}

export function createChunkProcessor(
  summary: PipelineSummary,
  tablePrefix: string,
  lineHandler?: (line: string) => void,
  lineTransform?: (line: string) => string,
  /** The child the lines come from; vector column events count only from their own stage. */
  stage?: string
): { flush: () => void; handle: (chunk: Buffer) => void } {
  let buffer = '';
  const loaderRowRegex = buildLoaderRowRegex(tablePrefix);
  const processLine = (line: string) => {
    if (!line) {
      return;
    }
    parseVectorColumnLine(summary, line, stage);
    const processedLine = lineTransform ? lineTransform(line) : line;
    lineHandler?.(processedLine);
    parseStderrLine(summary, processedLine, loaderRowRegex);
  };

  return {
    flush: () => {
      processLine(buffer);
      buffer = '';
    },
    handle: (chunk: Buffer) => {
      const text = buffer + chunk.toString();
      const lines = text.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        processLine(line);
      }
    },
  };
}

export {
  buildLogMessage,
  formatDestinationLogLine,
  formatPipelineLogLine,
  shouldDisplayPipelineLogLine,
  writeLogLine,
  writePipelineLogLine,
} from './pipeline-log-lines.js';
