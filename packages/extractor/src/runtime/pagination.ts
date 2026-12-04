/**
 * Pagination strategies for extractor resources.
 */

import { isSameOrigin } from '../framework/core/index.js';

import type { ApiIntegrationSpec, HttpApiResourceSpec } from '../types/index.js';
import type { ClientResponse } from './client.js';
import {
  createCycleDetector,
  createEmptyPageCounter,
  failPagination,
  pageOf,
  type WarnFn,
} from './page-progress.js';
import { paginateOffset, paginatePageNumber } from './positional-pagination.js';
import { extractCursorValue, extractRecords } from './response-mapper.js';

export type { WarnFn } from './page-progress.js';

export interface PageResult {
  data: unknown;
  headers: Headers;
  status: number;
  /** Pre-extracted records when available (avoids re-extraction by caller). */
  records?: unknown[];
  /** The request input that produced the page, when the fetcher reports it. */
  input?: Readonly<Record<string, unknown>>;
}

/** A page response, with the request input that produced it when the fetcher reports it. */
export interface FetchedPage extends ClientResponse {
  input?: Readonly<Record<string, unknown>>;
}

/**
 * Fetches one page. A request that a listing sends ahead of the page it reads
 * next gets a `signal`, which aborts when the listing no longer needs the page.
 */
export type PageFetcher = (
  params?: Record<string, string | number | boolean>,
  url?: string,
  signal?: AbortSignal
) => Promise<FetchedPage>;

/** The signal for a page request: the caller's signal and the page's own, when there is one. */
export function pageRequestSignal(
  callerSignal: AbortSignal | undefined,
  pageSignal: AbortSignal | undefined
): AbortSignal | undefined {
  if (!pageSignal) return callerSignal;
  return callerSignal ? AbortSignal.any([callerSignal, pageSignal]) : pageSignal;
}

export interface PaginateOptions {
  baseUrl?: string;
  recordLimit?: number;
}

/** The page requests that one listing may have in flight: `rate_limit.max_in_flight`, or 1. */
function maxPageRequestsInFlight(integration: ApiIntegrationSpec): number {
  return integration.transport.type === 'http'
    ? (integration.transport.rate_limit?.max_in_flight ?? 1)
    : 1;
}

function getHttpBaseUrl(integration: ApiIntegrationSpec): string {
  if (integration.transport.type === 'http') {
    return integration.transport.base_url;
  }
  throw new Error(`paginate() requires an HTTP integration, got "${integration.transport.type}".`);
}

export async function* paginate(
  integration: ApiIntegrationSpec,
  resource: HttpApiResourceSpec,
  fetcher: PageFetcher,
  warn: WarnFn,
  options?: PaginateOptions
): AsyncGenerator<PageResult> {
  if (options?.recordLimit !== undefined) {
    if (!Number.isSafeInteger(options.recordLimit) || options.recordLimit <= 0) {
      throw new Error('paginate() recordLimit must be a positive integer.');
    }
  }

  const pagination = resource.extract?.pagination;

  if (!pagination || pagination.type === 'none') {
    yield pageOf(await fetcher());
    return;
  }

  switch (pagination.type) {
    case 'link_header':
      yield* paginateLinkHeader(
        resource,
        fetcher,
        options?.baseUrl ?? getHttpBaseUrl(integration),
        warn
      );
      break;
    case 'cursor':
      yield* paginateCursor(pagination, resource, fetcher, warn);
      break;
    case 'offset':
      yield* paginateOffset(
        pagination,
        resource,
        fetcher,
        warn,
        options?.recordLimit,
        maxPageRequestsInFlight(integration)
      );
      break;
    case 'page_number':
      yield* paginatePageNumber(
        pagination,
        resource,
        fetcher,
        warn,
        options?.recordLimit,
        maxPageRequestsInFlight(integration)
      );
      break;
    case 'next_url':
      yield* paginateNextUrl(
        pagination,
        resource,
        options?.baseUrl ?? getHttpBaseUrl(integration),
        fetcher,
        warn
      );
      break;
    case 'mcp_cursor':
    case 'mcp_offset':
    case 'mcp_page_number':
      throw new Error(
        `Pagination type "${pagination.type}" is only supported for MCP resources. Use paginateMcpTool() instead.`
      );
    default: {
      const _exhaustive: never = pagination;
      throw new Error(`Unknown pagination type: ${(_exhaustive as { type: string }).type}`);
    }
  }
}

function parseLinkHeader(headers: Headers): string | null {
  const header = headers.get('link');
  if (!header) {
    return null;
  }

  for (const link of header.split(',')) {
    const match = link.match(/<([^>]+)>;\s*rel="next"/);
    if (match?.[1]) {
      return match[1];
    }
  }

  return null;
}

async function* paginateByUrl(
  resource: HttpApiResourceSpec,
  fetcher: PageFetcher,
  baseUrl: string,
  warn: WarnFn,
  nextUrlResolver: (response: ClientResponse) => string | null
): AsyncGenerator<PageResult> {
  const isCycle = createCycleDetector();
  const tooManyEmptyPages = createEmptyPageCounter();
  let response = await fetcher();
  while (true) {
    const nextUrl = nextUrlResolver(response);
    const records = extractRecords(response.data, resource);
    if (tooManyEmptyPages(records.length) && nextUrl) {
      await failPagination(warn, 'Pagination continued after 10,000 consecutive empty pages.');
    }
    yield pageOf(response, records);
    if (!nextUrl) return;

    const absoluteNextUrl = new URL(nextUrl, baseUrl).toString();
    if (!isSameOrigin(absoluteNextUrl, baseUrl)) {
      await failPagination(warn, 'The pagination URL has a different origin.');
    }
    if (isCycle(absoluteNextUrl)) {
      await failPagination(warn, 'Pagination repeated an HTTP next URL.');
    }
    response = await fetcher(undefined, absoluteNextUrl);
  }
}

async function* paginateLinkHeader(
  resource: HttpApiResourceSpec,
  fetcher: PageFetcher,
  baseUrl: string,
  warn: WarnFn
): AsyncGenerator<PageResult> {
  yield* paginateByUrl(resource, fetcher, baseUrl, warn, (response) =>
    parseLinkHeader(response.headers)
  );
}

async function* paginateCursor(
  pagination: Extract<HttpApiResourceSpec['extract']['pagination'], { type: 'cursor' }>,
  resource: HttpApiResourceSpec,
  fetcher: PageFetcher,
  warn: WarnFn
): AsyncGenerator<PageResult> {
  const isCycle = createCycleDetector();
  const tooManyEmptyPages = createEmptyPageCounter();
  let response = await fetcher();
  while (true) {
    const cursor = extractCursorValue(response.data, pagination.cursor_path);
    const records = extractRecords(response.data, resource);
    if (tooManyEmptyPages(records.length) && cursor) {
      await failPagination(warn, 'Pagination continued after 10,000 consecutive empty pages.');
    }
    yield pageOf(response, records);
    if (!cursor) return;

    if (isCycle(cursor)) {
      await failPagination(warn, 'Pagination repeated an HTTP cursor.');
    }
    response = await fetcher({ [pagination.cursor_param]: cursor });
  }
}

async function* paginateNextUrl(
  pagination: Extract<HttpApiResourceSpec['extract']['pagination'], { type: 'next_url' }>,
  resource: HttpApiResourceSpec,
  baseUrl: string,
  fetcher: PageFetcher,
  warn: WarnFn
): AsyncGenerator<PageResult> {
  yield* paginateByUrl(resource, fetcher, baseUrl, warn, (response) =>
    extractCursorValue(response.data, pagination.next_url_path)
  );
}
