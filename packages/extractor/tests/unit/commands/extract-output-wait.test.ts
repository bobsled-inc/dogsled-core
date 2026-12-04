import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { extractResourcesWithMatrices } from '../../../src/commands/extract-matrix.js';
import { ExtractorClient } from '../../../src/runtime/client.js';
import { ControlLogger } from '../../../src/runtime/control.js';
import { Emitter } from '../../../src/runtime/emitter.js';
import { ResourceCircuitBreaker } from '../../../src/runtime/errors.js';
import type { ExtractOptions } from '../../../src/commands/extract-command-options.js';
import type { StateStore } from '../../../src/runtime/state.js';
import type { TransportClientPool } from '../../../src/runtime/transport-client-pool.js';
import type { ExtractorState } from '../../../src/types/index.js';
import { makeProvider, makeResource } from '../../helpers/fixtures.js';

/** Standard output whose reader takes 300 ms to make room after each RECORD. */
class SlowReader extends EventEmitter {
  constructor(private readonly clock: { now: number }) {
    super();
  }

  write(line: string): boolean {
    if (!line.includes('"type":"RECORD"')) return true;
    setTimeout(() => {
      this.clock.now += 300;
      this.emit('drain');
    }, 0);
    return false;
  }
}

/**
 * Extracts the `items` Resource into a slow reader, on a clock that moves only when the reader
 * makes room or a request takes `requestMs`, and returns the metrics of its METRIC messages.
 */
async function extractIntoSlowReader(opts: ExtractOptions, requestMs: number) {
  const clock = { now: 0 };
  vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
  vi.spyOn(performance, 'now').mockImplementation(() => clock.now);
  const integration = makeProvider('https://api.example.com/');
  const client = new ExtractorClient({ integration });
  vi.spyOn(client, 'request').mockImplementation(async () => {
    clock.now += requestMs;
    return { data: { items: [{ id: 1 }, { id: 2 }] }, headers: new Headers(), status: 200 };
  });
  const resource = makeResource({
    name: 'items',
    api: { endpoint: '/items', method: 'GET' },
    output: { id: { type: 'integer', path: '$.id' } },
    extract: { record_path: '$.items' },
  });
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
    opts,
    emitter: new Emitter('stdout', 'unused', {
      stdoutStream: new SlowReader(clock) as unknown as Writable,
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
    forEachCache: new Map(),
    parentResources: new Set(),
    presentResources: new Set(['items']),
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
    const metrics = await extractIntoSlowReader({}, 100);

    expect(metrics).toEqual([
      { records_emitted: 2, api_calls: 1, duration_ms: 700, output_wait_ms: 600 },
    ]);
  });

  it('reports the wait of each input-matrix cell that runs at once in its own METRIC', async () => {
    const metrics = await extractIntoSlowReader(
      {
        resourceInputMatrices: { items: [{ region: 'eu' }, { region: 'us' }] },
        resourceInputMatrixConcurrency: { items: 2 },
      },
      0
    );

    // The clock moves only while the reader is full, and each cell waits for it all the time
    // it runs, so each cell's wait is its whole duration.
    expect(metrics).toHaveLength(2);
    for (const metric of metrics) {
      expect(metric?.['duration_ms']).toBeGreaterThan(0);
      expect(metric?.['output_wait_ms']).toBe(metric?.['duration_ms']);
    }
  });
});
