import type { JsonObject } from '@bobsled-inc/protocol';

import type { ControlLogger } from '../runtime/control.js';
import {
  classifyFailureReason,
  describeFailure,
  isAbsentFailure,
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
 * skipped. One that left records unread fails the Resource, so the run fails
 * and a host that saves positions only after success does not move past them:
 * one whose error says so (`isUnreadDataFailure`), or one that fails after it
 * received a page, since the rest of its listing stays unread. A run in which
 * every iteration failed fails the Resource too, unless each failure was a
 * 404 or 410 from the child HTTP endpoint before any page (`isAbsentFailure`).
 * Those parents have no such records, as with a sub-resource that some accounts lack.
 */
export function createIterationFailures() {
  let count = 0;
  let firstPresent: IterationFailure | undefined;
  let firstUnread: IterationFailure | undefined;
  return {
    /** Records a failed iteration and returns its warning. */
    record(
      resourceName: string,
      inputs: Record<string, unknown>,
      error: unknown,
      pagesRead: number
    ): string {
      count += 1;
      const afterPage = pagesRead > 0;
      const label =
        `${resourceName} (${JSON.stringify(inputs)}): ${describeFailure(error)}` +
        (afterPage ? ` after ${pagesRead} ${pagesRead === 1 ? 'page' : 'pages'}` : '');
      if (afterPage || isUnreadDataFailure(error)) firstUnread ??= { error, label };
      if (afterPage || !isAbsentFailure(error)) firstPresent ??= { error, label };
      return label;
    },
    get count(): number {
      return count;
    },
    /** The failure that fails the Resource, if any, with its message. */
    resourceFailure(iterations: number): (IterationFailure & { message: string }) | undefined {
      const failure = firstUnread ?? (count === iterations ? firstPresent : undefined);
      if (failure === undefined) return undefined;
      const message =
        `${count} of ${iterations} for_each iterations failed` +
        (firstUnread !== undefined ? ', leaving records unread' : '') +
        `; first: ${failure.label}`;
      return { ...failure, message };
    },
  };
}
