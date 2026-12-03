import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AgenticAssignmentError,
  applyAgenticCheckpoint,
  createLocalAgenticCursorStore,
  describeAgenticFailures,
  digestAgenticState,
  executeAgenticRun,
  type AgentExecutorRequest,
  type AgenticCheckpointCommand,
  type AgenticCursorStore,
  type AgenticProbeContext,
  type AgenticPublisher,
  type AgenticRunKey,
  type AgenticRunSnapshot,
  type AgenticStateStore,
} from '../../../src/agentic/index.js';
import { readLocalAgenticCursor } from '../../../src/agentic/local-cursors.js';
import { AGENTIC_ROW_STORE_LIMITS } from '../../../src/agentic/store-limits.js';
import { applyAgenticCheckpointWithin } from '../../../src/agentic/checkpoint-verified.js';
import { assertAgenticRetryCapacity } from '../../../src/agentic/retry-carry.js';
import { MemoryStateStore, runFixture } from './state-fixture.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The in-memory store, with a group commit when `groups` is set. */
function memoryStore(groups: boolean): AgenticStateStore {
  const base = new MemoryStateStore();
  return {
    async acquire(key: AgenticRunKey) {
      const session = await base.acquire(key);
      if (!groups) return session;
      const id = digestAgenticState(key);
      return {
        ...session,
        checkpointMany: async (commands: readonly AgenticCheckpointCommand[]) => {
          let state = base.runs.get(id)!;
          for (const command of commands) state = applyAgenticCheckpoint(state, command);
          base.runs.set(id, state);
          return structuredClone(state);
        },
      };
    },
  };
}

const usage = { status: 'measured' as const, input_tokens: 1, output_tokens: 1, total_tokens: 2 };
type Row = { pair_id: string; updated_at: number };

/**
 * An incremental model over a table the test controls. The host filters the way the built-in
 * host's SQL does: rows past the cursor, or named by a retry key, in cursor order.
 */
function fixture(groups: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'dogsled-retry-'));
  dirs.push(dir);
  const f = runFixture(0);
  f.model.limits = {};
  f.model.sources.pairs!.incremental = { cursor_field: 'updated_at' };
  f.host.inputs = {
    undecided_pairs: [
      { name: 'pair_id', type: 'string', nullable: false },
      { name: 'updated_at', type: 'integer', nullable: false },
    ],
  };
  f.host.concurrency = 3;
  f.host.incrementalBatches = true;
  f.host.incrementalRetryKeys = true;
  let table: Row[] = [];
  const requests: NonNullable<AgenticProbeContext['incremental']>[] = [];
  f.host.prepare = async (context) => {
    const incremental = context.incremental!;
    requests.push(structuredClone(incremental));
    const after = incremental.after as number | undefined;
    const retry = new Set((incremental.retry_keys ?? []).map((key) => String(key.pair_id)));
    return table
      .filter((row) => after === undefined || row.updated_at > after || retry.has(row.pair_id))
      .sort((left, right) => left.updated_at - right.updated_at)
      .slice(0, context.maxRows + 1);
  };
  const calls: string[] = [];
  let failing = new Set<string>();
  f.host.executeAgent = async (request: AgentExecutorRequest) => {
    const id = String(request.assignment.group_key.pair_id);
    calls.push(id);
    if (failing.has(id)) {
      return {
        contract_version: 2 as const,
        attempt_id: request.assignment.attempt_id,
        status: 'failed' as const,
        usage,
        error: { kind: 'provider' as const, code: 'bad_request', retryable: false },
      };
    }
    return {
      contract_version: 2 as const,
      attempt_id: request.assignment.attempt_id,
      status: 'succeeded' as const,
      usage,
      rows: [],
    };
  };
  const stateStore = memoryStore(groups);
  let cursorStore: AgenticCursorStore = createLocalAgenticCursorStore(dir);
  const published: unknown[][] = [];
  const publisher: AgenticPublisher = {
    preflight: async () => {},
    claim: async () => ({ version: published.length, fence: 'owner' }),
    prepare: async (_context, identity, _rows, keys, claim) => {
      published.push(structuredClone([...keys]));
      return { identity, expected_version: claim.version, stage: `stage_${identity.operation_id}` };
    },
    inspect: async () => null,
    commit: async (intent) => ({ intent, committed_version: intent.expected_version + 1 }),
    close: async () => {},
  };
  const cursorKey = { scope: 'lake', model: 'pair_assessments', target: 'main.pair_assessments' };
  return {
    ...f,
    dir,
    requests,
    calls,
    published,
    run: (id: string, extra: Record<string, unknown> = {}) =>
      executeAgenticRun(f.host, f.context(), {
        run: { id, mode: 'start' },
        stateStore,
        cursorStore,
        publisher,
        projectDirectory: dir,
        ...extra,
      }),
    setTable: (rows: Row[]) => {
      table = rows;
    },
    fail: (ids: string[]) => {
      failing = new Set(ids);
    },
    record: () => readLocalAgenticCursor(dir, cursorKey),
    setCursorStore: (store: AgenticCursorStore) => {
      cursorStore = store;
    },
    stateStore,
  };
}

const rows = (from: number, to: number): Row[] =>
  Array.from({ length: to - from + 1 }, (_, index) => ({
    pair_id: `p${from + index}`,
    updated_at: from + index,
  }));

describe.each([
  ['one command at a time', false],
  ['group commit', true],
])('incremental rows that fail for good (%s)', { timeout: 60_000 }, (_name, groups) => {
  it('carries a failed key with the cursor and tries it again on the next run', async () => {
    const f = fixture(groups);
    f.setTable(rows(1, 10));
    f.fail(['p3']);
    const first = await f.run('run-1');
    expect(first.failures).toMatchObject({ rows: 1, retry_next_run: 1, given_up: 0 });
    expect(first.processedKeys).toHaveLength(9);
    expect(f.record()).toMatchObject({
      values: { pairs: 10 },
      retry: [
        {
          key: { pair_id: 'p3' },
          runs: 1,
          step_id: 'assess',
          kind: 'provider',
          code: 'bad_request',
        },
      ],
    });
    // The next run reads the new rows and the carried key, and pays for nothing else.
    f.setTable(rows(1, 12));
    f.fail([]);
    f.calls.length = 0;
    const second = await f.run('run-2');
    expect(f.requests.at(-1)).toMatchObject({ after: 10, retry_keys: [{ pair_id: 'p3' }] });
    expect([...f.calls].sort()).toEqual(['p11', 'p12', 'p3']);
    expect(second.failures.rows).toBe(0);
    expect(f.published.at(-1)).toContainEqual({ pair_id: 'p3' });
    expect(f.record()).toEqual(expect.objectContaining({ values: { pairs: 12 } }));
    expect(f.record()!.retry).toBeUndefined();
  });

  it('processes a carried key once when its source row changed since', async () => {
    const f = fixture(groups);
    f.setTable(rows(1, 5));
    f.fail(['p3']);
    await f.run('run-1');
    f.fail([]);
    f.calls.length = 0;
    // p3 was updated: it now has a cursor past the last batch, and the host returns it once.
    f.setTable([
      ...rows(1, 5).filter((row) => row.pair_id !== 'p3'),
      { pair_id: 'p3', updated_at: 7 },
    ]);
    await f.run('run-2');
    expect(f.calls).toEqual(['p3']);
    expect(f.record()).toEqual(expect.objectContaining({ values: { pairs: 7 } }));
  });

  it('gives a key up after it fails row_retry_runs runs in a row', async () => {
    const f = fixture(groups);
    f.setTable(rows(1, 4));
    f.fail(['p2']);
    const results = [];
    for (const id of ['run-1', 'run-2', 'run-3', 'run-4']) results.push(await f.run(id));
    expect(results.map((result) => result.failures.retry_next_run)).toEqual([1, 1, 0, 0]);
    expect(results.map((result) => result.failures.given_up)).toEqual([0, 0, 1, 0]);
    expect(f.requests.map((request) => request.retry_keys?.map((key) => key.pair_id))).toEqual([
      undefined,
      ['p2'],
      ['p2'],
      undefined,
    ]);
    expect(f.calls.filter((id) => id === 'p2')).toHaveLength(3);
    expect(
      describeAgenticFailures(
        'pair_assessments',
        results[2]!.failures,
        results[2]!.processedKeys.length
      )
    ).toBe(
      'Agentic model "pair_assessments": 1 of 1 rows failed and was not published (1 provider "bad_request" in step "assess"). Its earlier output is kept. 1 failed too many runs in a row and will not be tried again until the source row changes.'
    );
    expect(f.record()!.retry).toBeUndefined();
  });

  it('takes the number of runs from limits.row_retry_runs', async () => {
    const f = fixture(groups);
    f.model.limits.row_retry_runs = 1;
    f.setTable(rows(1, 4));
    f.fail(['p2']);
    const result = await f.run('run-1');
    expect(result.failures).toMatchObject({ rows: 1, retry_next_run: 0, given_up: 1 });
    expect(f.record()!.retry).toBeUndefined();
  });

  it('stops before publication when the carried keys would not fit', async () => {
    const f = fixture(groups);
    f.model.limits.max_failed_rows = '100%';
    f.host.concurrency = 1;
    f.setTable(rows(1, 1006));
    // The first five calls succeed, which keeps the first-rows breaker out of the way.
    const execute = f.host.executeAgent;
    let calls = 0;
    f.fail([]);
    f.host.executeAgent = async (request) => {
      const result = await execute(request);
      return ++calls <= 5
        ? result
        : {
            contract_version: 2 as const,
            attempt_id: request.assignment.attempt_id,
            status: 'failed' as const,
            usage,
            error: { kind: 'provider' as const, code: 'bad_request', retryable: false },
          };
    };
    const error = await f
      .run('run-1', { stateStore: memoryStoreWithLimits(groups) })
      .catch((caught: unknown) => caught as Error);
    expect(error).toMatchObject({ code: 'limit', reason: 'too_many_failed_rows' });
    expect(error.message).toContain('carry_full');
    expect(f.published).toEqual([]);
    expect(f.record()!.values).toEqual({});
  });

  it('stops on the first failed row, and says why, without retry support', async () => {
    for (const missing of ['host', 'cursors'] as const) {
      const f = fixture(groups);
      if (missing === 'host') delete f.host.incrementalRetryKeys;
      else {
        const local = createLocalAgenticCursorStore(f.dir);
        f.setCursorStore({ begin: local.begin, commit: local.commit, supersede: local.supersede! });
      }
      f.setTable(rows(1, 3));
      // Said only when skipping was asked for, so a clean default run stays quiet.
      expect((await f.run(`${missing}-0`)).warnings).toEqual([]);
      f.model.limits.on_row_failure = 'skip';
      f.setTable(rows(1, 4));
      const clean = await f.run(`${missing}-1`);
      expect(clean.warnings).toEqual([
        expect.stringContaining('so a row that fails for good stops the run'),
      ]);
      f.setTable(rows(1, 6));
      f.fail(['p5']);
      await expect(f.run(`${missing}-2`)).rejects.toBeInstanceOf(AgenticAssignmentError);
    }
  });
});

/** Holds as many rows as the row store, so a batch can be larger than the default. */
function memoryStoreWithLimits(groups: boolean): AgenticStateStore {
  const limits = AGENTIC_ROW_STORE_LIMITS;
  const runs = new Map<string, AgenticRunSnapshot>();
  const apply = (state: AgenticRunSnapshot, command: AgenticCheckpointCommand) =>
    applyAgenticCheckpointWithin(state, command, Date.now(), limits);
  return {
    limits,
    async acquire(key) {
      const id = digestAgenticState(key);
      const save = (state: AgenticRunSnapshot) => {
        runs.set(id, state);
        return state;
      };
      return {
        read: async () => runs.get(id) ?? null,
        create: async (snapshot) => save(snapshot),
        checkpoint: async (command) => save(apply(runs.get(id)!, command)),
        ...(groups
          ? {
              checkpointMany: async (commands: readonly AgenticCheckpointCommand[]) =>
                save(commands.reduce(apply, runs.get(id)!)),
            }
          : {}),
        release: async () => {},
      };
    },
  };
}

describe('a large incremental batch with one failed row', { timeout: 300_000 }, () => {
  it('calls the executor on the next run for that row and the new rows only', async () => {
    const f = fixture(true);
    f.host.concurrency = 32;
    f.setTable(rows(1, 10_000));
    f.fail(['p5000']);
    const store = memoryStoreWithLimits(true);
    const first = await f.run('run-1', { stateStore: store });
    expect(first.processedKeys).toHaveLength(9_999);
    f.fail([]);
    f.calls.length = 0;
    f.setTable(rows(1, 10_002));
    await f.run('run-2', { stateStore: store });
    expect([...f.calls].sort()).toEqual(['p10001', 'p10002', 'p5000']);
  });
});

describe('carried keys in the checkpoint', () => {
  it('are frozen with the batch, so a resume does not read the cursor store again', async () => {
    const f = fixture(false);
    f.setTable(rows(1, 4));
    f.fail(['p2']);
    await f.run('run-1');
    f.fail([]);
    let reads = 0;
    const local = createLocalAgenticCursorStore(f.dir);
    f.setCursorStore({
      ...local,
      retries: async (...args) => {
        reads++;
        return local.retries!(...args);
      },
    });
    // The executor throws once, after the batch is sealed with the carried key.
    const execute = f.host.executeAgent;
    let thrown = false;
    f.host.executeAgent = async (request) => {
      if (!thrown) {
        thrown = true;
        throw new Error('Synthetic executor failure');
      }
      return execute(request);
    };
    await expect(f.run('run-2')).rejects.toThrow();
    expect(reads).toBe(1);
    await f.run('run-2', { run: { id: 'run-2', mode: 'resume' } });
    expect(reads).toBe(1);
    expect(f.record()!.retry).toBeUndefined();
  });
});

describe.each([
  ['one command at a time', false],
  ['group commit', true],
])('carried keys are never dropped unread (%s)', { timeout: 60_000 }, (_name, groups) => {
  /** Run 1 carries p3, the way every case below starts. */
  async function carriedP3() {
    const f = fixture(groups);
    f.setTable(rows(1, 5));
    f.fail(['p3']);
    await f.run('run-1');
    expect(f.record()!.retry).toEqual([expect.objectContaining({ key: { pair_id: 'p3' } })]);
    f.fail([]);
    f.calls.length = 0;
    return f;
  }

  it('reads them in a run with on_row_failure: stop, and clears them once they succeed', async () => {
    const f = await carriedP3();
    f.setTable(rows(1, 6));
    await f.run('run-2', { onRowFailure: 'stop' });
    expect(f.requests.at(-1)?.retry_keys).toEqual([{ pair_id: 'p3' }]);
    expect([...f.calls].sort()).toEqual(['p3', 'p6']);
    expect(f.record()!.retry).toBeUndefined();
  });

  it('stops a run with on_row_failure: stop when a carried row fails again, keeping the list', async () => {
    const f = await carriedP3();
    f.fail(['p3']);
    f.setTable(rows(1, 6));
    const error = await f
      .run('run-2', { onRowFailure: 'stop' })
      .catch((caught: unknown) => caught as Error);
    expect(error).toBeInstanceOf(AgenticAssignmentError);
    expect(error.message).toContain(
      'With limits.on_row_failure: skip it is left out instead, and given up after limits.row_retry_runs runs in a row.'
    );
    expect(f.record()!.retry).toEqual([expect.objectContaining({ key: { pair_id: 'p3' } })]);
  });

  it('carries the failures of a published run whose cursor commit was lost, resumed with stop', async () => {
    const f = fixture(groups);
    const local = createLocalAgenticCursorStore(f.dir);
    let lost = true;
    f.setCursorStore({
      ...local,
      commit: async (...args) => {
        if (lost) {
          lost = false;
          throw new Error('Synthetic lost connection');
        }
        return local.commit(...args);
      },
    });
    f.setTable(rows(1, 5));
    f.fail(['p3']);
    await expect(f.run('run-1')).rejects.toMatchObject({ code: 'unavailable' });
    expect(f.published).toHaveLength(1);
    await f.run('run-1', { run: { id: 'run-1', mode: 'resume' }, onRowFailure: 'stop' });
    expect(f.record()).toMatchObject({
      values: { pairs: 5 },
      retry: [expect.objectContaining({ key: { pair_id: 'p3' }, runs: 1 })],
    });
  });

  it('commits the same list again after a commit whose reply was lost', async () => {
    const f = fixture(groups);
    const local = createLocalAgenticCursorStore(f.dir);
    let lost = true;
    f.setCursorStore({
      ...local,
      commit: async (...args) => {
        await local.commit(...args);
        if (lost) {
          lost = false;
          throw new Error('Synthetic lost reply');
        }
      },
    });
    f.setTable(rows(1, 5));
    f.fail(['p3']);
    await expect(f.run('run-1')).rejects.toMatchObject({ code: 'unavailable' });
    const saved = f.record();
    await f.run('run-1', { run: { id: 'run-1', mode: 'resume' } });
    expect(f.record()).toEqual(saved);
  });

  it('uses the row_retry_runs of the invocation that commits', async () => {
    const f = fixture(groups);
    const local = createLocalAgenticCursorStore(f.dir);
    let lost = true;
    f.setCursorStore({
      ...local,
      commit: async (...args) => {
        if (lost) {
          lost = false;
          throw new Error('Synthetic lost connection');
        }
        return local.commit(...args);
      },
    });
    f.setTable(rows(1, 5));
    f.fail(['p3']);
    await expect(f.run('run-1')).rejects.toMatchObject({ code: 'unavailable' });
    f.model.limits.row_retry_runs = 1;
    const result = await f.run('run-1', { run: { id: 'run-1', mode: 'resume' } });
    expect(result.failures).toMatchObject({ rows: 1, retry_next_run: 0, given_up: 1 });
    expect(f.record()!.retry).toBeUndefined();
  });

  it('stops before any call when the host cannot read the carried keys, keeping them', async () => {
    const f = await carriedP3();
    delete f.host.incrementalRetryKeys;
    f.setTable(rows(1, 6));
    await expect(f.run('run-2')).rejects.toMatchObject({
      code: 'conflict',
      reason: 'retry_keys_unsupported',
    });
    expect(f.calls).toEqual([]);
    expect(f.record()!.retry).toEqual([expect.objectContaining({ key: { pair_id: 'p3' } })]);
  });

  it('counts a carried key whose row is gone, and drops it', async () => {
    const f = await carriedP3();
    f.setTable(rows(1, 6).filter((row) => row.pair_id !== 'p3'));
    const result = await f.run('run-2');
    expect(result.failures).toMatchObject({ rows: 0, retry_not_found: 1 });
    expect(
      describeAgenticFailures('pair_assessments', result.failures, result.processedKeys.length)
    ).toBe(
      'Agentic model "pair_assessments": 1 key to retry from an earlier run was not found in the source and will not be tried again.'
    );
    expect(f.record()!.retry).toBeUndefined();
  });

  it('drops a carried key whose row is gone even while a backlog waits', async () => {
    const f = fixture(groups);
    const store = memoryStoreWithLimits(groups);
    f.setTable(rows(1, 1005));
    f.fail(['p3']);
    const first = await f.run('run-1', { stateStore: store });
    expect(first.remainingInput).toHaveLength(0);
    f.fail([]);
    // A table larger than one batch: the next run has rows left over, and p3 is gone.
    f.setTable(rows(1, 30_000).filter((row) => row.pair_id !== 'p3'));
    const second = await f.run('run-2', { stateStore: store });
    expect(second.remainingInput).toEqual(['undecided_pairs']);
    expect(second.failures.retry_not_found).toBe(1);
    expect(f.record()!.retry).toBeUndefined();
  });

  it('stops before publication when a failed key is too long to carry', async () => {
    const f = fixture(groups);
    const long = 'x'.repeat(100 * 1024);
    f.setTable([...rows(1, 4), { pair_id: long, updated_at: 5 }]);
    f.fail([long]);
    const error = await f.run('run-1').catch((caught: unknown) => caught as Error);
    expect(error).toMatchObject({ reason: 'too_many_failed_rows', detail: 'key_not_carried' });
    expect(error.message).toContain('one of its values is longer than 96 KiB');
    expect(f.published).toEqual([]);
    expect(f.record()!.values).toEqual({});
  });
});

describe('carried keys in a plan', { timeout: 60_000 }, () => {
  it('carry the keys of a group dropped because one member failed', async () => {
    const f = fixture(false);
    f.host.inputs.undecided_pairs = [
      { name: 'pair_id', type: 'string', nullable: false },
      { name: 'cluster_id', type: 'string', nullable: false },
      { name: 'updated_at', type: 'integer', nullable: false },
    ];
    const first = f.model.plan.steps[0]!;
    first.columns = [
      { name: 'pair_id', type: 'string', nullable: false },
      { name: 'cluster_id', type: 'string', nullable: false },
      { name: 'assessment', type: 'string', nullable: false },
    ];
    f.model.plan.steps.push({
      id: 'review',
      source: { ref: first.id },
      reduce: { over: first.id, group_by: ['cluster_id'] },
      execution: { mode: 'llm_call' },
      instructions: 'Review each cluster.',
      columns: first.columns,
    });
    f.model.output.from = 'review';
    const table = Array.from({ length: 6 }, (_, index) => ({
      pair_id: `p${index}`,
      cluster_id: `c${Math.floor(index / 2)}`,
      updated_at: index + 1,
    }));
    f.setTable(table as unknown as Row[]);
    f.host.executeAgent = async (request) => {
      const keys = request.assignment.processed_keys as { pair_id: string }[];
      if (request.assignment.step_id === 'assess' && keys[0]!.pair_id === 'p3') {
        return {
          contract_version: 2 as const,
          attempt_id: request.assignment.attempt_id,
          status: 'failed' as const,
          usage,
          error: { kind: 'provider' as const, code: 'bad_request', retryable: false },
        };
      }
      const cluster = (request.assignment.input.rows[0] as { cluster_id: string }).cluster_id;
      return {
        contract_version: 2 as const,
        attempt_id: request.assignment.attempt_id,
        status: 'succeeded' as const,
        usage,
        rows: keys.map(({ pair_id }) => ({
          pair_id,
          cluster_id: cluster,
          assessment: 'ok',
          _dogsled_evidence: null,
          _dogsled_confidence: null,
          _dogsled_reason: null,
        })),
      };
    };
    await f.run('run-1');
    expect(f.record()!.retry).toEqual([
      expect.objectContaining({ key: { pair_id: 'p3' }, step_id: 'assess', code: 'bad_request' }),
      expect.objectContaining({
        key: { pair_id: 'p2' },
        step_id: 'review',
        code: 'upstream_failed',
      }),
    ]);
  });
});

describe('key types a host matches exactly', { timeout: 60_000 }, () => {
  it('stop a model whose key type the host leaves out, and say so when skip was asked for', async () => {
    const f = fixture(false);
    // A host whose driver cannot match string keys exactly in this integration.
    f.host.incrementalRetryKeyTypes = () => ['integer', 'boolean'];
    f.model.limits.on_row_failure = 'skip';
    f.setTable(rows(1, 3));
    const clean = await f.run('types-1');
    expect(clean.warnings).toEqual([
      expect.stringContaining('its key columns "pair_id" cannot be matched exactly'),
    ]);
    f.setTable(rows(1, 6));
    f.fail(['p5']);
    await expect(f.run('types-2')).rejects.toBeInstanceOf(AgenticAssignmentError);
  });
});

describe('the check that failed keys fit the cursor', () => {
  it('names a key column name that is too long', () => {
    const name = 'k'.repeat(300);
    expect(() =>
      assertAgenticRetryCapacity({
        retry: [{ key: { [name]: 'v' }, runs: 1, step_id: 's', kind: 'provider', code: 'c' }],
        retryNextRun: 1,
        givenUp: 0,
        notFound: 0,
      })
    ).toThrow('one of its key column names is longer than 256 characters');
  });
});
