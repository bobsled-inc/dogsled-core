/**
 * Structured error taxonomy for extraction operations.
 * Classifies errors to enable automatic retry, skip, or fail-fast behavior.
 */

import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  serializeErrorCause,
  DogsledRuntimeError,
  type SerializedErrorCause,
  type DogsledRuntimeErrorOptions,
} from '@bobsled-inc/protocol';
import { getErrorMessage, ResponseBodyLimitError } from '../framework/core/index.js';
import { RateLimitTimeoutError, RequestRetryError } from './rate-limiter.js';

/** Construct the shared Dogsled failure contract at an extractor boundary. */
export function toExtractorRuntimeError(options: DogsledRuntimeErrorOptions): DogsledRuntimeError {
  return new DogsledRuntimeError(options);
}

/** Preserve the original provider/runtime cause for the parent Dogsled process. */
export function serializeExtractorErrorCause(error: unknown): SerializedErrorCause | undefined {
  return serializeErrorCause(error instanceof DogsledRuntimeError ? error.cause : error);
}

type ErrorWithProviderStatus = Error & { status?: unknown };

function asError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

function providerStatus(error: Error): number | undefined {
  const status = (error as ErrorWithProviderStatus).status;
  if (typeof status === 'number' && Number.isInteger(status)) return status;
  const code = (error as Error & { code?: unknown }).code;
  if (typeof code === 'number' && Number.isInteger(code) && code >= 100 && code <= 599) return code;
  return error.cause instanceof Error ? providerStatus(error.cause) : undefined;
}

export function toExtractorHttpRuntimeError(
  cause: unknown,
  signal?: AbortSignal
): DogsledRuntimeError {
  if (cause instanceof DogsledRuntimeError) return cause;
  const error = asError(cause);
  if (error instanceof RequestRetryError) {
    // Retrying never changes how a failure is classified. Classify the failure
    // that ended the last attempt and keep the attempt count in the cause.
    const failure = toExtractorHttpRuntimeError(error.cause, signal);
    return toExtractorRuntimeError({
      kind: failure.kind,
      code: failure.code,
      operation: failure.operation,
      retryable: failure.retryable,
      providerStatus: failure.providerStatus,
      cause: error,
    });
  }
  if (signal?.aborted || error.name === 'AbortError') {
    return toExtractorRuntimeError({
      kind: 'cancellation',
      code: 'EXTRACTOR_HTTP_CANCELLED',
      operation: 'extractor.http.request',
      retryable: false,
      cause: error,
    });
  }
  if (error instanceof RateLimitTimeoutError || error.name === 'TimeoutError') {
    return toExtractorRuntimeError({
      kind: 'timeout',
      code: 'EXTRACTOR_HTTP_TIMEOUT',
      operation: 'extractor.http.request',
      retryable: true,
      cause: error,
    });
  }
  if (error instanceof ExtractorConfigError) {
    const authFailure = error.failureReason === 'auth_failure';
    return toExtractorRuntimeError({
      kind: authFailure ? 'auth' : 'validation',
      code: authFailure ? 'EXTRACTOR_HTTP_AUTH_FAILURE' : 'EXTRACTOR_HTTP_VALIDATION_FAILURE',
      operation: 'extractor.http.request',
      retryable: false,
      cause: error,
      providerStatus: providerStatus(error),
    });
  }
  if (error instanceof ExtractorDataError) {
    return toExtractorRuntimeError({
      kind: 'validation',
      code: 'EXTRACTOR_HTTP_VALIDATION_FAILURE',
      operation: 'extractor.http.request',
      retryable: false,
      cause: error,
    });
  }
  if (error instanceof ResponseBodyLimitError) {
    return toExtractorRuntimeError({
      kind: 'validation',
      code: 'EXTRACTOR_HTTP_RESPONSE_BODY_LIMIT',
      operation: 'extractor.http.request',
      retryable: false,
      cause: error,
    });
  }
  const status = providerStatus(error);
  if (status !== undefined) {
    return toExtractorRuntimeError({
      kind: 'provider',
      code: 'EXTRACTOR_HTTP_STATUS_FAILURE',
      operation: 'extractor.http.request',
      retryable: false,
      providerStatus: status,
      cause: error,
    });
  }
  if (error instanceof TypeError) {
    return toExtractorRuntimeError({
      kind: 'provider',
      code: 'EXTRACTOR_HTTP_NETWORK_FAILURE',
      operation: 'extractor.http.request',
      retryable: true,
      cause: error,
    });
  }
  return toExtractorRuntimeError({
    kind: 'internal',
    code: 'EXTRACTOR_HTTP_REQUEST_FAILURE',
    operation: 'extractor.http.request',
    retryable: false,
    cause: error,
  });
}

const TOKEN_REJECTION_STATUSES: ReadonlySet<number> = new Set([400, 401, 403]);

/**
 * Classify a failure to obtain request credentials. Only a token endpoint that
 * refused the credentials (400, 401, 403) is an authentication failure; a
 * throttled or failing endpoint keeps its status and stays retryable.
 */
export function toExtractorAuthRuntimeError(
  cause: unknown,
  signal?: AbortSignal
): DogsledRuntimeError {
  if (cause instanceof DogsledRuntimeError) return cause;
  const error = asError(cause);
  if (signal?.aborted || error.name === 'AbortError' || error.name === 'TimeoutError') {
    return toExtractorHttpRuntimeError(error, signal);
  }
  const status = (error as ErrorWithProviderStatus).status;
  const providerStatusValue =
    typeof status === 'number' && Number.isInteger(status) ? status : undefined;
  if (providerStatusValue !== undefined && !TOKEN_REJECTION_STATUSES.has(providerStatusValue)) {
    return toExtractorRuntimeError({
      kind: 'provider',
      code: 'EXTRACTOR_HTTP_AUTH_PROVIDER_FAILURE',
      operation: 'extractor.http.request',
      retryable: providerStatusValue === 429 || providerStatusValue >= 500,
      providerStatus: providerStatusValue,
      cause: error,
    });
  }
  if (providerStatusValue === undefined && error instanceof TypeError) {
    return toExtractorHttpRuntimeError(error, signal);
  }
  return toExtractorRuntimeError({
    kind: 'auth',
    code: 'EXTRACTOR_HTTP_AUTH_FAILURE',
    operation: 'extractor.http.request',
    retryable: false,
    cause: error,
  });
}

export function toExtractorMcpRuntimeError(
  cause: unknown,
  signal?: AbortSignal
): DogsledRuntimeError {
  if (cause instanceof DogsledRuntimeError) return cause;
  const error = signal?.aborted && signal.reason instanceof Error ? signal.reason : asError(cause);
  if (signal?.aborted || error.name === 'AbortError') {
    return toExtractorRuntimeError({
      kind: 'cancellation',
      code: 'EXTRACTOR_MCP_CANCELLED',
      operation: 'extractor.mcp.call_tool',
      retryable: false,
      cause: error,
    });
  }
  if (error instanceof ExtractorConfigError || error instanceof ExtractorDataError) {
    return toExtractorRuntimeError({
      kind: 'validation',
      code: 'EXTRACTOR_MCP_VALIDATION_FAILURE',
      operation: 'extractor.mcp.call_tool',
      retryable: false,
      cause: error,
      providerStatus: providerStatus(error),
    });
  }
  if (error instanceof ExtractorTransientError) {
    return toExtractorRuntimeError({
      kind: error.failureReason === 'timeout' ? 'timeout' : 'provider',
      code:
        error.failureReason === 'timeout'
          ? 'EXTRACTOR_MCP_TIMEOUT'
          : 'EXTRACTOR_MCP_TRANSIENT_ERROR',
      operation: 'extractor.mcp.call_tool',
      retryable: error.retryable,
      cause: error,
      providerStatus: providerStatus(error),
    });
  }
  return toExtractorRuntimeError({
    kind: 'internal',
    code: 'EXTRACTOR_MCP_CALL_FAILURE',
    operation: 'extractor.mcp.call_tool',
    retryable: false,
    cause: error,
  });
}

export class ExtractorTransientError extends Error {
  readonly retryable = true as const;
  readonly failureReason: Extract<
    FailureReason,
    'transient_error' | 'rate_limit_exhausted' | 'timeout'
  >;
  constructor(
    message: string,
    public readonly cause?: Error,
    failureReason: Extract<
      FailureReason,
      'transient_error' | 'rate_limit_exhausted' | 'timeout'
    > = 'transient_error'
  ) {
    super(message);
    this.name = 'ExtractorTransientError';
    this.failureReason = failureReason;
  }
}

export class ExtractorConfigError extends Error {
  readonly retryable = false as const;
  readonly failureReason: Extract<FailureReason, 'auth_failure' | 'config_error'>;
  constructor(
    message: string,
    public readonly cause?: Error,
    failureReason: Extract<FailureReason, 'auth_failure' | 'config_error'> = 'config_error'
  ) {
    super(message);
    this.name = 'ExtractorConfigError';
    this.failureReason = failureReason;
  }
}

export class ExtractorDataError extends Error {
  readonly retryable = false as const;
  readonly failureReason = 'data_error' as const;
  constructor(
    message: string,
    public readonly cause?: Error
  ) {
    super(message);
    this.name = 'ExtractorDataError';
  }
}

/**
 * A pinned download found another version of the file than the listing named, or no file. The
 * file changed or went away at the source after it was listed. `reason` names no bucket or host.
 */
export class SourceChangedError extends ExtractorDataError {
  constructor(
    readonly reason: string,
    cause?: Error
  ) {
    super(`The file changed at the source after it was listed: ${reason}`, cause);
    this.name = 'SourceChangedError';
  }
}

/** A download's bytes do not match the checksum the source stores for the version it read. */
export class ContentMismatchError extends ExtractorDataError {
  constructor(
    readonly reason: string,
    cause?: Error
  ) {
    super(`The downloaded bytes do not match the source: ${reason}`, cause);
    this.name = 'ContentMismatchError';
  }
}

export type ExtractorError = ExtractorTransientError | ExtractorConfigError | ExtractorDataError;

// ── Failure reason classification ──

export type { FailureReason } from '@bobsled-inc/protocol';

import type { FailureReason } from '@bobsled-inc/protocol';

export function classifyFailureReason(error: unknown): FailureReason {
  if (error instanceof DogsledRuntimeError) {
    switch (error.kind) {
      case 'auth':
        return 'auth_failure';
      case 'validation':
        return 'config_error';
      case 'provider':
        return error.retryable ? 'transient_error' : 'data_error';
      case 'timeout':
        return 'timeout';
      case 'cancellation':
      case 'internal':
        return 'transient_error';
    }
  }
  const classified =
    error instanceof ExtractorConfigError ||
    error instanceof ExtractorDataError ||
    error instanceof ExtractorTransientError
      ? error
      : error instanceof McpError
        ? classifyMcpError(error)
        : error;

  if (
    classified instanceof ExtractorConfigError ||
    classified instanceof ExtractorDataError ||
    classified instanceof ExtractorTransientError
  ) {
    return classified.failureReason;
  }
  return 'transient_error';
}

/** A listing failed before every page could be read. */
export class ExtractorPaginationError extends ExtractorDataError {}

/** An error's message, with the provider's HTTP status when the error carries one. */
export function describeFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return error instanceof DogsledRuntimeError && error.providerStatus !== undefined
    ? `${message} (HTTP ${error.providerStatus})`
    : message;
}

/**
 * True when a failed request left records unread that the provider still has:
 * a timeout, a dropped connection, failure to obtain credentials, a cancelled
 * run, a missing MCP transport endpoint, an HTTP 401, 407, 408, 429 or 5xx
 * status after retries, or an HTTP response that came back too large or not as valid
 * JSON. Other failures, such as a 404 for one parent that no longer exists or
 * an input that fails validation, belong to that one item.
 */
export function isUnreadDataFailure(error: unknown): boolean {
  if (
    error instanceof ExtractorPaginationError ||
    (error instanceof DOMException &&
      (error.name === 'AbortError' || error.name === 'TimeoutError'))
  ) {
    return true;
  }
  if (!(error instanceof DogsledRuntimeError)) return error instanceof ExtractorTransientError;
  if (error.kind === 'timeout' || error.kind === 'auth' || error.kind === 'cancellation') {
    return true;
  }
  if (error.code === 'EXTRACTOR_HTTP_AUTH_PROVIDER_FAILURE') return true;
  const status = error.providerStatus;
  if (status !== undefined) {
    return (
      status === 401 ||
      status === 407 ||
      status === 408 ||
      status === 429 ||
      status >= 500 ||
      (error.operation === 'extractor.mcp.call_tool' && isMissingHttpStatus(status))
    );
  }
  switch (error.kind) {
    case 'provider':
      return error.retryable;
    case 'validation':
      return (
        error.code === 'EXTRACTOR_HTTP_RESPONSE_BODY_LIMIT' ||
        (error.code === 'EXTRACTOR_HTTP_VALIDATION_FAILURE' &&
          error.cause instanceof ExtractorDataError)
      );
    case 'internal':
      return false;
  }
}

function isMissingHttpStatus(status: number | undefined): boolean {
  return status === 404 || status === 410;
}

/** A missing response from the child Resource's own HTTP endpoint. */
export function isAbsentFailure(error: unknown): boolean {
  return (
    error instanceof DogsledRuntimeError &&
    error.code === 'EXTRACTOR_HTTP_STATUS_FAILURE' &&
    isMissingHttpStatus(error.providerStatus)
  );
}

// ── Circuit breaker ──

export class ResourceCircuitBreaker {
  private consecutiveFailures = 0;

  constructor(private readonly maxFailures: number = 5) {}

  recordSuccess(): void {
    this.consecutiveFailures = 0;
  }

  recordFailure(): void {
    this.consecutiveFailures++;
  }

  get isOpen(): boolean {
    return this.maxFailures > 0 && this.consecutiveFailures >= this.maxFailures;
  }

  get failures(): number {
    return this.consecutiveFailures;
  }
}

/**
 * Classify structured MCP/JSON-RPC errors for retry decisions. Unknown values
 * remain transient; provider message text never affects the decision.
 */
export function classifyMcpError(error: unknown): ExtractorError {
  const message = typeof error === 'string' ? error : getErrorMessage(error);

  // Tier 1: Structured MCP/JSON-RPC error codes
  if (error instanceof McpError) {
    switch (error.code) {
      case ErrorCode.MethodNotFound:
      case ErrorCode.InvalidRequest:
      case ErrorCode.InvalidParams:
        return new ExtractorConfigError(message, error);
      case ErrorCode.ConnectionClosed:
      case ErrorCode.InternalError:
        return new ExtractorTransientError(message, error);
      case ErrorCode.RequestTimeout:
        return new ExtractorTransientError(message, error, 'timeout');
    }
  }

  if (error instanceof StreamableHTTPError && error.code !== undefined) {
    const status = error.code;
    const classified =
      status === 429 || status >= 500
        ? new ExtractorTransientError(message, error)
        : new ExtractorConfigError(message, error);
    Object.assign(classified, { status });
    return classified;
  }

  return new ExtractorTransientError(message);
}

/** Check if an error indicates a transport/connection failure. */
export function isConnectionError(error: unknown): boolean {
  if (error instanceof McpError && error.code === ErrorCode.ConnectionClosed) {
    return true;
  }

  // Prefer structured error.code when available (Node.js system errors)
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (
      code === 'ECONNRESET' ||
      code === 'ECONNREFUSED' ||
      code === 'EPIPE' ||
      code === 'ETIMEDOUT'
    ) {
      return true;
    }
  }

  return false;
}

/** Retry a function with exponential backoff for transient errors. */
export async function withRetry<T>(
  fn: () => Promise<T>,
  opts: {
    maxRetries?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    onRetry?: (attempt: number, error: Error, delayMs: number) => void;
    signal?: AbortSignal;
  } = {}
): Promise<T> {
  const { maxRetries = 3, baseDelayMs = 1000, maxDelayMs = 30000 } = opts;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    opts.signal?.throwIfAborted();
    try {
      return await fn();
    } catch (err) {
      opts.signal?.throwIfAborted();
      const isLast = attempt === maxRetries;

      if ((err as { retryable?: unknown } | null)?.retryable === false) {
        throw err; // Non-retryable, fail immediately
      }

      if (isLast) throw err;

      const delay = Math.min(baseDelayMs * Math.pow(2, attempt), maxDelayMs);
      const jitter = delay * (0.5 + Math.random() * 0.5); // Add jitter
      opts.onRetry?.(attempt + 1, err as Error, jitter);
      await abortableDelay(jitter, opts.signal);
    }
  }

  throw new Error('withRetry: unreachable');
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException('The operation was aborted.', 'AbortError')
      );
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
