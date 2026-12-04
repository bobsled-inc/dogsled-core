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

function pageNumberPagination(perPage: number, totalPagesPath?: string): McpPagination {
  return {
    type: 'mcp_page_number',
    page_argument: 'page',
    per_page_argument: 'per_page',
    per_page_value: perPage,
    start_page: 1,
    ...(totalPagesPath === undefined ? {} : { total_pages_path: totalPagesPath }),
  };
}

/**
 * An MCP tool over `rowCount` rows that serves at most `cap` rows a page. With
 * `clamp`, it answers every page number past the end with its last page. With
 * `totalPages`, it reports that number as `total_pages`.
 */
function cappedPageTool(
  rowCount: number,
  cap: number,
  options: { clamp?: boolean; totalPages?: number } = {}
) {
  const pages: number[] = [];
  const fetcher = async (args: Arguments) => {
    if (pages.length >= 30) throw new Error('pagination did not stop');
    const size = Math.min(cap, Number(args?.['per_page']));
    const lastPage = Math.ceil(rowCount / size);
    const page = Number(args?.['page']);
    pages.push(page);
    const first = ((options.clamp ? Math.min(lastPage, page) : page) - 1) * size;
    const end = Math.min(rowCount, first + size);
    return {
      items: Array.from({ length: Math.max(0, end - first) }, (_, i) => ({ id: first + i })),
      ...(options.totalPages === undefined ? {} : { total_pages: options.totalPages }),
    };
  };
  return { pages, fetcher };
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

  it('preserves identical pages even when a tool reuses a session cursor', async () => {
    const warn = vi.fn(async () => undefined);
    const responses = [
      { items: [{ id: 1 }], next: 'session' },
      { items: [{ id: 1 }], next: 'session' },
      { items: [{ id: 1 }], next: 'session' },
      { items: [{ id: 2 }], next: null },
    ];
    let calls = 0;
    const fetcher = async () => responses[calls++];

    const records = await collectRecords(
      paginateMcpTool(toolResource(cursorPagination), fetcher, warn)
    );
    await settle();

    expect(records).toEqual([{ id: 1 }, { id: 1 }, { id: 1 }, { id: 2 }]);
    expect(calls).toBe(4);
    expect(warn).not.toHaveBeenCalled();
  });

  it('fails a continuing MCP cursor after 10,000 empty pages without a further prefetch', async () => {
    const warn = vi.fn(async () => undefined);
    let calls = 0;
    const fetcher = async (args: Arguments) => {
      calls = countCall(calls);
      const index = args?.['cursor'] === undefined ? 0 : Number(args['cursor']);
      return { items: index === 0 ? [{ id: 0 }] : [], next: String(index + 1) };
    };

    await expect(
      collectRecords(paginateMcpTool(toolResource(cursorPagination), fetcher, warn))
    ).rejects.toThrow('Pagination continued after 10,000 consecutive empty pages.');
    await settle();
    expect(calls).toBe(10_001);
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

  it('reads every MCP row when the tool serves fewer rows than limit_value', async () => {
    const warn = vi.fn(async () => undefined);
    const offsets: number[] = [];
    const fetcher = async (args: Arguments) => {
      const offset = Number(args?.['offset']);
      offsets.push(offset);
      if (offsets.length > 20) throw new Error('pagination did not stop');
      const end = Math.min(5, offset + 2);
      return {
        items: Array.from({ length: Math.max(0, end - offset) }, (_, i) => ({ id: offset + i })),
      };
    };

    const records = await collectRecords(
      paginateMcpTool(toolResource(offsetPagination(4)), fetcher, warn)
    );

    expect(records).toEqual([0, 1, 2, 3, 4].map((id) => ({ id })));
    expect(offsets).toEqual([0, 2, 4]);
  });

  it('advances MCP offsets by limit_value when the record path selects part of a page', async () => {
    const warn = vi.fn(async () => undefined);
    const items = Array.from({ length: 12 }, (_, id) => ({ id, kind: id % 2 === 0 ? 'a' : 'b' }));
    const offsets: number[] = [];
    const fetcher = async (args: Arguments) => {
      const offset = Number(args?.['offset']);
      offsets.push(offset);
      if (offsets.length > 20) throw new Error('pagination did not stop');
      return { items: items.slice(offset, offset + 4) };
    };
    const resource = makeResource({
      name: 'items',
      extract: { record_path: "$.items[?(@.kind=='a')]", pagination: offsetPagination(4) },
    }) as ApiResourceSpec;

    const records = await collectRecords(paginateMcpTool(resource, fetcher, warn));
    const recordIds = records.map((record) => (record as { id: number }).id);

    expect(offsets.slice(0, 2)).toEqual([0, 4]);
    expect(new Set(recordIds).size).toBe(recordIds.length);
  });

  it('fails when MCP offsets continue after 10,000 consecutive empty pages', async () => {
    const warn = vi.fn(async () => undefined);
    let calls = 0;
    const fetcher = async () => {
      calls = countCall(calls);
      return { items: [null] };
    };

    await expect(
      collectRecords(paginateMcpTool(toolResource(offsetPagination(1)), fetcher, warn))
    ).rejects.toThrow('Pagination continued after 10,000 consecutive empty pages.');
    expect(calls).toBe(10_000);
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

  it.each([
    ['without', undefined],
    ['with', 4],
  ])(
    'reads every MCP page %s total_pages_path when the tool serves fewer rows than per_page_value',
    async (_kind, totalPages) => {
      const warn = vi.fn(async () => undefined);
      const tool = cappedPageTool(14, 4, { totalPages });
      const totalPagesPath = totalPages === undefined ? undefined : '$.total_pages';

      const records = await collectRecords(
        paginateMcpTool(toolResource(pageNumberPagination(10, totalPagesPath)), tool.fetcher, warn)
      );

      expect(records).toEqual(Array.from({ length: 14 }, (_, id) => ({ id })));
      expect(tool.pages).toEqual([1, 2, 3, 4]);
    }
  );

  it.each([
    [
      'without total_pages_path',
      undefined,
      'The API may answer page numbers past the end with its last page: set total_pages_path ' +
        'to the page count that the API reports.',
    ],
    [
      'before a total_pages_path that counts items',
      20,
      'The API may answer page numbers past the end with its last page, and total_pages_path ' +
        'may name another count, such as the number of items: point it at the page count.',
    ],
  ])(
    'fails an MCP page-number listing %s on a tool that repeats its full last page',
    async (_kind, totalPages, cause) => {
      const message =
        'Pagination received 10 identical pages in a row, each with fewer records than the ' +
        `page size that it asked for. ${cause} If the pages are real data, set the page size ` +
        "that the listing asks for to the API's maximum page size.";
      const warn = vi.fn(async () => undefined);
      // 20 rows in pages of 4, and every page number after 5 returns page 5 again.
      const tool = cappedPageTool(20, 4, { clamp: true, totalPages });
      const totalPagesPath = totalPages === undefined ? undefined : '$.total_pages';

      await expect(
        collectRecords(
          paginateMcpTool(
            toolResource(pageNumberPagination(10, totalPagesPath)),
            tool.fetcher,
            warn
          )
        )
      ).rejects.toThrow(message);
      expect(warn).toHaveBeenCalledWith(message);
      // Page 14 is the tenth page in a row that repeats page 5.
      expect(tool.pages).toHaveLength(14);
    }
  );

  it('reads an MCP listing whose tenth identical short page is its declared last page', async () => {
    const warn = vi.fn(async () => undefined);
    const pages: number[] = [];
    const fetcher = async (args: Arguments) => {
      pages.push(Number(args?.['page']));
      return { items: [{ status: 'open' }, { status: 'open' }], total_pages: 10 };
    };

    const records = await collectRecords(
      paginateMcpTool(toolResource(pageNumberPagination(10, '$.total_pages')), fetcher, warn)
    );

    expect(records).toHaveLength(20);
    expect(pages).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([offsetPagination(1), pageNumberPagination(1)])(
    'preserves identical records from distinct numbered MCP pages',
    async (pagination) => {
      const warn = vi.fn(async () => undefined);
      const responses = [[{ id: 1 }], [{ id: 1 }], [{ id: 2 }], []];
      let calls = 0;
      const fetcher = async () => ({ items: responses[calls++] });
      const records = await collectRecords(
        paginateMcpTool(toolResource(pagination), fetcher, warn)
      );

      expect(records).toEqual([{ id: 1 }, { id: 1 }, { id: 2 }]);
      expect(calls).toBe(4);
      expect(warn).not.toHaveBeenCalled();
    }
  );
});
