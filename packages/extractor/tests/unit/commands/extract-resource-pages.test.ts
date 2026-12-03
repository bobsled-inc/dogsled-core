import { Writable } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { extractResource } from '../../../src/commands/extract-resource.js';
import { ExtractorClient, type RequestOptions } from '../../../src/runtime/client.js';
import { ControlLogger } from '../../../src/runtime/control.js';
import { Emitter } from '../../../src/runtime/emitter.js';
import type { StateStore } from '../../../src/runtime/state.js';
import type { ExtractorState } from '../../../src/types/index.js';
import { makeProvider, makeResource } from '../../helpers/fixtures.js';

/** More pages than the 10,000-page stop that pagination used to apply. */
const PAGES_PAST_OLD_CAP = 10_005;

type Message = {
  type: string;
  level?: string;
  message?: string;
  record?: { id?: number; page_offset?: number };
};

function makeHarness() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      lines.push(String(chunk));
      callback();
    },
  });
  const state: ExtractorState = { streams: {} };
  const stateStore: StateStore = { load: async () => state, save: async () => undefined };
  return {
    state,
    stateStore,
    emitter: new Emitter('stdout', 'unused', { stdoutStream: stream }),
    logger: new ControlLogger({ stream, quiet: false }),
    batchDir: 'unused',
    messages: (): Message[] =>
      lines
        .flatMap((line) => line.trim().split('\n'))
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as Message),
  };
}

describe('extractResource with many pages', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('emits every record of a resource that spans more than 10,000 pages', async () => {
    const integration = makeProvider('https://api.example.com/');
    const client = new ExtractorClient({ integration });
    vi.spyOn(client, 'request').mockImplementation(async (options: RequestOptions) => {
      const cursor = options.queryParams?.['cursor'];
      const index = cursor === undefined ? 0 : Number(cursor);
      const next = index + 1 < PAGES_PAST_OLD_CAP ? String(index + 1) : null;
      return { data: { items: [{ id: index }], next }, headers: new Headers(), status: 200 };
    });
    const resource = makeResource({
      name: 'items',
      api: { endpoint: '/items', method: 'GET' },
      output: { id: { type: 'integer', path: '$.id' } },
      extract: {
        record_path: '$.items',
        pagination: { type: 'cursor', cursor_path: '$.next', cursor_param: 'cursor' },
      },
    });
    const harness = makeHarness();

    const result = await extractResource({
      ...harness,
      integration,
      resource,
      client,
      opts: {},
    });

    const messages = harness.messages();
    const records = messages.filter((message) => message.type === 'RECORD');
    expect(result.recordCount).toBe(PAGES_PAST_OLD_CAP);
    expect(records).toHaveLength(PAGES_PAST_OLD_CAP);
    expect(records.at(-1)?.record).toEqual({ id: PAGES_PAST_OLD_CAP - 1 });
    expect(messages.filter((message) => message.level === 'warn')).toEqual([]);
  });
  it('forwards cancellation to an active page and leaves the listing position uncommitted', async () => {
    const integration = makeProvider('https://api.example.com/');
    const client = new ExtractorClient({ integration });
    const abort = new AbortController();
    const reason = new DOMException('Extraction timed out.', 'TimeoutError');
    const request = vi.spyOn(client, 'request').mockImplementation(async (options) => {
      expect(options.signal).toBe(abort.signal);
      if (options.queryParams?.['cursor']) {
        abort.abort(reason);
        options.signal?.throwIfAborted();
      }
      return {
        data: { items: [{ id: 1 }], next: 'next-page' },
        headers: new Headers(),
        status: 200,
      };
    });
    const resource = makeResource({
      name: 'items',
      extract: {
        record_path: '$.items',
        pagination: { type: 'cursor', cursor_path: '$.next', cursor_param: 'cursor' },
      },
    });
    const harness = makeHarness();
    const save = vi.spyOn(harness.stateStore, 'save');

    await expect(
      extractResource({
        ...harness,
        integration,
        resource,
        client,
        signal: abort.signal,
        opts: { advanceState: true },
      })
    ).rejects.toBe(reason);

    expect(request).toHaveBeenCalledTimes(2);
    expect(save).not.toHaveBeenCalled();
    expect(harness.messages().find((message) => message.type === 'STATE')).toBeUndefined();
  });

  it('maps each record with the input of the request that returned its page', async () => {
    const integration = makeProvider('https://api.example.com/', {
      rate_limit: { requests_per_second: 1000, burst: 1000, max_in_flight: 4 },
    });
    const client = new ExtractorClient({ integration });
    let inFlight = 0;
    let peak = 0;
    vi.spyOn(client, 'request').mockImplementation(async (options: RequestOptions) => {
      const offset = Number(options.queryParams?.['offset']);
      options.onResolvedInput?.({ offset });
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      // Later pages answer first.
      for (let turn = 0; turn < 10 - offset; turn++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      inFlight -= 1;
      const items = offset < 8 ? [{ id: offset }, { id: offset + 1 }] : [];
      return { data: items, headers: new Headers(), status: 200 };
    });
    const resource = makeResource({
      name: 'items',
      input: { offset: { type: 'integer' } },
      api: { endpoint: '/items', method: 'GET', query_params: { limit: '2' } },
      output: {
        id: { type: 'integer', path: '$.id' },
        page_offset: { type: 'integer', path: '$.__input__.offset' },
      },
      extract: { record_path: '$', pagination: { type: 'offset' } },
    });
    const harness = makeHarness();

    await extractResource({ ...harness, integration, resource, client, opts: {} });

    const records = harness
      .messages()
      .filter((message) => message.type === 'RECORD')
      .map((message) => message.record);
    expect(records).toEqual(
      [0, 1, 2, 3, 4, 5, 6, 7].map((id) => ({ id, page_offset: id - (id % 2) }))
    );
    expect(peak).toBe(4);
  });
});
