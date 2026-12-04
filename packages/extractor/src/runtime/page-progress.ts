import { isDeepStrictEqual } from 'node:util';

import { ExtractorPaginationError } from './errors.js';

import type { FetchedPage, PageResult } from './pagination.js';

export type WarnFn = (message: string) => Promise<void>;

const EMPTY_PAGE_LIMIT = 10_000;

/** Identical short pages in a row that fail a page-number listing. */
const IDENTICAL_PAGE_LIMIT = 10;

const IDENTICAL_PAGES =
  `Pagination received ${IDENTICAL_PAGE_LIMIT} identical pages in a row, each with fewer ` +
  'records than the page size that it asked for.';

const REAL_PAGE_SIZE =
  'If the pages are real data, set the page size that the listing asks for to the ' +
  "API's maximum page size.";

/** The guard's message for a listing without `total_pages_path`. */
const IDENTICAL_PAGES_MESSAGE =
  `${IDENTICAL_PAGES} The API may answer page numbers past the end with its last page: set ` +
  `total_pages_path to the page count that the API reports. ${REAL_PAGE_SIZE}`;

/** The guard's message for a listing with `total_pages_path`, which counts past the end. */
const IDENTICAL_PAGES_BEFORE_TOTAL_MESSAGE =
  `${IDENTICAL_PAGES} The API may answer page numbers past the end with its last page, and ` +
  'total_pages_path may name another count, such as the number of items: point it at the ' +
  `page count. ${REAL_PAGE_SIZE}`;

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

interface ShortPageRule {
  /** The most items a page has held so far. */
  readonly longestPage: number;
  /** Record a page of `served` items and return whether it is short. */
  isShort(served: number, requested: number): boolean;
}

/**
 * A page is short when it holds fewer items than both the size it asked for
 * and the longest page before it. The first page is never short, so a server
 * that caps its pages below the size asked for sets the length that later
 * pages are measured against, instead of ending the listing at its second page.
 */
function createShortPageRule(): ShortPageRule {
  let longestPage = 0;
  return {
    get longestPage() {
      return longestPage;
    },
    isShort(served, requested) {
      const short = served < Math.min(requested, longestPage);
      longestPage = Math.max(longestPage, served);
      return short;
    },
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
  const lengths = createShortPageRule();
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
      return served > 0 && !lengths.isShort(served, requested);
    },
  };
}

/**
 * Return whether a page is the `IDENTICAL_PAGE_LIMIT`th in a row with the same
 * records as the page before and fewer records than the page size it asked
 * for. A page of the full size resets the count, so an API that serves the
 * size it was asked for can repeat a page any number of times. Only a short
 * page is kept for the next comparison.
 */
function createIdenticalPageCounter(): (
  records: readonly unknown[],
  requested: number | undefined
) => boolean {
  let previousShortPage: readonly unknown[] | undefined;
  let identicalPages = 0;
  return (records, requested) => {
    const short = requested !== undefined && records.length < requested;
    const repeated =
      short && previousShortPage !== undefined && isDeepStrictEqual(records, previousShortPage);
    identicalPages = repeated ? identicalPages + 1 : 1;
    previousShortPage = short ? records : undefined;
    return identicalPages >= IDENTICAL_PAGE_LIMIT;
  };
}

export interface NumberedPage {
  /** The page number that the request asked for. */
  readonly page: number;
  /** Whether the page holds every record that the caller's record limit still wants. */
  readonly limitReached: boolean;
  /** Items in the page array, or `undefined` when the record path selects part of it. */
  readonly served: number | undefined;
  /** Records the page produced. */
  readonly records: readonly unknown[];
  /** The page size the request asked for, or `undefined` when it asked for none. */
  readonly requested: number | undefined;
}

export interface PageNumberListingOptions {
  /** The page count at `total_pages_path` on the first page. */
  readonly totalPages: number | undefined;
  /** Whether the first page continues the listing whatever it holds. */
  readonly probeAfterFirstPage: boolean;
  /** Whether the listing sends page requests ahead of the page that it reads. */
  readonly readsAhead: boolean;
  readonly warn: WarnFn;
}

export interface PageNumberProgress {
  /** The most items a page has held so far. */
  readonly longestPage: number;
  /**
   * Record the next page and return whether the listing may have another.
   * Fails the listing, before the caller emits the page, when the page is the
   * tenth identical short page in a row and the listing would read on.
   */
  next(page: NumberedPage): Promise<boolean>;
}

/**
 * Where a page-number listing ends. The page at `totalPages` and the page that
 * reaches the record limit end the listing, and so does a page without
 * records, except a first page when `probeAfterFirstPage` is set. With a page
 * total, every other page continues the listing. Without one, a short page
 * ends it, by the rule that offset listings use (`createShortPageRule`), so a
 * server that caps its pages below the size asked for is read in full. A
 * listing that asks for no page size has no short page, unless it reads
 * ahead: then a page shorter than the longest before it ends the listing
 * whatever size it asked for.
 *
 * A record path that selects part of a page has only a match count. That
 * listing ends at a page with fewer records than the size it asked for,
 * except the first page when `probeAfterFirstPage` is set, with or without a
 * page total.
 *
 * Reading past a page with fewer records than it asked for lets a server that
 * answers every page number past the end with its last page repeat that page
 * forever, or up to a page total that counts something else, such as items.
 * The tenth identical such page in a row fails the listing, unless the
 * listing ends at that page anyway. A server that changes the records of the
 * repeated page every time, such as with a timestamp, isn't caught: no rule
 * based on length can tell its full last page from the pages of a server that
 * caps its page size.
 */
export function createPageNumberProgress({
  totalPages,
  probeAfterFirstPage,
  readsAhead,
  warn,
}: PageNumberListingOptions): PageNumberProgress {
  const lengths = createShortPageRule();
  const isIdenticalPageLimit = createIdenticalPageCounter();
  let first = true;
  return {
    get longestPage() {
      return lengths.longestPage;
    },
    async next({ page, limitReached, served, records, requested }) {
      const wasFirst = first;
      first = false;
      const identicalPageLimit = isIdenticalPageLimit(records, requested);
      let more: boolean;
      if (records.length === 0) {
        more = wasFirst && probeAfterFirstPage;
      } else if (served === undefined) {
        more =
          requested === undefined ||
          records.length >= requested ||
          (wasFirst && probeAfterFirstPage);
      } else {
        const short = lengths.isShort(
          served,
          readsAhead ? Number.POSITIVE_INFINITY : (requested ?? 0)
        );
        more = !short || totalPages !== undefined;
      }
      if (limitReached || (totalPages !== undefined && page >= totalPages)) more = false;
      if (identicalPageLimit && more) {
        await failPagination(
          warn,
          totalPages === undefined ? IDENTICAL_PAGES_MESSAGE : IDENTICAL_PAGES_BEFORE_TOTAL_MESSAGE
        );
      }
      return more;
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
