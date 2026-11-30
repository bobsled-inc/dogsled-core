import { describe, expect, it, vi } from 'vitest';

import { paginateMcpTool } from '../../src/runtime/mcp-pagination.js';
import type { ApiResourceSpec } from '../../src/types/index.js';
import { makeResource } from '../helpers/fixtures.js';

/** More pages than the 10,000-page stop that pagination used to apply. */
const PAGES_PAST_OLD_CAP = 10_005;

/** Fails a test fast, instead of letting it spin, if pagination never stops. */
const CALL_LIMIT = PAGES_PAST_OLD_CAP + 10;

function countCall(calls: number): number {
  if (calls >= CALL_LIMIT) throw new Error(`pagination did not stop after ${CALL_LIMIT} calls`);
  return calls + 1;
}

type Arguments = Record<string, unknown> | undefined;
type McpPagination = NonNullable<ApiResourceSpec['extract']['pagination']>;

function toolResource(pagination: McpPagination): ApiResourceSpec {
  return makeResource({
    name: 'items',
    extract: { record_path: '$.items', pagination },
  }) as ApiResourceSpec;
}

const cursorPagination: McpPagination = {
  type: 'mcp_cursor',
  cursor_path: '$.next',
  cursor_argument: 'cursor',
};

function offsetPagination(limit: number): McpPagination {
  return {
    type: 'mcp_offset',
    offset_argument: 'offset',
    limit_argument: 'limit',
    limit_value: limit,
  };
}

function pageNumberPagination(perPage: number): McpPagination {
  return {
    type: 'mcp_page_number',
    page_argument: 'page',
    per_page_argument: 'per_page',
    per_page_value: perPage,
    start_page: 1,
  };
}

async function collectRecords(pages: AsyncIterable<{ records?: unknown[] }>): Promise<unknown[]> {
  const records: unknown[] = [];
  for await (const page of pages) records.push(...(page.records ?? []));
  return records;
}

/** Lets a stray prefetch call start before calls are counted. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('paginateMcpTool reads every page', () => {
  it('follows an MCP cursor past 10,000 pages', async () => {
    const warn = vi.fn(async () => undefined);
    let calls = 0;
    const fetcher = async (args: Arguments) => {
      calls = countCall(calls);
      const index = args?.['cursor'] === undefined ? 0 : Number(args['cursor']);
      const next = index + 1 < PAGES_PAST_OLD_CAP ? String(index + 1) : null;
      return { items: [{ id: index }], next };
    };

    let pages = 0;
    for await (const page of paginateMcpTool(toolResource(cursorPagination), fetcher, warn)) {
      expect(page.data).toMatchObject({ items: [{ id: pages }] });
      pages += 1;
    }
    await settle();

    expect(pages).toBe(PAGES_PAST_OLD_CAP);
    expect(calls).toBe(PAGES_PAST_OLD_CAP);
    expect(warn).not.toHaveBeenCalled();
  });

  it('reads to the end when a tool keeps one cursor while its records change', async () => {
    const warn = vi.fn(async () => undefined);
    let calls = 0;
    // A tool that pages through a server-side session under one handle.
    const fetcher = async () => {
      calls = countCall(calls);
      return { items: [{ id: calls }], next: calls < 50 ? 'session-1' : null };
    };

    const records = await collectRecords(
      paginateMcpTool(toolResource(cursorPagination), fetcher, warn)
    );

    expect(records).toHaveLength(50);
    expect(records.at(-1)).toEqual({ id: 50 });
    expect(warn).not.toHaveBeenCalled();
  });

  it('stops a stuck MCP cursor after three identical pages, without an extra call', async () => {
    const warn = vi.fn(async () => undefined);
    let calls = 0;
    const fetcher = async () => {
      calls = countCall(calls);
      return { items: [{ id: 1 }], next: 'stuck' };
    };

    const records = await collectRecords(
      paginateMcpTool(toolResource(cursorPagination), fetcher, warn)
    );
    await settle();

    expect(records).toEqual([{ id: 1 }]);
    expect(calls).toBe(3);
    expect(warn).toHaveBeenNthCalledWith(
      1,
      'Pagination skipped a page at cursor=stuck that returned the same records as the page before it'
    );
    expect(warn).toHaveBeenNthCalledWith(
      2,
      'Pagination stopped at cursor=stuck after the same records came back 3 times in a row'
    );
  });

  it('stops an MCP cursor after 10,000 empty pages in a row, without an extra call', async () => {
    const warn = vi.fn(async () => undefined);
    let calls = 0;
    const fetcher = async (args: Arguments) => {
      calls = countCall(calls);
      const index = args?.['cursor'] === undefined ? 0 : Number(args['cursor']);
      return { items: index === 0 ? [{ id: 0 }] : [], next: String(index + 1) };
    };

    const records = await collectRecords(
      paginateMcpTool(toolResource(cursorPagination), fetcher, warn)
    );
    await settle();

    expect(records).toEqual([{ id: 0 }]);
    expect(calls).toBe(1 + 10_000);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'Pagination stopped at cursor=10000 after 10000 empty pages in a row, although the tool kept returning a next page'
    );
  });

  it('follows MCP offsets past 10,000 pages', async () => {
    const warn = vi.fn(async () => undefined);
    let calls = 0;
    const fetcher = async (args: Arguments) => {
      calls = countCall(calls);
      const offset = Number(args?.['offset']);
      return { items: offset < PAGES_PAST_OLD_CAP ? [{ id: offset }] : [] };
    };

    const records = await collectRecords(
      paginateMcpTool(toolResource(offsetPagination(1)), fetcher, warn)
    );

    expect(records).toHaveLength(PAGES_PAST_OLD_CAP);
    expect(records.at(-1)).toEqual({ id: PAGES_PAST_OLD_CAP - 1 });
    expect(calls).toBe(PAGES_PAST_OLD_CAP + 1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('stops MCP offset paging without repeating a page when the tool ignores the offset', async () => {
    const warn = vi.fn(async () => undefined);
    let calls = 0;
    const fetcher = async () => {
      calls = countCall(calls);
      return { items: [{ id: 1 }, { id: 2 }] };
    };

    const records = await collectRecords(
      paginateMcpTool(toolResource(offsetPagination(2)), fetcher, warn)
    );

    expect(records).toEqual([{ id: 1 }, { id: 2 }]);
    expect(calls).toBe(3);
    expect(warn).toHaveBeenNthCalledWith(
      1,
      'Pagination skipped a page at offset=2 that returned the same records as the page before it'
    );
    expect(warn).toHaveBeenNthCalledWith(
      2,
      'Pagination stopped at offset=4 after the same records came back 3 times in a row, so the tool may be ignoring "offset"'
    );
  });

  it('stops when the tool keeps returning its last offset page past the end', async () => {
    const warn = vi.fn(async () => undefined);
    let calls = 0;
    const fetcher = async (args: Arguments) => {
      calls = countCall(calls);
      // Offsets past the end are clamped to the last page, so it repeats forever.
      const offset = Math.min(Number(args?.['offset']), 2);
      return { items: [{ id: offset }] };
    };

    const records = await collectRecords(
      paginateMcpTool(toolResource(offsetPagination(1)), fetcher, warn)
    );

    expect(records).toEqual([{ id: 0 }, { id: 1 }, { id: 2 }]);
    expect(calls).toBe(5);
    expect(warn).toHaveBeenLastCalledWith(
      'Pagination stopped at offset=4 after the same records came back 3 times in a row, so the tool may be ignoring "offset"'
    );
  });

  it('follows MCP page numbers past 10,000 pages', async () => {
    const warn = vi.fn(async () => undefined);
    let calls = 0;
    const fetcher = async (args: Arguments) => {
      calls = countCall(calls);
      const pageNumber = Number(args?.['page']);
      return { items: pageNumber <= PAGES_PAST_OLD_CAP ? [{ id: pageNumber }] : [] };
    };

    const records = await collectRecords(
      paginateMcpTool(toolResource(pageNumberPagination(1)), fetcher, warn)
    );

    expect(records).toHaveLength(PAGES_PAST_OLD_CAP);
    expect(records.at(-1)).toEqual({ id: PAGES_PAST_OLD_CAP });
    expect(calls).toBe(PAGES_PAST_OLD_CAP + 1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('stops MCP page-number paging without repeating a page when the tool ignores the page', async () => {
    const warn = vi.fn(async () => undefined);
    let calls = 0;
    const fetcher = async () => {
      calls = countCall(calls);
      return { items: [{ id: 1 }] };
    };

    const records = await collectRecords(
      paginateMcpTool(toolResource(pageNumberPagination(1)), fetcher, warn)
    );

    expect(records).toEqual([{ id: 1 }]);
    expect(calls).toBe(3);
    expect(warn).toHaveBeenLastCalledWith(
      'Pagination stopped at page=3 after the same records came back 3 times in a row, so the tool may be ignoring "page"'
    );
  });

  it('stops when the tool keeps returning its last numbered page past the end', async () => {
    const warn = vi.fn(async () => undefined);
    let calls = 0;
    const fetcher = async (args: Arguments) => {
      calls = countCall(calls);
      // Page numbers past the end are clamped to the last page, so it repeats forever.
      const pageNumber = Math.min(Number(args?.['page']), 3);
      return { items: [{ id: pageNumber }] };
    };

    const records = await collectRecords(
      paginateMcpTool(toolResource(pageNumberPagination(1)), fetcher, warn)
    );

    expect(records).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    expect(calls).toBe(5);
    expect(warn).toHaveBeenLastCalledWith(
      'Pagination stopped at page=5 after the same records came back 3 times in a row, so the tool may be ignoring "page"'
    );
  });
});
