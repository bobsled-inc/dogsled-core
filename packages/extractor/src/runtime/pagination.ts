/**
 * Pagination strategies for extractor resources.
 */

import { isSameOrigin } from '../framework/core/index.js';

import type { ApiIntegrationSpec, HttpApiResourceSpec } from '../types/index.js';
import type { ClientResponse } from './client.js';
import {
  createCycleDetector,
  createEmptyPageCounter,
  createOffsetProgress,
  failPagination,
  type WarnFn,
} from './page-progress.js';
import {
  countPageItems,
  extractCursorValue,
  extractNumberValue,
  extractRecords,
} from './response-mapper.js';

export type { WarnFn } from './page-progress.js';

const INPUT_TEMPLATE_RE = /^\s*\$\{\{\s*input\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}\s*$/;

export interface PageResult {
  data: unknown;
  headers: Headers;
  status: number;
  /** Pre-extracted records when available (avoids re-extraction by caller). */
  records?: unknown[];
}

export type PageFetcher = (
  params?: Record<string, string | number | boolean>,
  url?: string
) => Promise<ClientResponse>;

export interface PaginateOptions {
  baseUrl?: string;
  recordLimit?: number;
}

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

function pageOf(response: ClientResponse, records: unknown[]): PageResult {
  return { data: response.data, headers: response.headers, status: response.status, records };
}

function getHttpBaseUrl(integration: ApiIntegrationSpec): string {
  if (integration.transport.type === 'http') {
    return integration.transport.base_url;
  }
  throw new Error(`paginate() requires an HTTP integration, got "${integration.transport.type}".`);
}

function boundedPageSize(defaultPageSize: number, remainingRecords: number | undefined): number {
  return remainingRecords === undefined
    ? defaultPageSize
    : Math.max(1, Math.min(defaultPageSize, remainingRecords));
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
    const response = await fetcher();
    yield { data: response.data, headers: response.headers, status: response.status };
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
      yield* paginateOffset(pagination, resource, fetcher, warn, options?.recordLimit);
      break;
    case 'page_number':
      yield* paginatePageNumber(pagination, resource, fetcher, options?.recordLimit);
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

async function* paginateOffset(
  pagination: Extract<HttpApiResourceSpec['extract']['pagination'], { type: 'offset' }>,
  resource: HttpApiResourceSpec,
  fetcher: PageFetcher,
  warn: WarnFn,
  recordLimit?: number
): AsyncGenerator<PageResult> {
  const offsetParam = pagination.offset_param ?? 'offset';
  const limitParam = pagination.limit_param ?? 'limit';
  const defaultLimit = getDefaultPageSize(resource, limitParam);
  const progress = createOffsetProgress(recordLimit === undefined);
  const tooManyEmptyPages = createEmptyPageCounter();
  let remainingRecords = recordLimit;
  let total: number | undefined;

  for (let first = true; ; first = false) {
    if (total !== undefined && progress.offset >= total) return;

    const limit = boundedPageSize(defaultLimit, remainingRecords);
    const response = await fetcher({ [offsetParam]: progress.offset, [limitParam]: limit });
    const served = countPageItems(response.data, resource);
    const records = extractRecords(response.data, resource);
    if (!first && (served ?? records.length) === 0) return;

    const more = progress.next({ served, records: records.length, requested: limit });
    if (tooManyEmptyPages(records.length) && more) {
      await failPagination(warn, 'Pagination continued after 10,000 consecutive empty pages.');
    }
    yield pageOf(response, records);

    if (first && pagination.total_path) {
      total = extractNumberValue(response.data, pagination.total_path);
    }
    remainingRecords =
      remainingRecords === undefined ? undefined : Math.max(0, remainingRecords - records.length);
    if (!more || remainingRecords === 0) return;
  }
}

async function* paginatePageNumber(
  pagination: Extract<HttpApiResourceSpec['extract']['pagination'], { type: 'page_number' }>,
  resource: HttpApiResourceSpec,
  fetcher: PageFetcher,
  recordLimit?: number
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
