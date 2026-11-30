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

  it('rejects link_header URLs with different origin (SSRF)', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce({
      data: [{ id: 1 }],
      headers: new Headers({
        link: '<https://evil.com/steal>; rel="next"',
      }),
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

    // Should only yield the first page, rejecting the cross-origin next link
    expect(pages).toHaveLength(1);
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

  it('still stops a cursor that comes back unchanged three times in a row', async () => {
    const pageWarn = vi.fn(async () => undefined);
    let calls = 0;
    const fetcher = async () => {
      calls = countCall(calls);
      return page({ items: [{ id: calls }], next_cursor: 'stuck' });
    };

    const records = await collectRecords(
      paginate(makeProvider(), cursorResource(), fetcher, pageWarn)
    );

    expect(records).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    expect(calls).toBe(3);
    expect(pageWarn).toHaveBeenCalledTimes(1);
    expect(pageWarn).toHaveBeenCalledWith(
      'Pagination cycle detected — cursor value unchanged for 3 consecutive pages: stuck'
    );
  });

  it('still stops a next URL that comes back unchanged three times in a row', async () => {
    const pageWarn = vi.fn(async () => undefined);
    let calls = 0;
    const fetcher = async () => {
      calls = countCall(calls);
      return page({ items: [{ id: calls }], next: '/issues?page=2' });
    };
    const resource = makeResource({
      extract: {
        record_path: '$.items',
        pagination: { type: 'next_url', next_url_path: '$.next' },
      },
    });

    const records = await collectRecords(paginate(makeProvider(), resource, fetcher, pageWarn));

    expect(records).toHaveLength(3);
    expect(calls).toBe(3);
    expect(pageWarn).toHaveBeenCalledWith(
      'Pagination cycle detected — next URL unchanged for 3 consecutive pages: https://api.example.com/issues?page=2'
    );
  });

  it('drops one repeated page and keeps reading', async () => {
    const pageWarn = vi.fn(async () => undefined);
    let calls = 0;
    // The provider sends page 1 twice, then the rest of the listing.
    const responses = [
      { items: [{ id: 1 }], next_cursor: 'b' },
      { items: [{ id: 1 }], next_cursor: 'c' },
      { items: [{ id: 2 }], next_cursor: 'd' },
      { items: [{ id: 3 }], next_cursor: null },
    ];
    const fetcher = async () => {
      calls = countCall(calls);
      return page(responses[calls - 1]);
    };

    const records = await collectRecords(
      paginate(makeProvider(), cursorResource(), fetcher, pageWarn)
    );

    expect(records).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    expect(calls).toBe(4);
    expect(pageWarn).toHaveBeenCalledTimes(1);
    expect(pageWarn).toHaveBeenCalledWith(
      'Pagination skipped a page at cursor=b that returned the same records as the page before it'
    );
  });

  it('reads every record when page 0 and page 1 are the same page', async () => {
    const pageWarn = vi.fn(async () => undefined);
    let calls = 0;
    // A one-based API that serves page 0 as page 1, read from start_page 0.
    const fetcher = async (params: Params) => {
      calls = countCall(calls);
      const pageNumber = Math.max(1, Number(params?.['page']));
      return page(pageNumber <= 3 ? [{ id: pageNumber * 2 - 1 }, { id: pageNumber * 2 }] : []);
    };

    const records = await collectRecords(
      paginate(makeProvider(), pageNumberResource('2', 0), fetcher, pageWarn)
    );

    expect(records).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }, { id: 6 }]);
    expect(calls).toBe(5);
    expect(pageWarn).toHaveBeenCalledTimes(1);
    expect(pageWarn).toHaveBeenCalledWith(
      'Pagination skipped a page at page=1 that returned the same records as the page before it'
    );
  });

  it('stops offset paging without repeating a page when the API ignores the offset', async () => {
    const pageWarn = vi.fn(async () => undefined);
    let calls = 0;
    const fetcher = async () => {
      calls = countCall(calls);
      return page([{ id: 1 }, { id: 2 }]);
    };

    const records = await collectRecords(
      paginate(makeProvider(), offsetResource('2'), fetcher, pageWarn)
    );

    expect(records).toEqual([{ id: 1 }, { id: 2 }]);
    expect(calls).toBe(3);
    expect(pageWarn).toHaveBeenNthCalledWith(
      1,
      'Pagination skipped a page at offset=2 that returned the same records as the page before it'
    );
    expect(pageWarn).toHaveBeenNthCalledWith(
      2,
      'Pagination stopped at offset=4 after the same records came back 3 times in a row, so the API may be ignoring "offset"'
    );
  });

  it('stops page-number paging without repeating a page when the API ignores the page', async () => {
    const pageWarn = vi.fn(async () => undefined);
    let calls = 0;
    const fetcher = async () => {
      calls = countCall(calls);
      return page([{ id: 1 }]);
    };
    const resource = makeResource({
      extract: { record_path: '$', pagination: { type: 'page_number', page_param: 'page' } },
    });

    const records = await collectRecords(paginate(makeProvider(), resource, fetcher, pageWarn));

    expect(records).toEqual([{ id: 1 }]);
    expect(calls).toBe(3);
    expect(pageWarn).toHaveBeenLastCalledWith(
      'Pagination stopped at page=3 after the same records came back 3 times in a row, so the API may be ignoring "page"'
    );
  });

  it('stops a cursor whose pages repeat the same records under new cursors', async () => {
    const pageWarn = vi.fn(async () => undefined);
    let calls = 0;
    const fetcher = async () => {
      calls = countCall(calls);
      return page({ items: [{ id: 1 }], next_cursor: `c${calls}` });
    };

    const records = await collectRecords(
      paginate(makeProvider(), cursorResource(), fetcher, pageWarn)
    );

    expect(records).toEqual([{ id: 1 }]);
    expect(calls).toBe(3);
    expect(pageWarn).toHaveBeenLastCalledWith(
      'Pagination stopped at cursor=c2 after the same records came back 3 times in a row'
    );
  });

  it('stops a next URL listing whose pages repeat the same records', async () => {
    const pageWarn = vi.fn(async () => undefined);
    let calls = 0;
    const fetcher = async () => {
      calls = countCall(calls);
      return page({ items: [{ id: 1 }], next: `/issues?page=${calls + 1}` });
    };
    const resource = makeResource({
      extract: {
        record_path: '$.items',
        pagination: { type: 'next_url', next_url_path: '$.next' },
      },
    });

    const records = await collectRecords(paginate(makeProvider(), resource, fetcher, pageWarn));

    expect(records).toEqual([{ id: 1 }]);
    expect(calls).toBe(3);
    expect(pageWarn).toHaveBeenNthCalledWith(
      1,
      'Pagination skipped a page at https://api.example.com/issues?page=2 that returned the same records as the page before it'
    );
    expect(pageWarn).toHaveBeenNthCalledWith(
      2,
      'Pagination stopped at https://api.example.com/issues?page=3 after the same records came back 3 times in a row'
    );
  });

  it('stops when the API keeps returning its last page past the end', async () => {
    const pageWarn = vi.fn(async () => undefined);
    let calls = 0;
    const fetcher = async (params: Params) => {
      calls = countCall(calls);
      // Offsets past the end are clamped to the last page, so it repeats forever.
      const offset = Math.min(Number(params?.['offset']), 4);
      return page([{ id: offset + 1 }, { id: offset + 2 }]);
    };

    const records = await collectRecords(
      paginate(makeProvider(), offsetResource('2'), fetcher, pageWarn)
    );

    expect(records).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }, { id: 6 }]);
    expect(calls).toBe(5);
    expect(pageWarn).toHaveBeenLastCalledWith(
      'Pagination stopped at offset=8 after the same records came back 3 times in a row, so the API may be ignoring "offset"'
    );
  });

  it('stops when the API keeps returning its last numbered page past the end', async () => {
    const pageWarn = vi.fn(async () => undefined);
    let calls = 0;
    const fetcher = async (params: Params) => {
      calls = countCall(calls);
      // Page numbers past the end are clamped to the last page, so it repeats forever.
      const pageNumber = Math.min(Number(params?.['page']), 3);
      return page([{ id: pageNumber }]);
    };

    const records = await collectRecords(
      paginate(makeProvider(), pageNumberResource('1'), fetcher, pageWarn)
    );

    expect(records).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    expect(calls).toBe(5);
    expect(pageWarn).toHaveBeenLastCalledWith(
      'Pagination stopped at page=5 after the same records came back 3 times in a row, so the API may be ignoring "page"'
    );
  });

  it('reads past empty pages and stops after 10,000 of them in a row', async () => {
    const pageWarn = vi.fn(async () => undefined);
    let calls = 0;
    // Page 0 has a record, pages 1-5 are empty, page 6 has a record, and from
    // page 7 on the provider returns empty pages with a next cursor forever.
    const fetcher = async (params: Params) => {
      calls = countCall(calls);
      const index = params?.['cursor'] === undefined ? 0 : Number(params['cursor']);
      const items = index === 0 || index === 6 ? [{ id: index }] : [];
      return page({ items, next_cursor: String(index + 1) });
    };

    const records = await collectRecords(
      paginate(makeProvider(), cursorResource(), fetcher, pageWarn)
    );

    expect(records).toEqual([{ id: 0 }, { id: 6 }]);
    expect(calls).toBe(7 + 10_000);
    expect(pageWarn).toHaveBeenCalledTimes(1);
    expect(pageWarn).toHaveBeenCalledWith(
      'Pagination stopped at cursor=10006 after 10000 empty pages in a row, although the API kept returning a next page'
    );
  });

  it('drops a repeat even when an empty page comes between the two copies', async () => {
    const pageWarn = vi.fn(async () => undefined);
    let calls = 0;
    const responses = [
      { items: [{ id: 1 }], next_cursor: 'b' },
      { items: [], next_cursor: 'c' },
      { items: [{ id: 1 }], next_cursor: 'd' },
      { items: [{ id: 2 }], next_cursor: null },
    ];
    const fetcher = async () => {
      calls = countCall(calls);
      return page(responses[calls - 1]);
    };

    const records = await collectRecords(
      paginate(makeProvider(), cursorResource(), fetcher, pageWarn)
    );

    expect(records).toEqual([{ id: 1 }, { id: 2 }]);
    expect(calls).toBe(4);
    expect(pageWarn).toHaveBeenCalledWith(
      'Pagination skipped a page at cursor=c that returned the same records as the page before it'
    );
  });

  it('keeps reading when a page has the same size but different records', async () => {
    const pageWarn = vi.fn(async () => undefined);
    const fetcher = async (params: Params) => {
      const offset = Number(params?.['offset']);
      return page(
        offset < 4
          ? [
              { id: 1, offset },
              { id: 2, offset },
            ]
          : []
      );
    };

    const records = await collectRecords(
      paginate(makeProvider(), offsetResource('2'), fetcher, pageWarn)
    );

    expect(records).toHaveLength(4);
    expect(pageWarn).not.toHaveBeenCalled();
  });
});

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
