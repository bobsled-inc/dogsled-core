import { CommandError } from '@bobsled-inc/protocol';
import { isCancellationError, SqlCancelledError, throwIfCancelled } from '../cancellation.js';
import type { SqlAppendRows } from '../types.js';

type InsertRow = { insertId: string; json: Readonly<Record<string, unknown>> };
export type BigQueryStreamingDataset = (
  name: string,
  options: { projectId: string }
) => {
  table(name: string): {
    insert(rows: InsertRow[], options: { raw: true; partialRetries: number }): Promise<unknown>;
  };
};

// Keep headroom beneath BigQuery's 10 MB limit, including the JSON envelope.
const appendRequestBytes = 8_000_000;
const appendRequestRows = 500;
const failureReasons = new Set([
  'accessDenied',
  'backendError',
  'badRequest',
  'billingNotEnabled',
  'duplicate',
  'internalError',
  'invalid',
  'notFound',
  'quotaExceeded',
  'rateLimitExceeded',
  'resourceInUse',
  'stopped',
  'tableUnavailable',
]);

/** Strip rejected rows and messages from driver and host append errors. */
export function redactBigQueryAppendError(error: unknown, rowCount: number) {
  type Details = { reason?: unknown; reasons?: unknown; errors?: unknown };
  const reasons = new Set<string>();
  const record = (reason: unknown) => {
    if (typeof reason === 'string' && failureReasons.has(reason)) reasons.add(reason);
  };
  const details = (value: unknown) =>
    typeof value === 'object' && value !== null ? (value as Details) : undefined;
  const top = details(error);
  record(top?.reason);
  // A sanitized failure can cross a host runner boundary before it is reported again.
  if (Array.isArray(top?.reasons)) top.reasons.slice(0, failureReasons.size).forEach(record);
  if (Array.isArray(top?.errors)) {
    for (const entry of top.errors.slice(0, appendRequestRows)) {
      const item = details(entry);
      record(item?.reason);
      if (Array.isArray(item?.errors)) {
        for (const nested of item.errors.slice(0, failureReasons.size)) {
          record(details(nested)?.reason);
        }
      }
    }
  }
  const codes = [...reasons].sort();
  const suffix = codes.length ? ` (${codes.join(', ')})` : '';
  return Object.assign(
    new Error(`BigQuery streaming append failed for ${rowCount} rows${suffix}.`),
    {
      name: 'BigQueryAppendError',
      rowCount,
      reasons: codes,
    }
  );
}

export function bigQueryAppendRows(
  dataset: BigQueryStreamingDataset,
  acceptsProject: (project: string) => boolean,
  authRetry: <T>(op: () => Promise<T>, signal?: AbortSignal) => Promise<T>
): SqlAppendRows {
  return async (target, rows, options) => {
    const signal = options?.signal;
    throwIfCancelled(signal);
    if (
      !acceptsProject(target.project) ||
      !/^[a-zA-Z0-9_]{1,1024}$/.test(target.dataset) ||
      !/^[a-zA-Z0-9_-]{1,1024}$/.test(target.table)
    ) {
      throw new CommandError('Invalid BigQuery streaming target', 2);
    }
    if (!rows.length) return;
    const table = dataset(target.dataset, { projectId: target.project }).table(target.table);
    let batch: InsertRow[] = [];
    let bytes = 0;
    const request = async () => {
      try {
        await table.insert(batch, { raw: true, partialRetries: 0 });
      } catch (error) {
        // The SDK includes rejected row messages in this error. Those messages
        // must never trigger the message-based authentication retry.
        if (error instanceof Error && error.name === 'PartialFailureError') {
          throw redactBigQueryAppendError(error, batch.length);
        }
        throw error;
      }
    };
    const send = async () => {
      try {
        await authRetry(request, signal);
      } catch (error) {
        throwIfCancelled(signal);
        if (isCancellationError(error, signal)) throw new SqlCancelledError();
        throw redactBigQueryAppendError(error, batch.length);
      }
      throwIfCancelled(signal);
      batch = [];
      bytes = 0;
    };
    for (const { id, data } of rows) {
      if (!id || id.length > 128) throw new CommandError('Invalid BigQuery insert ID', 2);
      const row = { insertId: id, json: data };
      const size = Buffer.byteLength(JSON.stringify(row)) + 1;
      if (size > appendRequestBytes) {
        throw new CommandError('BigQuery streaming row exceeds the request limit', 2);
      }
      if (batch.length === appendRequestRows || bytes + size > appendRequestBytes) await send();
      batch.push(row);
      bytes += size;
    }
    if (batch.length) await send();
  };
}
