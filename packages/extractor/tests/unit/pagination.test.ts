import { describe, expect, it, vi } from 'vitest';

import { IntegrationSpecSchema } from '../../src/schemas/integration.js';
import { pageRequestSignal, paginate } from '../../src/runtime/pagination.js';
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

  it('keeps the page-number page size under a record limit and cuts the last page', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce({
        data: [{ id: 1 }, { id: 2 }],
        headers: new Headers(),
        status: 200,
      })
      .mockResolvedValueOnce({
        data: [{ id: 3 }, { id: 4 }],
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

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenNthCalledWith(1, { page: 1, per_page: 2 });
    expect(fetcher).toHaveBeenNthCalledWith(2, { page: 2, per_page: 2 });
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
    'preserves records when numbered pages of the full size have the same content',
    async (resource) => {
      const warn = vi.fn(async () => undefined);
      const repeated = Array.from({ length: 12 }, () => [{ id: 1 }]);
      const responses = [...repeated, [{ id: 2 }], []];
      let calls = 0;
      const fetcher = async () => page(responses[calls++]);

      const records = await collectRecords(paginate(makeProvider(), resource, fetcher, warn));

      expect(records).toEqual([...repeated.flat(), { id: 2 }]);
      expect(calls).toBe(14);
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

describe('page_number pagination against an API that caps its page size', () => {
  const identicalPages =
    'Pagination received 10 identical pages in a row, each with fewer records than the page ' +
    'size that it asked for.';
  const realPageSize =
    "If the pages are real data, set the page size that the listing asks for to the API's " +
    'maximum page size.';
  const identicalPagesMessage =
    `${identicalPages} The API may answer page numbers past the end with its last page: set ` +
    `total_pages_path to the page count that the API reports. ${realPageSize}`;
  const identicalPagesBeforeTotalMessage =
    `${identicalPages} The API may answer page numbers past the end with its last page, and ` +
    'total_pages_path may name another count, such as the number of items: point it at the ' +
    `page count. ${realPageSize}`;

  /** Read a listing, keeping the records it emits before it fails. */
  async function readUntilFailure(
    maxInFlight: number,
    resource: ReturnType<typeof makeResource>,
    api: ReturnType<typeof overlappingApi>,
    pageWarn: typeof warn
  ) {
    const records: unknown[] = [];
    const error = await (async () => {
      for await (const result of paginate(
        parallelProvider(maxInFlight),
        resource,
        api.fetcher,
        pageWarn
      )) {
        records.push(...(result.records ?? []));
      }
    })().then(
      () => undefined,
      (failure: unknown) => failure
    );
    return { records, error };
  }

  it.each([
    [1, false],
    [1, true],
    [4, false],
    [4, true],
  ])(
    'reads every row at max_in_flight %i (total_pages_path: %s)',
    async (maxInFlight, withTotal) => {
      // per_page asks for 10 rows and the API serves 4, so the 14 rows are pages of 4, 4, 4 and 2.
      const api = overlappingApi(cappedPages(14, 4, { wrapped: withTotal }));

      const records = await collectRecords(
        paginate(
          parallelProvider(maxInFlight),
          listingResource('page_number', { withTotal }),
          api.fetcher,
          warn
        )
      );

      expect(records).toEqual(ids(0, 14));
      // Reading ahead without a total sends pages 5 to 7 before page 4 ends the
      // listing, and cancels them.
      expect(api.requests.map((params) => params['page'])).toEqual(
        maxInFlight === 1 || withTotal ? [1, 2, 3, 4] : [1, 2, 3, 4, 5, 6, 7]
      );
    }
  );

  it('reads past per_page only when record_path names the whole page', async () => {
    const wholePage = overlappingApi(cappedPages(14, 4, { wrapped: true }));
    const filtered = overlappingApi(cappedPages(14, 4, { wrapped: true }));

    const wholePageRecords = await collectRecords(
      paginate(
        makeProvider(),
        listingResource('page_number', { recordPath: '$.items' }),
        wholePage.fetcher,
        warn
      )
    );
    const filteredRecords = await collectRecords(
      paginate(
        makeProvider(),
        listingResource('page_number', { recordPath: '$.items[?(@.id >= 0)]' }),
        filtered.fetcher,
        warn
      )
    );

    expect(wholePageRecords).toEqual(ids(0, 14));
    // A filter has only a match count, so its listing still ends at the first
    // page after the first with fewer records than per_page.
    expect(filteredRecords).toEqual(ids(0, 8));
    expect(filtered.requests.map((params) => params['page'])).toEqual([1, 2]);
  });

  it.each([1, 4])(
    'reads a five-row preview of an API capped at three rows at max_in_flight %i',
    async (maxInFlight) => {
      const api = overlappingApi(cappedPages(20, 3));

      const records = await collectRecords(
        paginate(parallelProvider(maxInFlight), pageNumberResource('4'), api.fetcher, warn, {
          recordLimit: 5,
        })
      );

      expect(records).toEqual(ids(0, 5));
      expect(api.requests).toEqual([
        { page: 1, per_page: 4 },
        { page: 2, per_page: 4 },
      ]);
    }
  );

  it.each([1, 4])(
    'fails at max_in_flight %i on a server that repeats its full last page',
    async (maxInFlight) => {
      const pageWarn = vi.fn(async () => undefined);
      // 12 rows in pages of 4, and every page number after 3 returns page 3 again.
      const api = overlappingApi(cappedPages(12, 4, { clamp: true }));

      const { records, error } = await readUntilFailure(
        maxInFlight,
        listingResource('page_number'),
        api,
        pageWarn
      );

      expect(error).toMatchObject({ message: identicalPagesMessage });
      expect(pageWarn).toHaveBeenCalledWith(identicalPagesMessage);
      // Pages 3 to 11 hold the same rows. Page 12, the tenth such page in a row, isn't emitted.
      expect(records).toEqual([
        ...ids(0, 8),
        ...Array.from({ length: 9 }, () => ids(8, 12)).flat(),
      ]);
    }
  );

  it.each([1, 4])(
    'fails at max_in_flight %i on a server that repeats its only page, shorter than per_page',
    async (maxInFlight) => {
      const pageWarn = vi.fn(async () => undefined);
      // 3 rows on page 1, and every later page number returns page 1 again.
      const api = overlappingApi(cappedPages(3, 4, { clamp: true }));

      const { records, error } = await readUntilFailure(
        maxInFlight,
        listingResource('page_number'),
        api,
        pageWarn
      );

      expect(error).toMatchObject({ message: identicalPagesMessage });
      expect(records).toEqual(Array.from({ length: 9 }, () => ids(0, 3)).flat());
    }
  );

  it.each([1, 4])(
    'fails at max_in_flight %i before a total_pages_path that counts items',
    async (maxInFlight) => {
      const pageWarn = vi.fn(async () => undefined);
      // 20 rows in pages of 4, every page number after 5 returns page 5 again, and
      // total_pages holds the item count, 20.
      const api = overlappingApi(
        cappedPages(20, 4, { clamp: true, wrapped: true, reportedPages: 20 })
      );

      const { records, error } = await readUntilFailure(
        maxInFlight,
        listingResource('page_number', { withTotal: true }),
        api,
        pageWarn
      );

      expect(error).toMatchObject({ message: identicalPagesBeforeTotalMessage });
      expect(pageWarn).toHaveBeenCalledWith(identicalPagesBeforeTotalMessage);
      // Pages 5 to 13 hold the same rows. Page 14, the tenth such page in a row, isn't emitted.
      expect(records).toEqual([
        ...ids(0, 16),
        ...Array.from({ length: 9 }, () => ids(16, 20)).flat(),
      ]);
    }
  );

  it.each([1, 4])(
    'reads a listing whose tenth identical short page is its declared last page at max_in_flight %i',
    async (maxInFlight) => {
      const pageWarn = vi.fn(async () => undefined);
      const api = overlappingApi(() => ({
        items: [{ status: 'open' }, { status: 'open' }],
        total_pages: 10,
      }));

      const records = await collectRecords(
        paginate(
          parallelProvider(maxInFlight),
          listingResource('page_number', { withTotal: true }),
          api.fetcher,
          pageWarn
        )
      );

      expect(records).toHaveLength(20);
      expect(api.requests.map((params) => params['page'])).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      expect(pageWarn).not.toHaveBeenCalled();
    }
  );

  it.each([1, 4])(
    'preserves nine identical short pages in a row at max_in_flight %i',
    async (maxInFlight) => {
      const pageWarn = vi.fn(async () => undefined);
      const pages: Record<number, unknown[]> = {
        1: [{ status: 'new' }, { status: 'open' }],
        11: [{ status: 'closed' }],
      };
      for (let page = 2; page <= 10; page += 1) {
        pages[page] = [{ status: 'open' }, { status: 'open' }];
      }
      const api = overlappingApi((params) => pages[Number(params['page'])] ?? []);

      const records = await collectRecords(
        paginate(
          parallelProvider(maxInFlight),
          listingResource('page_number'),
          api.fetcher,
          pageWarn
        )
      );

      expect(records).toEqual(Object.values(pages).flat());
      expect(pageWarn).not.toHaveBeenCalled();
    }
  );
});

describe('paginate with max_in_flight', () => {
  it.each(['offset', 'page_number'] as const)(
    'emits %s pages in order while later responses arrive first',
    async (type) => {
      const api = overlappingApi(listingBody(type, 200));

      const records = await collectRecords(
        paginate(parallelProvider(4), listingResource(type), api.fetcher, warn)
      );

      expect(records).toEqual(ids(0, 200));
      expect(api.answered).not.toEqual([...api.answered].sort((a, b) => a - b));
      expect(api.peak).toBe(4);
    }
  );

  it.each([
    ['offset', { total: 95 }, [0, 10, 20, 30, 40, 50, 60, 70, 80, 90]],
    ['page_number', { total_pages: 10 }, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]],
  ] as const)('never requests a %s page past the total', async (type, meta, positions) => {
    const rows = type === 'offset' ? 95 : 100;
    const api = overlappingApi((params) => ({
      items: listingBody(type, rows)(params),
      ...meta,
    }));

    const records = await collectRecords(
      paginate(parallelProvider(4), listingResource(type, { withTotal: true }), api.fetcher, warn)
    );

    expect(records).toEqual(ids(0, rows));
    expect(api.requests.map((params) => params[type === 'offset' ? 'offset' : 'page'])).toEqual(
      positions
    );
    expect(api.peak).toBe(4);
  });

  it.each([
    ['offset', 'an empty', 0],
    ['offset', 'a short', 3],
    ['page_number', 'an empty', 0],
    ['page_number', 'a short', 3],
  ] as const)(
    'ends a %s listing at %s page and drops the pages after it',
    async (type, _kind, gapLength) => {
      // Rows 50 to 59 are missing or cut short, and the pages after them hold rows again.
      const full = listingBody(type, 200);
      const api = overlappingApi((params) => {
        const items = full(params) as Array<{ id: number }>;
        return items[0]?.id === 50 ? items.slice(0, gapLength) : items;
      });

      const records = await collectRecords(
        paginate(parallelProvider(4), listingResource(type), api.fetcher, warn)
      );

      expect(records).toEqual(ids(0, 50 + gapLength));
      expect(api.peak).toBe(4);
      expect(api.inFlight).toBe(0);
    }
  );

  it('reads on one page at a time after a page that moves the offsets requested ahead', async () => {
    // The first page holds 8 rows and later pages hold 10, so offsets 16, 24 and 32 split pages.
    const api = overlappingApi((params) => {
      const offset = Number(params['offset']);
      return ids(offset, Math.min(100, offset + (offset === 0 ? 8 : 10)));
    });

    const records = await collectRecords(
      paginate(parallelProvider(4), listingResource('offset'), api.fetcher, warn)
    );

    expect(records).toEqual(ids(0, 100));
    expect(api.requests.map((params) => params['offset'])).toEqual([
      0, 8, 16, 24, 32, 18, 28, 38, 48, 58, 68, 78, 88, 98,
    ]);
    expect(api.inFlightAtSend.slice(5)).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 1]);
  });

  it('ends a page_number listing on a server that repeats its short last page', async () => {
    // Page 4 holds the last 4 rows, and every later page number returns page 4 again.
    const api = overlappingApi((params) => {
      const page = Math.min(4, Number(params['page']));
      return ids((page - 1) * 10, Math.min(34, page * 10));
    });
    const resource = makeResource({
      extract: { record_path: '$', pagination: { type: 'page_number', page_param: 'page' } },
    });

    const records = await collectRecords(
      paginate(parallelProvider(4), resource, api.fetcher, warn)
    );

    expect(records).toEqual(ids(0, 34));
    expect(api.requests.length).toBeLessThanOrEqual(4 + 4);
  });

  it.each([1, 4])(
    'reads a short middle page_number page through to total_pages_path at max_in_flight %i',
    async (maxInFlight) => {
      const pages: Record<number, Array<{ id: number }>> = {
        1: ids(0, 10),
        2: ids(10, 15),
        3: ids(15, 25),
      };
      const api = overlappingApi((params) => ({
        items: pages[Number(params['page'])] ?? [],
        total_pages: 3,
      }));
      const resource = makeResource({
        extract: {
          record_path: '$.items',
          pagination: {
            type: 'page_number',
            page_param: 'page',
            total_pages_path: '$.total_pages',
          },
        },
      });

      const records = await collectRecords(
        paginate(parallelProvider(maxInFlight), resource, api.fetcher, warn)
      );

      expect(records).toEqual(ids(0, 25));
    }
  );

  it('cancels the requests in flight when the caller aborts', async () => {
    const api = overlappingApi(listingBody('offset', 1_000));
    const caller = new AbortController();
    const reason = new DOMException('Extraction timed out.', 'TimeoutError');
    let sentAtAbort = 0;
    const fetcher = async (params: Params, url?: string, signal?: AbortSignal) => {
      caller.signal.throwIfAborted();
      return api.fetcher(params, url, pageRequestSignal(caller.signal, signal));
    };

    let pages = 0;
    const read = (async () => {
      for await (const _page of paginate(
        parallelProvider(4),
        listingResource('offset'),
        fetcher,
        warn
      )) {
        pages += 1;
        if (pages === 3) {
          setImmediate(() => {
            sentAtAbort = api.requests.length;
            caller.abort(reason);
          });
        }
      }
    })();

    await expect(read).rejects.toBe(reason);
    expect(api.canceled).toBeGreaterThan(1);
    expect(api.inFlight).toBe(0);
    expect(api.requests).toHaveLength(sentAtAbort);
  });

  it('sends at most max_in_flight - 1 requests past the page where the caller stops', async () => {
    const api = overlappingApi(listingBody('offset', 1_000));

    const records: unknown[] = [];
    for await (const result of paginate(
      parallelProvider(4),
      listingResource('offset'),
      api.fetcher,
      warn
    )) {
      records.push(...(result.records ?? []));
      if (records.length >= 25) break;
    }

    expect(records).toEqual(ids(0, 30));
    // The caller needed 3 pages; 3 more were in flight when it stopped.
    expect(api.requests).toHaveLength(3 + 3);
    expect(api.inFlight).toBe(0);
    expect(api.answered.length + api.canceled).toBe(api.requests.length);
  });

  it('asks only for the records that a record limit still needs', async () => {
    const api = overlappingApi(listingBody('offset', 1_000));

    const records = await collectRecords(
      paginate(parallelProvider(8), listingResource('offset'), api.fetcher, warn, {
        recordLimit: 25,
      })
    );

    expect(records).toEqual(ids(0, 25));
    expect(api.requests).toEqual([
      { offset: 0, limit: 10 },
      { offset: 10, limit: 10 },
      { offset: 20, limit: 5 },
    ]);
    expect(api.peak).toBe(2);
  });

  it.each([
    ['offset', '$.items[?(@.id >= 0)]'],
    ['offset', '$.items[0:10]'],
    ['page_number', '$.items[?(@.id >= 0)]'],
    ['page_number', '$.items[0:10]'],
  ] as const)(
    'reads a %s listing one page at a time when record_path %s selects part of a page',
    async (type, recordPath) => {
      const api = overlappingApi((params) => ({ items: listingBody(type, 100)(params) }));
      const resource = listingResource(type, { recordPath });
      const unset = overlappingApi((params) => ({ items: listingBody(type, 100)(params) }));

      const records = await collectRecords(
        paginate(parallelProvider(4), resource, api.fetcher, warn)
      );
      await collectRecords(paginate(makeProvider(), resource, unset.fetcher, warn));

      expect(records).toEqual(ids(0, 100));
      expect(api.requests).toEqual(unset.requests);
      expect(api.peak).toBe(1);
    }
  );

  it('fails after 10,000 consecutive pages without records, counted in the order they are emitted', async () => {
    // Every page holds 10 items. Only the pages at index 0 and 5,000 hold records; the
    // others hold numbers. Page 5,000 answers before the three pages ahead of it.
    const message = 'Pagination continued after 10,000 consecutive empty pages.';
    const pageWarn = vi.fn(async () => undefined);
    const api = overlappingApi(
      (params) => {
        const offset = Number(params['offset']);
        return offset === 0 || offset === 50_000
          ? ids(offset, offset + 10)
          : Array.from({ length: 10 }, (_, index) => offset + index);
      },
      undefined,
      16_000
    );

    let pages = 0;
    const read = (async () => {
      for await (const _page of paginate(
        parallelProvider(4),
        listingResource('offset'),
        api.fetcher,
        pageWarn
      )) {
        pages += 1;
      }
    })();

    await expect(read).rejects.toThrow(message);
    expect(pageWarn).toHaveBeenCalledWith(message);
    // Pages 0 to 14,999 are emitted; page 15,000 is the 10,000th empty page after page 5,000.
    expect(pages).toBe(15_000);
    expect(api.peak).toBe(4);
  });

  it('reads one page at a time when an integration sets max_in_flight to 1', async () => {
    const integration = IntegrationSpecSchema.parse({
      spec_version: '1',
      type: 'integration',
      name: 'github',
      transport: {
        type: 'http',
        base_url: 'https://api.example.com',
        rate_limit: { requests_per_second: 1000, burst: 1000, max_in_flight: 1 },
      },
    });
    for (const type of ['offset', 'page_number'] as const) {
      const configured = overlappingApi(listingBody(type, 95));
      const unset = overlappingApi(listingBody(type, 95));

      const records = await collectRecords(
        paginate(integration, listingResource(type), configured.fetcher, warn)
      );
      await collectRecords(paginate(makeProvider(), listingResource(type), unset.fetcher, warn));

      expect(records).toEqual(ids(0, 95));
      expect(configured.requests).toEqual(unset.requests);
      expect(configured.peak).toBe(1);
    }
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

/**
 * A page-number API over `rowCount` rows that serves at most `cap` rows a
 * page, whatever per_page asks for. With `clamp`, it answers every page
 * number past the end with its last page. With `wrapped`, it returns the page
 * as `items`, next to `total_pages`: the page count, or `reportedPages`.
 */
function cappedPages(
  rowCount: number,
  cap: number,
  options: { clamp?: boolean; wrapped?: boolean; reportedPages?: number } = {}
) {
  return (params: NonNullable<Params>): unknown => {
    const size = Math.min(cap, Number(params['per_page']));
    const lastPage = Math.ceil(rowCount / size);
    const page = options.clamp
      ? Math.min(lastPage, Number(params['page']))
      : Number(params['page']);
    const first = (page - 1) * size;
    const items = ids(first, Math.max(first, Math.min(rowCount, first + size)));
    return options.wrapped ? { items, total_pages: options.reportedPages ?? lastPage } : items;
  };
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

function parallelProvider(maxInFlight: number) {
  return makeProvider({
    rate_limit: { requests_per_second: 1000, burst: 1000, max_in_flight: maxInFlight },
  });
}

/** A 10-row page of an `offset` or `page_number` listing over `rows` rows. */
function listingBody(type: 'offset' | 'page_number', rows: number) {
  return (params: NonNullable<Params>): unknown => {
    const first =
      type === 'offset'
        ? Number(params['offset'])
        : (Number(params['page']) - 1) * Number(params['per_page']);
    const size = type === 'offset' ? Number(params['limit']) : Number(params['per_page']);
    return ids(first, Math.max(first, Math.min(rows, first + size)));
  };
}

function listingResource(
  type: 'offset' | 'page_number',
  options: { withTotal?: boolean; recordPath?: string } = {}
) {
  const recordPath = options.recordPath ?? (options.withTotal ? '$.items' : '$');
  if (type === 'offset') {
    return makeResource({
      api: { endpoint: '/issues', method: 'GET', query_params: { limit: '10' } },
      extract: {
        record_path: recordPath,
        pagination: {
          type: 'offset',
          offset_param: 'offset',
          limit_param: 'limit',
          ...(options.withTotal ? { total_path: '$.total' } : {}),
        },
      },
    });
  }
  return makeResource({
    api: { endpoint: '/issues', method: 'GET', query_params: { per_page: '10' } },
    extract: {
      record_path: recordPath,
      pagination: {
        type: 'page_number',
        page_param: 'page',
        per_page_param: 'per_page',
        ...(options.withTotal ? { total_pages_path: '$.total_pages' } : {}),
      },
    },
  });
}

/**
 * A fake API whose responses arrive out of order: request `n` answers after
 * `delay(n)` turns of the event loop, so later requests often answer first.
 * It records every request, the order of the answers, the requests in flight
 * when each one was sent, and the requests that were aborted before they answered.
 */
function overlappingApi(
  body: (params: NonNullable<Params>) => unknown,
  delay: (n: number) => number = (n) => (n * 3) % 5,
  maxRequests = 500
) {
  const api = {
    requests: [] as Array<NonNullable<Params>>,
    answered: [] as number[],
    inFlightAtSend: [] as number[],
    inFlight: 0,
    peak: 0,
    canceled: 0,
    fetcher: async (params: Params, _url?: string, signal?: AbortSignal) => {
      const n = api.requests.length;
      if (n >= maxRequests) throw new Error('pagination did not stop');
      api.requests.push(params ?? {});
      api.inFlight += 1;
      api.peak = Math.max(api.peak, api.inFlight);
      api.inFlightAtSend.push(api.inFlight);
      await waitTurns(delay(n), signal, () => {
        api.inFlight -= 1;
        api.canceled += 1;
      });
      api.inFlight -= 1;
      api.answered.push(n);
      return page(body(params ?? {}));
    },
  };
  return api;
}

/** Wait `turns` turns of the event loop, or until `signal` aborts, which calls `onCancel`. */
function waitTurns(turns: number, signal: AbortSignal | undefined, onCancel: () => void) {
  return new Promise<void>((resolve, reject) => {
    const cancel = () => {
      onCancel();
      reject(signal?.reason);
    };
    if (signal?.aborted) {
      cancel();
      return;
    }
    signal?.addEventListener('abort', cancel, { once: true });
    const step = (left: number) => {
      if (signal?.aborted) return;
      if (left > 0) {
        setImmediate(() => step(left - 1));
        return;
      }
      signal?.removeEventListener('abort', cancel);
      resolve();
    };
    step(turns);
  });
}
