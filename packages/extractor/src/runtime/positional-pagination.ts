/**
 * Offset and page-number pagination. The request for each page is known
 * before the page before it arrives, so a listing may send several at once
 * (`rate_limit.max_in_flight`).
 */

import type { HttpApiResourceSpec } from '../types/index.js';
import {
  createEmptyPageCounter,
  createOffsetProgress,
  failPagination,
  pageOf,
  PageWindow,
  type OffsetProgress,
  type WarnFn,
} from './page-progress.js';
import type { FetchedPage, PageFetcher, PageResult } from './pagination.js';
import { countPageItems, extractNumberValue, extractRecords } from './response-mapper.js';

const INPUT_TEMPLATE_RE = /^\s*\$\{\{\s*input\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}\s*$/;

function getDefaultPageSize(resource: HttpApiResourceSpec, paramName: string): number {
  const template = resource.api.query_params?.[paramName];
  if (template && !INPUT_TEMPLATE_RE.test(template)) {
    const numericValue = Number(template);
    return Number.isFinite(numericValue) ? numericValue : 100;
  }

  const inputMatch = typeof template === 'string' ? template.match(INPUT_TEMPLATE_RE) : null;
  if (!inputMatch?.[1]) {
    return 100;
  }

  const inputSchema = resource.input[inputMatch[1]];
  if (!inputSchema || inputSchema.default === undefined) {
    return 100;
  }

  const numericValue = Number(inputSchema.default);
  return Number.isFinite(numericValue) ? numericValue : 100;
}

function boundedPageSize(defaultPageSize: number, remainingRecords: number | undefined): number {
  return remainingRecords === undefined
    ? defaultPageSize
    : Math.max(1, Math.min(defaultPageSize, remainingRecords));
}

type OffsetPagination = Extract<HttpApiResourceSpec['extract']['pagination'], { type: 'offset' }>;

/** Where an offset listing stands. The page readers share and advance it. */
interface OffsetListing {
  readonly offsetParam: string;
  readonly limitParam: string;
  readonly defaultLimit: number;
  readonly totalPath: string | undefined;
  readonly progress: OffsetProgress;
  /** Counts pages without records in the order the listing emits them. */
  readonly tooManyEmptyPages: (recordCount: number) => boolean;
  readonly warn: WarnFn;
  /** Records the caller still wants, when it set a record limit. */
  remainingRecords: number | undefined;
  /** The item count at `total_path` on the first page. */
  total: number | undefined;
}

interface OffsetPageOutcome {
  /** Whether the listing may have another page. */
  more: boolean;
  /** The items in the page array, or `undefined` when `record_path` selects part of it. */
  served: number | undefined;
}

export async function* paginateOffset(
  pagination: OffsetPagination,
  resource: HttpApiResourceSpec,
  fetcher: PageFetcher,
  warn: WarnFn,
  recordLimit: number | undefined,
  maxInFlight: number
): AsyncGenerator<PageResult> {
  const limitParam = pagination.limit_param ?? 'limit';
  const listing: OffsetListing = {
    offsetParam: pagination.offset_param ?? 'offset',
    limitParam,
    defaultLimit: getDefaultPageSize(resource, limitParam),
    totalPath: pagination.total_path,
    progress: createOffsetProgress(recordLimit === undefined),
    tooManyEmptyPages: createEmptyPageCounter(),
    warn,
    remainingRecords: recordLimit,
    total: undefined,
  };

  const first = yield* readOffsetPage(listing, resource, fetcher, true);
  let more = first.more;
  // Offsets can be predicted only from the length of the whole page. A record
  // path that selects part of a page advances by the limit and ends at a page
  // with fewer records, so it reads one page at a time.
  if (more && maxInFlight > 1 && first.served !== undefined) {
    more = yield* readOffsetPagesAhead(listing, resource, fetcher, first.served, maxInFlight);
  }
  while (more) {
    ({ more } = yield* readOffsetPage(listing, resource, fetcher, false));
  }
}

/** Read the page at the listing's offset. */
async function* readOffsetPage(
  listing: OffsetListing,
  resource: HttpApiResourceSpec,
  fetcher: PageFetcher,
  first: boolean
): AsyncGenerator<PageResult, OffsetPageOutcome> {
  if (listing.total !== undefined && listing.progress.offset >= listing.total) {
    return { more: false, served: undefined };
  }

  const limit = boundedPageSize(listing.defaultLimit, listing.remainingRecords);
  const response = await fetcher({
    [listing.offsetParam]: listing.progress.offset,
    [listing.limitParam]: limit,
  });
  const served = countPageItems(response.data, resource);
  const more = yield* emitOffsetPage(listing, resource, response, served, limit, first);
  return { more, served };
}

/**
 * Emit the page at the listing's offset and advance the listing past it.
 * Returns whether the listing may have another page.
 */
async function* emitOffsetPage(
  listing: OffsetListing,
  resource: HttpApiResourceSpec,
  response: FetchedPage,
  served: number | undefined,
  limit: number,
  first: boolean
): AsyncGenerator<PageResult, boolean> {
  const records = extractRecords(response.data, resource);
  if (!first && (served ?? records.length) === 0) return false;

  const more = listing.progress.next({ served, records: records.length, requested: limit });
  if (listing.tooManyEmptyPages(records.length) && more) {
    await failPagination(
      listing.warn,
      'Pagination continued after 10,000 consecutive empty pages.'
    );
  }
  yield pageOf(response, records);

  if (first && listing.totalPath) {
    listing.total = extractNumberValue(response.data, listing.totalPath);
  }
  listing.remainingRecords =
    listing.remainingRecords === undefined
      ? undefined
      : Math.max(0, listing.remainingRecords - records.length);
  return more && listing.remainingRecords !== 0;
}

/**
 * Keep up to `maxInFlight` page requests running, at offsets one stride
 * apart, and emit the pages in order. The stride is the first page's length,
 * which is also the listing's offset after it. Returns whether the listing
 * may have another page.
 *
 * A page of any other length that doesn't end the listing, or one whose
 * length can't be counted, moves every page after it, so the requests already
 * sent may skip or repeat items. The listing then drops them and returns
 * true, and the caller reads on one page at a time from the offset after that
 * page.
 */
async function* readOffsetPagesAhead(
  listing: OffsetListing,
  resource: HttpApiResourceSpec,
  fetcher: PageFetcher,
  stride: number,
  maxInFlight: number
): AsyncGenerator<PageResult, boolean> {
  const window = new PageWindow<{ offset: number; limit: number }, FetchedPage>(
    ({ offset, limit }, signal) =>
      fetcher({ [listing.offsetParam]: offset, [listing.limitParam]: limit }, undefined, signal)
  );
  let nextOffset = stride;
  /** The records that the requests in the window are expected to return. */
  let expectedRecords = 0;

  try {
    while (true) {
      while (
        window.size < maxInFlight &&
        (listing.total === undefined || nextOffset < listing.total)
      ) {
        const wanted =
          listing.remainingRecords === undefined
            ? undefined
            : listing.remainingRecords - expectedRecords;
        if (wanted !== undefined && wanted <= 0) break;
        const limit = boundedPageSize(listing.defaultLimit, wanted);
        window.add({ offset: nextOffset, limit });
        nextOffset += stride;
        expectedRecords += Math.min(limit, stride);
      }
      if (window.size === 0) return false;

      const { request, response } = await window.next();
      expectedRecords -= Math.min(request.limit, stride);
      const served = countPageItems(response.data, resource);
      if (!(yield* emitOffsetPage(listing, resource, response, served, request.limit, false))) {
        return false;
      }
      if (served !== stride) return true;
    }
  } finally {
    window.cancel();
  }
}

export async function* paginatePageNumber(
  pagination: Extract<HttpApiResourceSpec['extract']['pagination'], { type: 'page_number' }>,
  resource: HttpApiResourceSpec,
  fetcher: PageFetcher,
  recordLimit: number | undefined,
  maxInFlight: number
): AsyncGenerator<PageResult> {
  const pageParam = pagination.page_param ?? 'page';
  const perPageParam = pagination.per_page_param;
  const defaultPerPage = perPageParam ? getDefaultPageSize(resource, perPageParam) : undefined;
  let remainingRecords = recordLimit;
  let perPage =
    defaultPerPage === undefined ? undefined : boundedPageSize(defaultPerPage, remainingRecords);
  let page = pagination.start_page ?? 1;

  const response = await fetcher({
    [pageParam]: page,
    ...(perPageParam && perPage !== undefined ? { [perPageParam]: perPage } : {}),
  });
  const firstRecords = extractRecords(response.data, resource);
  yield pageOf(response, firstRecords);

  const totalPages = pagination.total_pages_path
    ? extractNumberValue(response.data, pagination.total_pages_path)
    : undefined;

  if (recordLimit !== undefined) {
    remainingRecords = Math.max(0, recordLimit - firstRecords.length);
    if (
      firstRecords.length === 0 ||
      (perPage !== undefined && firstRecords.length < perPage) ||
      remainingRecords === 0
    ) {
      return;
    }
  }

  page += 1;
  // Reading ahead stops at a page shorter than the longest before it, which
  // needs the length of the whole page. A record path that selects part of a
  // page has only a match count, so it reads one page at a time.
  const firstPageLength = countPageItems(response.data, resource);
  if (maxInFlight > 1 && firstPageLength !== undefined) {
    yield* readPageNumbersAhead(
      {
        pageParam,
        perPageParam,
        defaultPerPage,
        totalPages,
        nextPage: page,
        longestPage: firstPageLength,
        remainingRecords,
      },
      resource,
      fetcher,
      maxInFlight
    );
    return;
  }
  while (true) {
    if (totalPages !== undefined && page > totalPages) {
      break;
    }

    perPage =
      defaultPerPage === undefined ? undefined : boundedPageSize(defaultPerPage, remainingRecords);
    const nextResponse = await fetcher({
      [pageParam]: page,
      ...(perPageParam && perPage !== undefined ? { [perPageParam]: perPage } : {}),
    });
    const records = extractRecords(nextResponse.data, resource);
    if (records.length === 0) {
      break;
    }
    yield pageOf(nextResponse, records);
    remainingRecords =
      remainingRecords === undefined ? undefined : Math.max(0, remainingRecords - records.length);
    page += 1;

    if ((perPage !== undefined && records.length < perPage) || remainingRecords === 0) {
      break;
    }
  }
}

interface PageNumberListing {
  readonly pageParam: string;
  readonly perPageParam: string | undefined;
  readonly defaultPerPage: number | undefined;
  readonly totalPages: number | undefined;
  nextPage: number;
  /** The most items that a page has held so far. */
  longestPage: number;
  remainingRecords: number | undefined;
}

/**
 * Keep up to `maxInFlight` page requests running, one page number apart, and
 * emit the pages in order. The listing ends after `total_pages_path`, at a
 * page without records, at the record limit, or at a page shorter than the
 * page size it asked for. Without `total_pages_path`, it also ends at a page
 * shorter than the longest page before it, counted in the page array that
 * `record_path` names. That rule also ends a listing on a server that answers
 * every page number past the end with its last page, as long as that page is
 * short.
 */
async function* readPageNumbersAhead(
  listing: PageNumberListing,
  resource: HttpApiResourceSpec,
  fetcher: PageFetcher,
  maxInFlight: number
): AsyncGenerator<PageResult> {
  const { pageParam, perPageParam, defaultPerPage, totalPages } = listing;
  const window = new PageWindow<
    { page: number; perPage: number | undefined; expectedRecords: number },
    FetchedPage
  >(({ page, perPage }, signal) =>
    fetcher(
      {
        [pageParam]: page,
        ...(perPageParam && perPage !== undefined ? { [perPageParam]: perPage } : {}),
      },
      undefined,
      signal
    )
  );
  /** The records that the requests in the window are expected to return. */
  let expectedRecords = 0;

  try {
    while (true) {
      while (
        window.size < maxInFlight &&
        (totalPages === undefined || listing.nextPage <= totalPages)
      ) {
        const wanted =
          listing.remainingRecords === undefined
            ? undefined
            : listing.remainingRecords - expectedRecords;
        if (wanted !== undefined && wanted <= 0) break;
        const perPage =
          defaultPerPage === undefined ? undefined : boundedPageSize(defaultPerPage, wanted);
        const expected = perPage ?? listing.longestPage;
        window.add({ page: listing.nextPage, perPage, expectedRecords: expected });
        listing.nextPage += 1;
        expectedRecords += expected;
      }
      if (window.size === 0) return;

      const { request, response } = await window.next();
      expectedRecords -= request.expectedRecords;
      const records = extractRecords(response.data, resource);
      if (records.length === 0) return;
      yield pageOf(response, records);

      listing.remainingRecords =
        listing.remainingRecords === undefined
          ? undefined
          : Math.max(0, listing.remainingRecords - records.length);
      // The longest-page rule only stands in for a missing total: with
      // `total_pages_path`, a short page in the middle doesn't end the listing.
      // A page whose array can't be counted skips the rule; its page number,
      // and those already requested, stay valid.
      const served = countPageItems(response.data, resource);
      if (
        (request.perPage !== undefined && records.length < request.perPage) ||
        (totalPages === undefined && served !== undefined && served < listing.longestPage) ||
        listing.remainingRecords === 0
      ) {
        return;
      }
      listing.longestPage = Math.max(listing.longestPage, served ?? 0);
    }
  } finally {
    window.cancel();
  }
}
