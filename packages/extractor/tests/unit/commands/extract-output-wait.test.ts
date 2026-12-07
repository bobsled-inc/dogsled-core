import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { extractResourcesWithMatrices } from '../../../src/commands/extract-matrix.js';
import { ExtractorClient } from '../../../src/runtime/client.js';
import { ControlLogger } from '../../../src/runtime/control.js';
import { Emitter } from '../../../src/runtime/emitter.js';
import { ResourceCircuitBreaker } from '../../../src/runtime/errors.js';
import { EMPTY_FAN_OUT_CONTEXT } from '../../../src/runtime/for-each.js';
import type { ExtractOptions } from '../../../src/commands/extract-command-options.js';
import type { StateStore } from '../../../src/runtime/state.js';
import type { TransportClientPool } from '../../../src/runtime/transport-client-pool.js';
import type { ExtractorState } from '../../../src/types/index.js';
import { makeProvider, makeResource } from '../../helpers/fixtures.js';

/** Standard output whose reader takes `ms` to make room after each message of one type. */
class SlowReader extends EventEmitter {
  constructor(
    private readonly clock: { now: number },
    private readonly slow: { type: 'RECORD' | 'SCHEMA'; ms: number }
  ) {
    super();
  }

  write(line: string): boolean {
    if (!line.includes(`"type":"${this.slow.type}"`)) return true;
    setTimeout(() => {
      this.clock.now += this.slow.ms;
      this.emit('drain');
    }, 0);
    return false;
  }
}

interface SlowRun {
  opts?: ExtractOptions;
  slow?: { type: 'RECORD' | 'SCHEMA'; ms: number };
  /** How long each request takes. */
  requestMs: number;
  /** Requests fail after `requestMs` instead of returning two items. */
  failRequests?: boolean;
  /** Reads `items` once for each of two parent `deliveries`, as a `for_each` child. */
  forEach?: boolean;
}

/**
 * Extracts the `items` Resource into a slow reader, on a clock that moves only when the reader
 * makes room or a request ends, and returns the metrics of its METRIC messages.
 */
async function extractIntoSlowReader(run: SlowRun) {
  const clock = { now: 0 };
  vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
  vi.spyOn(performance, 'now').mockImplementation(() => clock.now);
  const integration = makeProvider('https://api.example.com/');
  const client = new ExtractorClient({ integration });
  vi.spyOn(client, 'request').mockImplementation(async () => {
    clock.now += run.requestMs;
    if (run.failRequests) throw new Error('the service is down');
    return { data: { items: [{ id: 1 }, { id: 2 }] }, headers: new Headers(), status: 200 };
  });
  const resource = makeResource({
    name: 'items',
    api: { endpoint: '/items', method: 'GET' },
    output: { id: { type: 'integer', path: '$.id' } },
    extract: { record_path: '$.items' },
    ...(run.forEach ? { input: { delivery_date: { type: 'string' } } } : {}),
  });
  if (run.forEach) {
    resource.extract.for_each = {
      resource: 'deliveries',
      field: 'delivery_date',
      input: 'delivery_date',
      concurrency: 1,
    };
  }
  const controlLines: string[] = [];
  const state: ExtractorState = { streams: {} };
  const stateStore: StateStore = { load: async () => state, save: async () => undefined };

  await extractResourcesWithMatrices({
    sortedResources: [{ spec: resource, warnings: [], filePath: 'resources/items.yml' }],
    integrationName: integration.name,
    integration,
    clientPool: {
      getForResource: async () => ({ integration, client }),
    } as unknown as TransportClientPool,
    circuitBreaker: new ResourceCircuitBreaker(),
    opts: run.opts ?? {},
    emitter: new Emitter('stdout', 'unused', {
      stdoutStream: new SlowReader(
        clock,
        run.slow ?? { type: 'RECORD', ms: 300 }
      ) as unknown as Writable,
    }),
    logger: new ControlLogger({
      stream: new Writable({
        write(chunk, _encoding, callback) {
          controlLines.push(String(chunk));
          callback();
        },
      }),
    }),
    state,
    stateStore,
    batchDir: 'unused',
    cliInputs: {},
    resourceInputsMap: undefined,
    forEachCache: new Map(
      run.forEach
        ? [
            [
              'deliveries',
              ['2026-12-01', '2026-12-02'].map((delivery_date) => ({
                input: {},
                output: { delivery_date },
                context: EMPTY_FAN_OUT_CONTEXT,
              })),
            ],
          ]
        : []
    ),
    parentResources: new Set(),
    presentResources: new Set(['deliveries', 'items']),
    runStartedAt: new Date('2026-12-04T00:00:00Z'),
    isTimedOut: () => false,
    defaultSchemaBehavior: undefined,
    embedConfigFromFile: undefined,
    resourceResults: [],
  });

  return controlLines
    .map((line) => JSON.parse(line) as { type: string; metrics?: Record<string, number> })
    .filter((message) => message.type === 'METRIC')
    .map((message) => message.metrics);
}

describe('the METRIC of an extracted Resource', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reports the time its records waited for the reader, inside duration_ms', async () => {
    const metrics = await extractIntoSlowReader({ requestMs: 100 });

    expect(metrics).toEqual([
      { records_emitted: 2, api_calls: 1, duration_ms: 700, output_wait_ms: 600 },
    ]);
  });

  it('reports the wait of each input-matrix cell that runs at once in its own METRIC', async () => {
    const metrics = await extractIntoSlowReader({
      opts: {
        resourceInputMatrices: { items: [{ region: 'eu' }, { region: 'us' }] },
        resourceInputMatrixConcurrency: { items: 2 },
      },
      requestMs: 0,
    });

    // The clock moves only while the reader is full, and each cell waits for it all the time
    // it runs, so each cell's wait is its whole duration.
    expect(metrics).toHaveLength(2);
    for (const metric of metrics) {
      expect(metric?.['duration_ms']).toBeGreaterThan(0);
      expect(metric?.['output_wait_ms']).toBe(metric?.['duration_ms']);
    }
  });

  // The duration of a for_each Resource starts after its SCHEMA is written, so the time that write
  // waited is in neither: charging it as a wait would take it out of the extraction time.
  it('leaves a SCHEMA write that waits before a for_each Resource starts out of its wait', async () => {
    const metrics = await extractIntoSlowReader({
      slow: { type: 'SCHEMA', ms: 5_000 },
      requestMs: 100,
      forEach: true,
    });

    expect(metrics).toEqual([{ records_emitted: 4, api_calls: 2, duration_ms: 200 }]);
  });

  it('leaves that SCHEMA write out of the wait of a for_each Resource that fails', async () => {
    const metrics = await extractIntoSlowReader({
      slow: { type: 'SCHEMA', ms: 5_000 },
      requestMs: 100,
      failRequests: true,
      forEach: true,
    });

    expect(metrics).toEqual([{ records_emitted: 0, api_calls: 0, duration_ms: 200 }]);
  });
});
