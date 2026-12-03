import { describe, expect, it, vi } from 'vitest';

import { paginate } from '../../src/runtime/pagination.js';
import {
  makeProvider as makeBaseProvider,
  makeResource as makeBaseResource,
} from '../helpers/fixtures.js';

const warn = vi.fn(async () => undefined);

describe('paginate', () => {
  it('yields a single page when pagination is disabled', async () => {
    const headers = new Headers();
    const fetcher = vi.fn().mockResolvedValue({
      data: [{ id: 1 }],
      headers,
      status: 200,
    });

    const pages = [];
    for await (const page of paginate(makeProvider(), makeResource(), fetcher, warn)) {
      pages.push(page);
    }

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(pages).toEqual([{ data: [{ id: 1 }], headers, status: 200 }]);
  });

  it('follows cursor pagination until the cursor disappears', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce({
        data: { items: [{ id: 1 }], next_cursor: 'abc' },
        headers: new Headers(),
        status: 200,
      })
      .mockResolvedValueOnce({
        data: { items: [{ id: 2 }], next_cursor: null },
        headers: new Headers(),
        status: 200,
      });

    const pages = [];
    for await (const page of paginate(
      makeProvider(),
      makeResource({
        extract: {
          record_path: '$.items',
          pagination: {
            type: 'cursor',
            cursor_path: '$.next_cursor',
            cursor_param: 'cursor',
          },
        },
      }),
      fetcher,
      warn
    )) {
      pages.push(page.data);
    }

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenNthCalledWith(1);
    expect(fetcher).toHaveBeenNthCalledWith(2, { cursor: 'abc' });
    expect(pages).toEqual([
      { items: [{ id: 1 }], next_cursor: 'abc' },
      { items: [{ id: 2 }], next_cursor: null },
    ]);
  });

  it('follows link_header pagination until no next link', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce({
        data: [{ id: 1 }],
        headers: new Headers({
          link: '<https://api.example.com/items?page=2>; rel="next"',
        }),
        status: 200,
      })
      .mockResolvedValueOnce({
        data: [{ id: 2 }],
        headers: new Headers(),
        status: 200,
      });

    const pages = [];
    for await (const page of paginate(
      makeProvider(),
      makeResource({
        extract: {
          record_path: '$',
          pagination: { type: 'link_header' },
        },
      }),
      fetcher,
      warn
    )) {
      pages.push(page.data);
    }

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenNthCalledWith(2, undefined, 'https://api.example.com/items?page=2');
    expect(pages).toEqual([[{ id: 1 }], [{ id: 2 }]]);
  });

  it('fails a listing whose next link is outside the configured origin', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce({
      data: [{ id: 1 }],
      headers: new Headers({
        link: '<https://other.example.com/next>; rel="next"',
      }),
      status: 200,
    });
    const pages = paginate(
      makeProvider(),
      makeResource({
        extract: {
          record_path: '$',
          pagination: { type: 'link_header' },
        },
      }),
      fetcher,
      warn
    );

    await expect(collectRecords(pages)).rejects.toThrow(
      'The pagination URL has a different origin.'
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('follows offset pagination until records are exhausted', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce({
        data: [{ id: 1 }, { id: 2 }],
        headers: new Headers(),
        status: 200,
      })
      .mockResolvedValueOnce({
        data: [{ id: 3 }],
        headers: new Headers(),
        status: 200,
      });

    const pages = [];
    for await (const page of paginate(
      makeProvider(),
      makeResource({
        api: {
          endpoint: '/issues',
          method: 'GET',
          query_params: { limit: '2' },
        },
        extract: {
          record_path: '$',
          pagination: { type: 'offset', offset_param: 'offset', limit_param: 'limit' },
        },
      }),
      fetcher,
      warn
    )) {
      pages.push(page.data);
    }

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenNthCalledWith(1, { offset: 0, limit: 2 });
    expect(fetcher).toHaveBeenNthCalledWith(2, { offset: 2, limit: 2 });
    expect(pages).toEqual([[{ id: 1 }, { id: 2 }], [{ id: 3 }]]);
  });

  it('bounds offset page size by the remaining record limit', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce({
        data: [{ id: 1 }, { id: 2 }],
        headers: new Headers(),
        status: 200,
      })
      .mockResolvedValueOnce({
        data: [{ id: 3 }],
        headers: new Headers(),
        status: 200,
      });

    const pages = [];
    for await (const page of paginate(
      makeProvider(),
      makeResource({
        api: {
          endpoint: '/issues',
          method: 'GET',
          query_params: { limit: '2' },
        },
        extract: {
          record_path: '$',
          pagination: { type: 'offset', offset_param: 'offset', limit_param: 'limit' },
        },
      }),
      fetcher,
      warn,
      { recordLimit: 3 }
    )) {
      pages.push(page.records);
    }

    expect(fetcher).toHaveBeenNthCalledWith(1, { offset: 0, limit: 2 });
    expect(fetcher).toHaveBeenNthCalledWith(2, { offset: 2, limit: 1 });
    expect(pages).toEqual([[{ id: 1 }, { id: 2 }], [{ id: 3 }]]);
  });

  it('follows page_number pagination until records are exhausted', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce({
        data: [{ id: 1 }, { id: 2 }],
        headers: new Headers(),
        status: 200,
      })
      .mockResolvedValueOnce({
        data: [{ id: 3 }],
        headers: new Headers(),
        status: 200,
      });

    const pages = [];
    for await (const page of paginate(
      makeProvider(),
      makeResource({
        api: {
          endpoint: '/issues',
          method: 'GET',
          query_params: { per_page: '2' },
        },
        extract: {
          record_path: '$',
          pagination: { type: 'page_number', page_param: 'page', per_page_param: 'per_page' },
        },
      }),
      fetcher,
      warn
    )) {
      pages.push(page.data);
    }

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenNthCalledWith(1, { page: 1, per_page: 2 });
    expect(fetcher).toHaveBeenNthCalledWith(2, { page: 2, per_page: 2 });
    expect(pages).toEqual([[{ id: 1 }, { id: 2 }], [{ id: 3 }]]);
  });

  it('bounds page-number page size by the remaining record limit', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce({
        data: [{ id: 1 }, { id: 2 }],
        headers: new Headers(),
        status: 200,
      })
      .mockResolvedValueOnce({
        data: [{ id: 3 }],
        headers: new Headers(),
        status: 200,
      });

    const pages = [];
    for await (const page of paginate(
      makeProvider(),
      makeResource({
        api: {
          endpoint: '/issues',
          method: 'GET',
          query_params: { per_page: '2' },
        },
        extract: {
          record_path: '$',
          pagination: { type: 'page_number', page_param: 'page', per_page_param: 'per_page' },
        },
      }),
      fetcher,
      warn,
      { recordLimit: 3 }
    )) {
      pages.push(page.records);
    }

    expect(fetcher).toHaveBeenNthCalledWith(1, { page: 1, per_page: 2 });
    expect(fetcher).toHaveBeenNthCalledWith(2, { page: 2, per_page: 1 });
    expect(pages).toEqual([[{ id: 1 }, { id: 2 }], [{ id: 3 }]]);
  });

  it('stops offset pagination when empty page returned', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce({
        data: [{ id: 1 }],
        headers: new Headers(),
        status: 200,
      })
      .mockResolvedValueOnce({
        data: [],
        headers: new Headers(),
        status: 200,
      });

    const pages = [];
    for await (const page of paginate(
      makeProvider(),
      makeResource({
        api: {
          endpoint: '/issues',
          method: 'GET',
          query_params: { limit: '100' },
        },
        extract: {
          record_path: '$',
          pagination: { type: 'offset', offset_param: 'offset', limit_param: 'limit' },
        },
      }),
      fetcher,
      warn
    )) {
      pages.push(page.data);
    }

    // Only first page yielded; empty second page terminates without being yielded
    expect(pages).toHaveLength(1);
  });
});

/** More pages than the 10,000-page stop that pagination used to apply. */
const PAGES_PAST_OLD_CAP = 10_005;

/** Fails a test fast, instead of letting it spin, if pagination never stops. */
const CALL_LIMIT = PAGES_PAST_OLD_CAP + 10;

function countCall(calls: number): number {
  if (calls >= CALL_LIMIT) throw new Error(`pagination did not stop after ${CALL_LIMIT} calls`);
  return calls + 1;
}

type Params = Record<string, string | number | boolean> | undefined;

function page(data: unknown, headers: Headers = new Headers()) {
  return { data, headers, status: 200 };
}

function cursorResource() {
  return makeResource({
    extract: {
      record_path: '$.items',
      pagination: { type: 'cursor', cursor_path: '$.next_cursor', cursor_param: 'cursor' },
    },
  });
}

function offsetResource(limit: string) {
  return makeResource({
    api: { endpoint: '/issues', method: 'GET', query_params: { limit } },
    extract: {
      record_path: '$',
      pagination: { type: 'offset', offset_param: 'offset', limit_param: 'limit' },
    },
  });
}

function pageNumberResource(perPage: string, startPage?: number) {
  return makeResource({
    api: { endpoint: '/issues', method: 'GET', query_params: { per_page: perPage } },
    extract: {
      record_path: '$',
      pagination: {
        type: 'page_number',
        page_param: 'page',
        per_page_param: 'per_page',
        ...(startPage === undefined ? {} : { start_page: startPage }),
      },
    },
  });
}

async function collectRecords(pages: AsyncIterable<{ records?: unknown[] }>): Promise<unknown[]> {
  const records: unknown[] = [];
  for await (const result of pages) records.push(...(result.records ?? []));
  return records;
}

describe('paginate reads every page', () => {
  it('follows a cursor past 10,000 pages', async () => {
    const pageWarn = vi.fn(async () => undefined);
    let calls = 0;
    const fetcher = async (params: Params) => {
      calls = countCall(calls);
      const index = params?.['cursor'] === undefined ? 0 : Number(params['cursor']);
      const next = index + 1 < PAGES_PAST_OLD_CAP ? String(index + 1) : null;
      return page({ items: [{ id: index }], next_cursor: next });
    };

    let pages = 0;
    for await (const result of paginate(makeProvider(), cursorResource(), fetcher, pageWarn)) {
      expect(result.data).toMatchObject({ items: [{ id: pages }] });
      pages += 1;
    }

    expect(pages).toBe(PAGES_PAST_OLD_CAP);
    expect(calls).toBe(PAGES_PAST_OLD_CAP);
    expect(pageWarn).not.toHaveBeenCalled();
  });

  it('follows next_url links past 10,000 pages', async () => {
    const pageWarn = vi.fn(async () => undefined);
    let calls = 0;
    const fetcher = async (_params: Params, url?: string) => {
      calls = countCall(calls);
      const index = url === undefined ? 0 : Number(new URL(url).searchParams.get('page'));
      const next = index + 1 < PAGES_PAST_OLD_CAP ? `/issues?page=${index + 1}` : null;
      return page({ items: [{ id: index }], next });
    };
    const resource = makeResource({
      extract: {
        record_path: '$.items',
        pagination: { type: 'next_url', next_url_path: '$.next' },
      },
    });

    const records = await collectRecords(paginate(makeProvider(), resource, fetcher, pageWarn));

    expect(records).toHaveLength(PAGES_PAST_OLD_CAP);
    expect(calls).toBe(PAGES_PAST_OLD_CAP);
    expect(pageWarn).not.toHaveBeenCalled();
  });

  it('follows link headers past 10,000 pages', async () => {
    const pageWarn = vi.fn(async () => undefined);
    let calls = 0;
    const fetcher = async (_params: Params, url?: string) => {
      calls = countCall(calls);
      const index = url === undefined ? 0 : Number(new URL(url).searchParams.get('page'));
      const headers =
        index + 1 < PAGES_PAST_OLD_CAP
          ? new Headers({ link: `<https://api.example.com/issues?page=${index + 1}>; rel="next"` })
          : new Headers();
      return page([{ id: index }], headers);
    };
    const resource = makeResource({
      extract: { record_path: '$', pagination: { type: 'link_header' } },
    });

    const records = await collectRecords(paginate(makeProvider(), resource, fetcher, pageWarn));

    expect(records).toHaveLength(PAGES_PAST_OLD_CAP);
    expect(calls).toBe(PAGES_PAST_OLD_CAP);
    expect(pageWarn).not.toHaveBeenCalled();
  });

  it('follows offsets past 10,000 pages', async () => {
    const pageWarn = vi.fn(async () => undefined);
    let calls = 0;
    const fetcher = async (params: Params) => {
      calls = countCall(calls);
      const offset = Number(params?.['offset']);
      return page(offset < PAGES_PAST_OLD_CAP ? [{ id: offset }] : []);
    };

    const records = await collectRecords(
      paginate(makeProvider(), offsetResource('1'), fetcher, pageWarn)
    );

    expect(records).toHaveLength(PAGES_PAST_OLD_CAP);
    expect(records.at(-1)).toEqual({ id: PAGES_PAST_OLD_CAP - 1 });
    // The last call returns the empty page that ends the listing.
    expect(calls).toBe(PAGES_PAST_OLD_CAP + 1);
    expect(pageWarn).not.toHaveBeenCalled();
  });

  it('follows page numbers past 10,000 pages', async () => {
    const pageWarn = vi.fn(async () => undefined);
    let calls = 0;
    const fetcher = async (params: Params) => {
      calls = countCall(calls);
      const pageNumber = Number(params?.['page']);
      return page(pageNumber <= PAGES_PAST_OLD_CAP ? [{ id: pageNumber }] : []);
    };

    const records = await collectRecords(
      paginate(makeProvider(), pageNumberResource('1'), fetcher, pageWarn)
    );

    expect(records).toHaveLength(PAGES_PAST_OLD_CAP);
    expect(records.at(-1)).toEqual({ id: PAGES_PAST_OLD_CAP });
    expect(calls).toBe(PAGES_PAST_OLD_CAP + 1);
    expect(pageWarn).not.toHaveBeenCalled();
  });

  it.each([
    ['once', ['repeat']],
    ['in a cycle', ['first', 'second']],
  ])('fails when an HTTP cursor repeats %s', async (_kind, continuations) => {
    const warn = vi.fn(async () => undefined);
    let calls = 0;
    const fetcher = async () => {
      if (calls >= 10) throw new Error('Expected pagination to end.');
      const next_cursor = continuations[calls % continuations.length];
      calls += 1;
      return page({ items: [{ id: calls }], next_cursor });
    };

    await expect(
      collectRecords(paginate(makeProvider(), cursorResource(), fetcher, warn))
    ).rejects.toThrow('Pagination repeated an HTTP cursor.');
    expect(warn).toHaveBeenCalledWith('Pagination repeated an HTTP cursor.');
  });

  it('fails when an HTTP next URL repeats', async () => {
    const warn = vi.fn(async () => undefined);
    let calls = 0;
    const fetcher = async () => {
      if (calls >= 10) throw new Error('Expected pagination to end.');
      calls += 1;
      return page({ items: [{ id: calls }], next: '/issues?page=2' });
    };
    const resource = makeResource({
      extract: {
        record_path: '$.items',
        pagination: { type: 'next_url', next_url_path: '$.next' },
      },
    });

    await expect(collectRecords(paginate(makeProvider(), resource, fetcher, warn))).rejects.toThrow(
      'Pagination repeated an HTTP next URL.'
    );
    expect(warn).toHaveBeenCalledWith('Pagination repeated an HTTP next URL.');
  });

  it('preserves identical pages with advancing cursors', async () => {
    const warn = vi.fn(async () => undefined);
    const responses = [
      { items: [{ id: 1 }], next_cursor: 'b' },
      { items: [{ id: 1 }], next_cursor: 'c' },
      { items: [{ id: 1 }], next_cursor: 'd' },
      { items: [{ id: 2 }], next_cursor: null },
    ];
    let calls = 0;
    const fetcher = async () => page(responses[calls++]);

    const records = await collectRecords(paginate(makeProvider(), cursorResource(), fetcher, warn));

    expect(records).toEqual([{ id: 1 }, { id: 1 }, { id: 1 }, { id: 2 }]);
    expect(calls).toBe(4);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([offsetResource('1'), pageNumberResource('1')])(
    'preserves records when two numbered pages have the same content',
    async (resource) => {
      const warn = vi.fn(async () => undefined);
      const responses = [[{ id: 1 }], [{ id: 1 }], [{ id: 2 }], []];
      let calls = 0;
      const fetcher = async () => page(responses[calls++]);

      const records = await collectRecords(paginate(makeProvider(), resource, fetcher, warn));

      expect(records).toEqual([{ id: 1 }, { id: 1 }, { id: 2 }]);
      expect(calls).toBe(4);
      expect(warn).not.toHaveBeenCalled();
    }
  );

  it('fails when a cursor continues after 10,000 consecutive empty pages', async () => {
    const warn = vi.fn(async () => undefined);
    let calls = 0;
    const fetcher = async () => {
      calls = countCall(calls);
      return page({ items: calls === 1 ? [{ id: 1 }] : [], next_cursor: String(calls) });
    };

    await expect(
      collectRecords(paginate(makeProvider(), cursorResource(), fetcher, warn))
    ).rejects.toThrow('Pagination continued after 10,000 consecutive empty pages.');
    expect(calls).toBe(10_001);
  });
});

describe('offset pagination advances by the rows each page holds', () => {
  it('reads every row when the API serves fewer rows than the limit asks for', async () => {
    const api = offsetApi(5, (limit) => Math.min(limit, 2));

    const records = await collectRecords(
      paginate(makeProvider(), offsetResource('4'), api.fetcher, warn)
    );

    expect(records).toEqual(ids(0, 5));
    expect(api.offsets).toEqual([0, 2, 4]);
  });

  it('reads no row twice when the API serves more rows than the limit asks for', async () => {
    const api = offsetApi(7, () => 3);

    const records = await collectRecords(
      paginate(makeProvider(), offsetResource('2'), api.fetcher, warn)
    );

    expect(records).toEqual(ids(0, 7));
    expect(api.offsets).toEqual([0, 3, 6]);
  });

  it('stops at total_path without another request when the API caps its pages', async () => {
    const api = offsetApi(
      4,
      (limit) => Math.min(limit, 2),
      (items) => ({ items, total: 4 })
    );
    const resource = makeResource({
      api: { endpoint: '/issues', method: 'GET', query_params: { limit: '4' } },
      extract: {
        record_path: '$.items',
        pagination: { type: 'offset', limit_param: 'limit', total_path: '$.total' },
      },
    });

    const records = await collectRecords(paginate(makeProvider(), resource, api.fetcher, warn));

    expect(records).toEqual(ids(0, 4));
    expect(api.offsets).toEqual([0, 2]);
  });

  it('counts items that are not records toward the offset and the page length', async () => {
    const responses: Record<number, unknown[]> = {
      0: [{ id: 0 }, { id: 1 }, { id: 2 }],
      3: [{ id: 3 }, null, { id: 5 }],
      6: [{ id: 6 }],
    };
    const offsets: number[] = [];
    const fetcher = async (params: Params) => {
      const offset = Number(params?.['offset']);
      offsets.push(offset);
      return page(responses[offset] ?? []);
    };

    const records = await collectRecords(
      paginate(makeProvider(), offsetResource('3'), fetcher, warn)
    );

    expect(records).toEqual([{ id: 0 }, { id: 1 }, { id: 2 }, { id: 3 }, { id: 5 }, { id: 6 }]);
    expect(offsets).toEqual([0, 3, 6]);
  });
  it('advances by the requested limit when the record path selects part of a page', async () => {
    const items = Array.from({ length: 12 }, (_, id) => ({ id, kind: id % 2 === 0 ? 'a' : 'b' }));
    const offsets: number[] = [];
    const fetcher = async (params: Params) => {
      const offset = Number(params?.['offset']);
      offsets.push(offset);
      if (offsets.length > 20) throw new Error('pagination did not stop');
      return page({ items: items.slice(offset, offset + Number(params?.['limit'])) });
    };
    const resource = makeResource({
      api: { endpoint: '/issues', method: 'GET', query_params: { limit: '4' } },
      extract: {
        record_path: "$.items[?(@.kind=='a')]",
        pagination: { type: 'offset', limit_param: 'limit' },
      },
    });

    const records = await collectRecords(paginate(makeProvider(), resource, fetcher, warn));
    const recordIds = records.map((record) => (record as { id: number }).id);

    expect(offsets.slice(0, 2)).toEqual([0, 4]);
    expect(new Set(recordIds).size).toBe(recordIds.length);
  });

  it('counts the whole page for a record path that ends in [*]', async () => {
    const api = offsetApi(
      5,
      (limit) => Math.min(limit, 2),
      (items) => ({ items })
    );
    const resource = makeResource({
      api: { endpoint: '/issues', method: 'GET', query_params: { limit: '4' } },
      extract: { record_path: '$.items[*]', pagination: { type: 'offset', limit_param: 'limit' } },
    });

    const records = await collectRecords(paginate(makeProvider(), resource, api.fetcher, warn));

    expect(records).toEqual(ids(0, 5));
    expect(api.offsets).toEqual([0, 2, 4]);
  });

  it('fails when an offset listing continues after 10,000 consecutive empty pages', async () => {
    const pageWarn = vi.fn(async () => undefined);
    let calls = 0;
    const fetcher = async () => {
      calls = countCall(calls);
      return page([null]);
    };

    await expect(
      collectRecords(paginate(makeProvider(), offsetResource('1'), fetcher, pageWarn))
    ).rejects.toThrow('Pagination continued after 10,000 consecutive empty pages.');
    expect(calls).toBe(10_000);
    expect(pageWarn).toHaveBeenCalledWith(
      'Pagination continued after 10,000 consecutive empty pages.'
    );
  });
});

/** Rows `from` to `to - 1` as records. */
function ids(from: number, to: number): Array<{ id: number }> {
  return Array.from({ length: to - from }, (_, index) => ({ id: from + index }));
}

/**
 * An offset API over `rowCount` rows that serves `pageLength(limit)` rows per
 * request, as a server that caps or ignores the limit does.
 */
function offsetApi(
  rowCount: number,
  pageLength: (limit: number) => number,
  body: (items: Array<{ id: number }>) => unknown = (items) => items
) {
  const offsets: number[] = [];
  const fetcher = async (params: Params) => {
    const offset = Number(params?.['offset']);
    offsets.push(offset);
    if (offsets.length > 20) throw new Error('pagination did not stop');
    const end = Math.min(rowCount, offset + pageLength(Number(params?.['limit'])));
    return page(body(ids(offset, Math.max(offset, end))));
  };
  return { offsets, fetcher };
}

function makeProvider(overrides: Record<string, unknown> = {}) {
  return makeBaseProvider('https://api.example.com', { name: 'github', ...overrides });
}

function makeResource(overrides: Record<string, unknown> = {}) {
  return makeBaseResource({
    name: 'issues',
    integration: 'github',
    endpoint: '/issues',
    ...overrides,
  });
}
