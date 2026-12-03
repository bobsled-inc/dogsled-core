import { ExtractorPaginationError } from './errors.js';

import type { FetchedPage, PageResult } from './pagination.js';

export type WarnFn = (message: string) => Promise<void>;

const EMPTY_PAGE_LIMIT = 10_000;

/**
 * Detect loops in HTTP continuations with one checkpoint. Doubling the interval
 * between checkpoints lets it recognize cycles without retaining every cursor.
 */
export function createCycleDetector(): (value: string) => boolean {
  let checkpoint: string | undefined;
  let interval = 1;
  let steps = 0;
  return (value) => {
    if (value === checkpoint) return true;
    if (checkpoint === undefined || steps === interval) {
      checkpoint = value;
      interval *= 2;
      steps = 0;
    }
    steps += 1;
    return false;
  };
}

export function createEmptyPageCounter(): (recordCount: number) => boolean {
  let emptyPages = 0;
  return (recordCount) => {
    emptyPages = recordCount === 0 ? emptyPages + 1 : 0;
    return emptyPages >= EMPTY_PAGE_LIMIT;
  };
}

export interface OffsetPage {
  /** Items in the page array, or `undefined` when the record path selects part of it. */
  readonly served: number | undefined;
  /** Records the page produced. */
  readonly records: number;
  /** The limit the request asked for. */
  readonly requested: number;
}

export interface OffsetProgress {
  /** The offset of the next page. */
  readonly offset: number;
  /** Record a page and return whether the listing may have another page. */
  next(page: OffsetPage): boolean;
}

/**
 * Advance an offset listing by the items each page held, not by the limit it
 * asked for. A server that serves fewer items than the limit, such as one that
 * caps its page size, is then read in full instead of skipping the positions
 * between its page and the limit. A short page ends the listing only when an
 * earlier page was longer, because the first short page may be the server's cap;
 * otherwise the next request decides, and an empty page ends the listing.
 *
 * When the record path selects only part of a page, such as a filter, the page's
 * length is unknown. The listing then advances by the requested limit and ends at
 * a page with fewer records than that limit, as it did before. The first page
 * continues regardless when `probeAfterFirstPage` is set.
 */
export function createOffsetProgress(probeAfterFirstPage: boolean): OffsetProgress {
  let offset = 0;
  let longestPage = 0;
  let first = true;
  return {
    get offset() {
      return offset;
    },
    next({ served, records, requested }) {
      const wasFirst = first;
      first = false;
      if (served === undefined) {
        offset += requested;
        return records >= requested || (wasFirst && probeAfterFirstPage);
      }
      offset += served;
      const shorterThanEarlier = served < Math.min(requested, longestPage);
      longestPage = Math.max(longestPage, served);
      return served > 0 && !shorterThanEarlier;
    },
  };
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

interface PendingPage<TRequest, TResponse> {
  request: TRequest;
  controller: AbortController;
  result: Promise<Settled<TResponse>>;
}

/**
 * Page requests sent ahead of the page that the listing reads next, read back
 * in the order they were sent. A response that arrives early waits for the
 * ones before it. `cancel()` aborts the requests that are still pending and
 * drops their results, failures included, because the listing never reads them.
 */
export class PageWindow<TRequest, TResponse> {
  private readonly pending: Array<PendingPage<TRequest, TResponse>> = [];

  constructor(
    private readonly send: (request: TRequest, signal: AbortSignal) => Promise<TResponse>
  ) {}

  /** Requests sent and not yet read, including responses that wait their turn. */
  get size(): number {
    return this.pending.length;
  }

  add(request: TRequest): void {
    const controller = new AbortController();
    let response: Promise<TResponse>;
    try {
      response = this.send(request, controller.signal);
    } catch (error) {
      response = Promise.reject(error);
    }
    const result = response.then(
      (value): Settled<TResponse> => ({ ok: true, value }),
      (error: unknown): Settled<TResponse> => ({ ok: false, error })
    );
    this.pending.push({ request, controller, result });
  }

  /** Wait for the oldest request and remove it. Throws the error that it failed with. */
  async next(): Promise<{ request: TRequest; response: TResponse }> {
    const oldest = this.pending.shift();
    if (!oldest) throw new Error('No page request is pending.');
    const settled = await oldest.result;
    if (!settled.ok) throw settled.error;
    return { request: oldest.request, response: settled.value };
  }

  cancel(): void {
    for (const page of this.pending.splice(0)) page.controller.abort();
  }
}

export function pageOf(response: FetchedPage, records?: unknown[]): PageResult {
  return {
    data: response.data,
    headers: response.headers,
    status: response.status,
    ...(records === undefined ? {} : { records }),
    ...(response.input === undefined ? {} : { input: response.input }),
  };
}

export async function failPagination(warn: WarnFn, message: string): Promise<never> {
  await warn(message);
  throw new ExtractorPaginationError(message);
}
