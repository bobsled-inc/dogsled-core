import { Writable } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { extractResourcesWithMatrices } from '../../../src/commands/extract-matrix.js';
import { ExtractorClient } from '../../../src/runtime/client.js';
import { ControlLogger } from '../../../src/runtime/control.js';
import { Emitter } from '../../../src/runtime/emitter.js';
import {
  describeFailure,
  ExtractorDataError,
  ExtractorTransientError,
  isAbsentFailure,
  isUnreadDataFailure,
  ResourceCircuitBreaker,
  toExtractorHttpRuntimeError,
  toExtractorRuntimeError,
} from '../../../src/runtime/errors.js';
import { EMPTY_FAN_OUT_CONTEXT } from '../../../src/runtime/for-each.js';
import type { ResourceResult } from '../../../src/runtime/run-summary.js';
import type { StateStore } from '../../../src/runtime/state.js';
import type { TransportClientPool } from '../../../src/runtime/transport-client-pool.js';
import type { ExtractorState } from '../../../src/types/index.js';
import { makeProvider, makeResource } from '../../helpers/fixtures.js';

const DELIVERIES = ['2026-11-01', '2026-11-02', '2026-11-03'];

type Message = {
  type: string;
  stream?: string;
  metrics?: Record<string, unknown>;
  level?: string;
  message?: string;
  attributes?: Record<string, unknown>;
  record?: Record<string, unknown>;
  partition?: string;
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

/** A child Resource that reads one delivery per for_each iteration, in pages when `paged`. */
function deliveryRowsResource(paged = false) {
  const resource = makeResource({
    name: 'rows',
    api: {
      endpoint: '/rows',
      method: 'GET',
      query_params: { deliveryDate: '${{ input.delivery_date }}' },
    },
    input: { delivery_date: { type: 'string' } },
    output: {
      id: { type: 'string', path: '$.id' },
      delivery_date: { type: 'string', path: '$.__input__.delivery_date' },
    },
    extract: paged
      ? {
          record_path: '$.data',
          pagination: { type: 'cursor', cursor_path: '$.next', cursor_param: 'cursor' },
        }
      : { record_path: '$' },
  });
  resource.extract.for_each = {
    resource: 'deliveries',
    field: 'delivery_date',
    input: 'delivery_date',
    concurrency: 3,
  };
  return resource;
}

/** Answers each delivery with one row, or with the status `failures` names for it. */
function stubDeliveryApi(failures: Record<string, number>) {
  const fetcher = vi.fn().mockImplementation(async (input: string | URL | Request) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    const delivery = url.searchParams.get('deliveryDate') ?? '';
    const status = failures[delivery];
    if (status !== undefined) {
      return new Response('{"error":"failed"}', {
        status,
        headers: { 'Retry-After': '0', 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify([{ id: `row-${delivery}` }]), {
      headers: { 'Content-Type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

/**
 * Answers each delivery with two pages of one row each. A delivery that
 * `failures` names gets its first page, then that status for its second.
 */
function stubPagedDeliveryApi(failures: Record<string, number>) {
  const fetcher = vi.fn().mockImplementation(async (input: string | URL | Request) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    const delivery = url.searchParams.get('deliveryDate') ?? '';
    const secondPage = url.searchParams.get('cursor') === 'page-2';
    const status = failures[delivery];
    if (secondPage && status !== undefined) {
      return new Response('{"error":"failed"}', {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const body = secondPage
      ? { data: [{ id: `row-${delivery}-2` }], next: null }
      : { data: [{ id: `row-${delivery}-1` }], next: 'page-2' };
    return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
  });
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

async function extractDeliveries(
  resource = deliveryRowsResource(),
  deliveries: readonly string[] = DELIVERIES,
  integration = makeProvider('https://api.example.com/')
) {
  const client = new ExtractorClient({ integration });
  const harness = makeHarness();
  const resourceResults: ResourceResult[] = [];
  const circuitBreaker = new ResourceCircuitBreaker();
  const result = await extractResourcesWithMatrices({
    ...harness,
    sortedResources: [{ spec: resource, warnings: [], filePath: 'resources/rows.yml' }],
    integrationName: integration.name,
    integration,
    clientPool: {
      getForResource: async () => ({ integration, client }),
    } as unknown as TransportClientPool,
    circuitBreaker,
    opts: {},
    cliInputs: {},
    resourceInputsMap: undefined,
    forEachCache: new Map([
      [
        'deliveries',
        deliveries.map((delivery_date) => ({
          input: {},
          output: { delivery_date },
          context: EMPTY_FAN_OUT_CONTEXT,
        })),
      ],
    ]),
    parentResources: new Set(),
    presentResources: new Set(['deliveries', resource.name]),
    runStartedAt: new Date('2026-11-30T00:00:00Z'),
    isTimedOut: () => false,
    defaultSchemaBehavior: undefined,
    embedConfigFromFile: undefined,
    resourceResults,
  });
  const messages = harness.messages();
  return {
    result,
    circuitBreaker,
    resourceResults,
    records: messages.filter((message) => message.type === 'RECORD').map((m) => m.record),
    states: messages.filter((message) => message.type === 'STATE'),
    metrics: messages.filter((message) => message.type === 'METRIC'),
    errors: messages.filter((message) => message.type === 'LOG' && message.level === 'error'),
    warnings: messages.filter((message) => message.type === 'LOG' && message.level === 'warn'),
  };
}

describe('for_each iteration failures', () => {
  beforeEach(() => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('fails the Resource when one iteration ends on a server error after its retries', async () => {
    const fetcher = stubDeliveryApi({ '2026-11-02': 503 });

    const run = await extractDeliveries();

    expect(run.result.failedResources).toBe(1);
    expect(run.resourceResults).toEqual([
      expect.objectContaining({
        resource: 'rows',
        status: 'error',
        records_emitted: 2,
        error: expect.stringContaining(
          '1 of 3 for_each iterations failed, leaving records unread; first: rows ({"delivery_date":"2026-11-02"}): The provider could not complete the operation. (HTTP 503)'
        ),
      }),
    ]);
    // The same failure line the summary parser reads for any failed Resource.
    expect(run.errors).toContainEqual(
      expect.objectContaining({
        message: expect.stringMatching(/^Failed: [^/]+\/rows: 1 of 3 for_each iterations failed/),
      })
    );
    // The other deliveries still arrive, with their own saved positions.
    expect(run.records.map((record) => record?.['id']).sort()).toEqual([
      'row-2026-11-01',
      'row-2026-11-03',
    ]);
    expect(run.states).toHaveLength(2);
    expect(run.circuitBreaker.failures).toBe(1);
    // The records that did arrive are counted for the pipeline summary too.
    expect(run.metrics).toEqual([
      expect.objectContaining({
        stream: 'rows',
        metrics: expect.objectContaining({ records_emitted: 2 }),
      }),
    ]);
    expect(run.errors).toContainEqual(
      expect.objectContaining({
        attributes: expect.objectContaining({
          progress_event: 'resource_error',
          for_each_iterations: 3,
          for_each_failed_iterations: 1,
        }),
      })
    );
    // Five attempts for the failing delivery, one for each of the others.
    expect(fetcher).toHaveBeenCalledTimes(7);
  });

  it('fails the Resource on a rate limit that outlasts the retries', async () => {
    stubDeliveryApi({ '2026-11-03': 429 });

    const run = await extractDeliveries();

    expect(run.result.failedResources).toBe(1);
    expect(run.resourceResults[0]).toMatchObject({ status: 'error' });
  });

  it('fails the Resource when the provider refuses the credentials', async () => {
    stubDeliveryApi({ '2026-11-01': 401 });

    const run = await extractDeliveries();

    expect(run.result.failedResources).toBe(1);
    expect(run.resourceResults[0]).toMatchObject({ status: 'error' });
  });

  it('fails the Resource when a request cannot reach the provider', async () => {
    const working = stubDeliveryApi({});
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (input: string | URL | Request) => {
        const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
        if (url.searchParams.get('deliveryDate') === '2026-11-02') {
          throw new TypeError('fetch failed');
        }
        return working(input);
      })
    );

    const run = await extractDeliveries();

    expect(run.result.failedResources).toBe(1);
    expect(run.resourceResults[0]).toMatchObject({ status: 'error' });
  });

  it('skips a parent whose own request fails, such as a 404, and succeeds', async () => {
    stubDeliveryApi({ '2026-11-02': 404 });

    const run = await extractDeliveries();

    expect(run.result.failedResources).toBe(0);
    expect(run.resourceResults).toEqual([
      expect.objectContaining({ resource: 'rows', status: 'success', records_emitted: 2 }),
    ]);
    expect(run.errors).toEqual([]);
    expect(run.warnings).toEqual([
      expect.objectContaining({
        message:
          'rows ({"delivery_date":"2026-11-02"}): The provider could not complete the operation. (HTTP 404)',
      }),
    ]);
  });

  it.each([400, 410])(
    'fails the Resource when an iteration gets a %i after its first page',
    async (status) => {
      // Such as an expired page token: the rest of that delivery stays unread.
      stubPagedDeliveryApi({ '2026-11-02': status });

      const run = await extractDeliveries(deliveryRowsResource(true));

      expect(run.result.failedResources).toBe(1);
      expect(run.resourceResults).toEqual([
        expect.objectContaining({
          status: 'error',
          error: expect.stringContaining(
            `1 of 3 for_each iterations failed, leaving records unread; first: rows ({"delivery_date":"2026-11-02"}): The provider could not complete the operation. (HTTP ${status}) after 1 page`
          ),
        }),
      ]);
      // The two deliveries that finished keep their saved positions.
      expect(run.states).toHaveLength(2);
    }
  );

  it('skips a 404 for the only parent and succeeds', async () => {
    stubDeliveryApi({ '2026-11-01': 404 });

    const run = await extractDeliveries(deliveryRowsResource(), ['2026-11-01']);

    expect(run.result.failedResources).toBe(0);
    expect(run.resourceResults[0]).toMatchObject({ status: 'success', records_emitted: 0 });
    expect(run.warnings).toEqual([
      expect.objectContaining({ message: expect.stringContaining('(HTTP 404)') }),
    ]);
  });

  it('succeeds when every parent answers 404 or 410 before any page', async () => {
    stubDeliveryApi({ '2026-11-01': 404, '2026-11-02': 410, '2026-11-03': 404 });

    const run = await extractDeliveries();

    expect(run.result.failedResources).toBe(0);
    expect(run.resourceResults[0]).toMatchObject({ status: 'success', records_emitted: 0 });
    expect(run.warnings).toHaveLength(3);
  });

  it.each([404, 410])('fails the Resource when the token endpoint returns %i', async (status) => {
    const tokenUrl = 'https://auth.example.com/token';
    const integration = makeProvider('https://api.example.com/', {
      auth: { type: 'custom-token', token_url: tokenUrl, token_request: { method: 'POST' } },
    });
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toBe(tokenUrl);
      return new Response(null, { status });
    });
    vi.stubGlobal('fetch', fetcher);

    const run = await extractDeliveries(deliveryRowsResource(), DELIVERIES, integration);

    expect(fetcher).toHaveBeenCalled();
    expect(run.result.failedResources).toBe(1);
    expect(run.resourceResults[0]).toMatchObject({
      status: 'error',
      error: expect.stringContaining(`(HTTP ${status})`),
    });
    expect(run.records).toHaveLength(0);
    expect(run.states).toHaveLength(0);
  });

  it('fails the Resource when the only parent fails for a reason other than absence', async () => {
    stubDeliveryApi({ '2026-11-01': 400 });

    const run = await extractDeliveries(deliveryRowsResource(), ['2026-11-01']);

    expect(run.result.failedResources).toBe(1);
    expect(run.resourceResults[0]).toMatchObject({
      status: 'error',
      error: expect.stringMatching(/^1 of 1 for_each iterations failed; first: rows /),
    });
  });

  it('fails the Resource when every iteration fails, even for item-level reasons', async () => {
    stubDeliveryApi({ '2026-11-01': 404, '2026-11-02': 404, '2026-11-03': 403 });

    const run = await extractDeliveries();

    expect(run.result.failedResources).toBe(1);
    expect(run.resourceResults).toEqual([
      expect.objectContaining({
        status: 'error',
        records_emitted: 0,
        error: expect.stringMatching(/^3 of 3 for_each iterations failed; first: rows /),
      }),
    ]);
  });

  it('succeeds and reports every record when no iteration fails', async () => {
    stubDeliveryApi({});

    const run = await extractDeliveries();

    expect(run.result.failedResources).toBe(0);
    expect(run.records).toHaveLength(3);
    expect(run.resourceResults[0]).toMatchObject({ status: 'success', records_emitted: 3 });
    expect(run.circuitBreaker.failures).toBe(0);
  });
});

describe('describeFailure', () => {
  it('adds the provider HTTP status to the message when the error has one', () => {
    const error = toExtractorRuntimeError({
      kind: 'provider',
      code: 'TEST',
      operation: 'extractor.http.request',
      retryable: false,
      providerStatus: 503,
    });
    expect(describeFailure(error)).toBe(
      'The provider could not complete the operation. (HTTP 503)'
    );
  });

  it('keeps the message alone when there is no status', () => {
    expect(describeFailure(new Error('boom'))).toBe('boom');
    expect(describeFailure('plain text')).toBe('plain text');
  });
});

describe('isUnreadDataFailure', () => {
  const runtimeError = (
    kind: 'auth' | 'validation' | 'provider' | 'timeout' | 'cancellation' | 'internal',
    options: {
      providerStatus?: number;
      retryable?: boolean;
      code?: string;
      cause?: Error;
      operation?: 'extractor.http.request' | 'extractor.mcp.call_tool';
    } = {}
  ) =>
    toExtractorRuntimeError({
      kind,
      code: options.code ?? 'TEST',
      operation: options.operation ?? 'extractor.http.request',
      retryable: options.retryable ?? false,
      ...(options.providerStatus !== undefined ? { providerStatus: options.providerStatus } : {}),
      ...(options.cause !== undefined ? { cause: options.cause } : {}),
    });

  it.each([
    ['a timeout', runtimeError('timeout', { retryable: true })],
    ['an authentication failure', runtimeError('auth')],
    ['a cancelled run', runtimeError('cancellation')],
    ['HTTP 401', runtimeError('provider', { providerStatus: 401 })],
    ['HTTP 407', runtimeError('provider', { providerStatus: 407 })],
    ['HTTP 408', runtimeError('provider', { providerStatus: 408 })],
    ['HTTP 429', runtimeError('provider', { providerStatus: 429 })],
    ['HTTP 500', runtimeError('provider', { providerStatus: 500 })],
    ['HTTP 503', runtimeError('provider', { providerStatus: 503 })],
    ['a dropped connection', runtimeError('provider', { retryable: true })],
    ['a transient extractor error', new ExtractorTransientError('connection reset')],
    [
      'an MCP 401, which arrives as a validation error',
      runtimeError('validation', { providerStatus: 401 }),
    ],
    ['an authentication failure that carries a 403', runtimeError('auth', { providerStatus: 403 })],
    [
      'a missing MCP transport endpoint',
      runtimeError('validation', { operation: 'extractor.mcp.call_tool', providerStatus: 404 }),
    ],
    [
      'an HTTP response over the size limit',
      runtimeError('validation', { code: 'EXTRACTOR_HTTP_RESPONSE_BODY_LIMIT' }),
    ],
    [
      'an HTTP response that is not valid JSON',
      runtimeError('validation', {
        code: 'EXTRACTOR_HTTP_VALIDATION_FAILURE',
        cause: new ExtractorDataError('Failed to parse JSON response'),
      }),
    ],
  ])('treats %s as records left unread', (_label, error) => {
    expect(isUnreadDataFailure(error)).toBe(true);
  });

  it.each([
    ['HTTP 400', runtimeError('provider', { providerStatus: 400 })],
    ['HTTP 403', runtimeError('provider', { providerStatus: 403 })],
    ['HTTP 404', runtimeError('provider', { providerStatus: 404 })],
    ['HTTP 410', runtimeError('provider', { providerStatus: 410 })],
    ['HTTP 422', runtimeError('provider', { providerStatus: 422 })],
    ['a provider failure that will not succeed on retry', runtimeError('provider')],
    ['a response that fails validation', runtimeError('validation')],
    ['an internal failure', runtimeError('internal')],
    ['an unclassified error', new Error('unexpected')],
    [
      'an HTTP request whose input fails validation',
      runtimeError('validation', {
        code: 'EXTRACTOR_HTTP_VALIDATION_FAILURE',
        cause: new Error('Missing required input id'),
      }),
    ],
    [
      'an MCP response that fails validation',
      runtimeError('validation', {
        code: 'EXTRACTOR_MCP_VALIDATION_FAILURE',
        cause: new ExtractorDataError('bad shape'),
      }),
    ],
  ])('treats %s as a failure of that one item', (_label, error) => {
    expect(isUnreadDataFailure(error)).toBe(false);
  });
});

describe('isAbsentFailure', () => {
  const runtimeError = (kind: 'auth' | 'validation' | 'provider', providerStatus?: number) =>
    toExtractorRuntimeError({
      kind,
      code: 'TEST',
      operation: 'extractor.http.request',
      retryable: false,
      ...(providerStatus !== undefined ? { providerStatus } : {}),
    });

  it.each([404, 410])('treats a child HTTP %i as absent', (status) => {
    const failure = toExtractorHttpRuntimeError(
      Object.assign(new Error('Unavailable'), { status })
    );
    expect(isAbsentFailure(failure)).toBe(true);
  });

  it.each([
    ['HTTP 400', runtimeError('provider', 400)],
    ['HTTP 403', runtimeError('auth', 403)],
    ['HTTP 503', runtimeError('provider', 503)],
    ['a validation failure carrying HTTP 404', runtimeError('validation', 404)],
    ['a provider failure without a status', runtimeError('provider')],
    ['an unclassified error', new Error('not found')],
  ])('does not treat %s as an absence', (_label, error) => {
    expect(isAbsentFailure(error)).toBe(false);
  });
});
