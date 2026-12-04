import {
  countPageItems,
  extractCursorValue,
  extractNumberValue,
  extractRecords,
} from './response-mapper.js';
import {
  createEmptyPageCounter,
  createOffsetProgress,
  createPageNumberProgress,
  failPagination,
  type WarnFn,
} from './page-progress.js';
import type { PageResult } from './pagination.js';

import type { ApiResourceSpec as ResourceSpec } from '../types/index.js';

export type McpPageFetcher = (argumentOverrides?: Record<string, unknown>) => Promise<unknown>;

export async function* paginateMcpTool(
  resource: ResourceSpec,
  fetcher: McpPageFetcher,
  warn: WarnFn,
  options: { prefetchCursor?: boolean } = {}
): AsyncGenerator<PageResult> {
  const pagination = resource.extract.pagination;

  if (!pagination || pagination.type === 'none') {
    yield { data: await fetcher(), headers: new Headers(), status: 200 };
    return;
  }

  switch (pagination.type) {
    case 'mcp_cursor':
      yield* paginateMcpCursor(
        pagination,
        resource,
        fetcher,
        warn,
        options.prefetchCursor !== false
      );
      return;
    case 'mcp_offset':
      yield* paginateMcpOffset(pagination, resource, fetcher, warn);
      return;
    case 'mcp_page_number':
      yield* paginateMcpPageNumber(pagination, resource, fetcher, warn);
      return;
    case 'link_header':
    case 'cursor':
    case 'offset':
    case 'page_number':
    case 'next_url':
      throw new Error(
        `Pagination type "${pagination.type}" is not supported for MCP resources. Use "mcp_cursor", "mcp_offset", "mcp_page_number", or omit pagination.`
      );
    default: {
      const _exhaustive: never = pagination;
      throw new Error(`Unknown pagination type: ${(_exhaustive as { type: string }).type}`);
    }
  }
}

async function* paginateMcpCursor(
  pagination: Extract<ResourceSpec['extract']['pagination'], { type: 'mcp_cursor' }>,
  resource: ResourceSpec,
  fetcher: McpPageFetcher,
  warn: WarnFn,
  prefetch: boolean
): AsyncGenerator<PageResult> {
  let prefetchPromise: Promise<unknown | null> | null = null;
  // Some tools use one cursor as a session handle for all pages.
  const tooManyEmptyPages = createEmptyPageCounter();
  let data = await fetcher();
  let records = extractRecords(data, resource);
  let cursor = extractCursorValue(data, pagination.cursor_path);
  tooManyEmptyPages(records.length);

  if (cursor && prefetch) {
    // Prefetch is single-attempt: catch errors and return null so the main
    // path can retry via the retried fetcher when the result is consumed.
    prefetchPromise = fetcher({ [pagination.cursor_argument]: cursor }).catch(() => null);
  }

  yield { data, headers: new Headers(), status: 200, records };

  while (cursor) {
    // If prefetch succeeded, use it; if it failed (null), fall back to a fresh fetch
    const prefetched = prefetchPromise ? await prefetchPromise : null;
    data = prefetched ?? (await fetcher({ [pagination.cursor_argument]: cursor }));
    prefetchPromise = null;

    records = extractRecords(data, resource);
    cursor = extractCursorValue(data, pagination.cursor_path);
    if (tooManyEmptyPages(records.length) && cursor) {
      await failPagination(warn, 'Pagination continued after 10,000 consecutive empty pages.');
    }
    if (cursor && prefetch) {
      prefetchPromise = fetcher({ [pagination.cursor_argument]: cursor }).catch(() => null);
    }

    yield { data, headers: new Headers(), status: 200, records };
  }
}

async function* paginateMcpOffset(
  pagination: Extract<ResourceSpec['extract']['pagination'], { type: 'mcp_offset' }>,
  resource: ResourceSpec,
  fetcher: McpPageFetcher,
  warn: WarnFn
): AsyncGenerator<PageResult> {
  const offsetArg = pagination.offset_argument;
  const limitArg = pagination.limit_argument;
  const limit = pagination.limit_value;
  const progress = createOffsetProgress(true);
  const tooManyEmptyPages = createEmptyPageCounter();
  let total: number | undefined;

  for (let first = true; ; first = false) {
    if (total !== undefined && progress.offset >= total) return;

    const data = await fetcher({ [offsetArg]: progress.offset, [limitArg]: limit });
    const served = countPageItems(data, resource);
    const records = extractRecords(data, resource);
    if (!first && (served ?? records.length) === 0) return;

    const more = progress.next({ served, records: records.length, requested: limit });
    if (tooManyEmptyPages(records.length) && more) {
      await failPagination(warn, 'Pagination continued after 10,000 consecutive empty pages.');
    }
    yield { data, headers: new Headers(), status: 200, records };

    if (first && pagination.total_path) {
      total = extractNumberValue(data, pagination.total_path);
    }
    if (!more) return;
  }
}

async function* paginateMcpPageNumber(
  pagination: Extract<ResourceSpec['extract']['pagination'], { type: 'mcp_page_number' }>,
  resource: ResourceSpec,
  fetcher: McpPageFetcher,
  warn: WarnFn
): AsyncGenerator<PageResult> {
  const pageArg = pagination.page_argument;
  const perPageArg = pagination.per_page_argument;
  const perPage = pagination.per_page_value;
  let currentPage = pagination.start_page;

  const data = await fetcher({ [pageArg]: currentPage, [perPageArg]: perPage });
  const firstRecords = extractRecords(data, resource);
  const totalPages = pagination.total_pages_path
    ? extractNumberValue(data, pagination.total_pages_path)
    : undefined;
  const progress = createPageNumberProgress({
    totalPages,
    probeAfterFirstPage: true,
    readsAhead: false,
    warn,
  });
  let more = await progress.next({
    page: currentPage,
    limitReached: false,
    served: countPageItems(data, resource),
    records: firstRecords,
    requested: perPage,
  });
  yield { data, headers: new Headers(), status: 200, records: firstRecords };

  currentPage += 1;
  while (more) {
    const nextData = await fetcher({ [pageArg]: currentPage, [perPageArg]: perPage });
    const records = extractRecords(nextData, resource);
    more = await progress.next({
      page: currentPage,
      limitReached: false,
      served: countPageItems(nextData, resource),
      records,
      requested: perPage,
    });
    if (records.length === 0) return;
    yield { data: nextData, headers: new Headers(), status: 200, records };
    currentPage += 1;
  }
}
