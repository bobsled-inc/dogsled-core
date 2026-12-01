import type { JsonObject } from '@bobsled-inc/protocol';

import type { ControlLogger } from '../runtime/control.js';
import {
  classifyFailureReason,
  isUnreadDataFailure,
  type ResourceCircuitBreaker,
  serializeExtractorErrorCause,
} from '../runtime/errors.js';
import type { ResourceResult } from '../runtime/run-summary.js';

export interface ResourceFailure {
  logger: ControlLogger;
  resourceResults: ResourceResult[];
  circuitBreaker: ResourceCircuitBreaker;
  integrationName: string;
  resourceName: string;
  matrixLabel: string;
  matrixMetadata: JsonObject;
  error: unknown;
  message: string;
  durationMs: number;
  recordsEmitted: number;
  apiCalls: number;
  progress?: JsonObject;
}

/**
 * Report a failed Resource: the `Failed: <integration>/<resource>: …` line
 * that pipeline summaries read, an error result, the circuit breaker and a
 * `resource_error` progress event. The caller counts the failure.
 */
export async function reportResourceFailure(failure: ResourceFailure): Promise<void> {
  const failureReason = classifyFailureReason(failure.error);
  const cause = serializeExtractorErrorCause(failure.error);
  await failure.logger.error(
    `Failed: ${failure.integrationName}/${failure.resourceName}${failure.matrixLabel}: ${failure.message}`
  );
  failure.resourceResults.push({
    resource: failure.resourceName,
    status: 'error',
    records_emitted: failure.recordsEmitted,
    api_calls: failure.apiCalls,
    duration_ms: failure.durationMs,
    error: failure.message,
    failure_reason: failureReason,
  });
  failure.circuitBreaker.recordFailure();
  await failure.logger.progress('resource_error', failure.resourceName, {
    status: 'error',
    error: failure.message,
    failure_reason: failureReason,
    ...failure.matrixMetadata,
    ...(cause ? { cause: { ...cause } } : {}),
    duration_ms: failure.durationMs,
    elapsed_ms: failure.durationMs,
    ...failure.progress,
  });
}

export interface IterationFailure {
  error: unknown;
  label: string;
}

/**
 * Collects the failed iterations of a `for_each` Resource. An iteration that
 * failed for its own reason, such as a 404 for a parent that is gone, is
 * skipped. One that left records unread (`isUnreadDataFailure`), or a run in
 * which every iteration failed, fails the Resource, so the run fails and a
 * host that saves positions only after success does not move past them.
 */
export function createIterationFailures() {
  let count = 0;
  let first: IterationFailure | undefined;
  let firstUnread: IterationFailure | undefined;
  return {
    record(error: unknown, label: string): void {
      count += 1;
      first ??= { error, label };
      if (isUnreadDataFailure(error)) firstUnread ??= { error, label };
    },
    get count(): number {
      return count;
    },
    /** The failure that fails the Resource, if any, with its message. */
    resourceFailure(iterations: number): (IterationFailure & { message: string }) | undefined {
      const failure = firstUnread ?? (count === iterations ? first : undefined);
      if (failure === undefined) return undefined;
      const message =
        `${count} of ${iterations} for_each iterations failed` +
        (firstUnread !== undefined ? ', leaving records unread' : '') +
        `; first: ${failure.label}`;
      return { ...failure, message };
    },
  };
}
