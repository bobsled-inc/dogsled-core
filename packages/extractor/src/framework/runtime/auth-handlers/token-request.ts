import { safeFetch } from '../../core/index.js';
import { retryDelayMs, type RetryBackoffPolicy } from '../../../runtime/retry-delay.js';

/** Timeout for one token fetch, including its retries (ms). */
export const TOKEN_FETCH_TIMEOUT_MS = 30_000;

/** Statuses retried for a token request that can be sent again safely. */
export const RETRYABLE_TOKEN_STATUSES: ReadonlySet<number> = new Set([429, 500, 502, 503, 504]);

/**
 * Statuses retried for a token request that may have taken effect, such as a
 * refresh grant that can rotate its refresh token: only answers that say the
 * request was not processed.
 */
export const UNPROCESSED_TOKEN_STATUSES: ReadonlySet<number> = new Set([429, 503]);

export interface TokenRequestOptions<T> {
  /** Names the request in error messages, for example "OAuth2 token". */
  label: string;
  url: string;
  init: Omit<RequestInit, 'signal'>;
  retry: RetryBackoffPolicy;
  /** Statuses to retry. Defaults to `RETRYABLE_TOKEN_STATUSES`. */
  retryableStatuses?: ReadonlySet<number>;
  signal: AbortSignal | undefined;
  beforeRequestAttempt: (() => void) | undefined;
  /** Reads a successful response. Runs before the deadline is cleared. */
  read: (response: Response) => Promise<T>;
}

function tokenStatusError(label: string, response: Response): Error {
  return Object.assign(
    new Error(`${label} request failed: ${response.status} ${response.statusText}`),
    { status: response.status }
  );
}

function sleepUntilRetry(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Sends a token request. A throttled or failing endpoint (by default 429, 500,
 * 502, 503 or 504) is retried with the policy's backoff within one shared
 * deadline. Every failed response is thrown with its HTTP status, so callers
 * can tell a refused credential from an endpoint that is unavailable.
 */
export async function requestToken<T>(options: TokenRequestOptions<T>): Promise<T> {
  const { label, signal } = options;
  const retryableStatuses = options.retryableStatuses ?? RETRYABLE_TOKEN_STATUSES;
  const controller = new AbortController();
  const forwardAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', forwardAbort, { once: true });
  const deadlineAt = Date.now() + TOKEN_FETCH_TIMEOUT_MS;
  const timeout = setTimeout(
    () =>
      controller.abort(
        new DOMException(
          `${label} request timed out after ${TOKEN_FETCH_TIMEOUT_MS}ms`,
          'TimeoutError'
        )
      ),
    TOKEN_FETCH_TIMEOUT_MS
  );
  try {
    const init: RequestInit = { ...options.init, signal: controller.signal };
    for (let attempt = 0; ; attempt++) {
      options.beforeRequestAttempt?.();
      const response = await safeFetch(options.url, init);
      if (response.ok) return await options.read(response);

      await response.body?.cancel().catch(() => undefined);
      const failure = tokenStatusError(label, response);
      if (!retryableStatuses.has(response.status) || attempt >= options.retry.maxRetries) {
        throw failure;
      }
      const waitMs = retryDelayMs(options.retry, response, attempt);
      if (Date.now() + waitMs >= deadlineAt) throw failure;
      await sleepUntilRetry(waitMs, controller.signal);
    }
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', forwardAbort);
  }
}
