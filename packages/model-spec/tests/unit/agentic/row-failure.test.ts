import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import {
  AgenticAssignmentError,
  AgenticHostError,
  AgenticRunSnapshotSchema,
  applyAgenticCheckpoint,
  digestAgenticState,
  executeAgenticRun,
} from '../../../src/agentic/index.js';
import type {
  AgentExecutorRequest,
  AgenticCheckpointCommand,
  AgenticRunKey,
  AgenticRunSnapshot,
  AgenticStateStore,
} from '../../../src/agentic/index.js';
import { createAgenticProgress } from '../../../src/agentic/progress.js';
import { agenticPublicationData } from '../../../src/agentic/publication.js';
import { resolveAgenticModel } from '../../../src/agentic/resolve.js';
import type { AgenticStep } from '../../../src/agentic/model.js';
import { benchmarkWorkload } from '../../support/agentic-benchmark.js';
import { MemoryStateStore, runFixture } from './state-fixture.js';

type Store = AgenticStateStore & {
  state(): AgenticRunSnapshot;
  /** Saves that held more than one command. */
  groups: number;
};

/** The in-memory store, with a group commit when `groups` is set. */
function memoryStore(groups: boolean): Store {
  const base = new MemoryStateStore();
  const store: Store = {
    groups: 0,
    state: () => [...base.runs.values()][0]!,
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
          store.groups++;
          return structuredClone(state);
        },
      };
    },
  };
  return store;
}

const usage = { status: 'measured' as const, input_tokens: 1, output_tokens: 1, total_tokens: 2 };
const failed = (
  request: AgentExecutorRequest,
  error: { kind: 'provider' | 'auth' | 'validation' | 'timeout'; code: string; retryable: boolean }
) => ({
  contract_version: 2 as const,
  attempt_id: request.assignment.attempt_id,
  status: 'failed' as const,
  usage,
  error,
});
const succeeded = (request: AgentExecutorRequest) => ({
  contract_version: 2 as const,
  attempt_id: request.assignment.attempt_id,
  status: 'succeeded' as const,
  usage,
  rows: [],
});
const sortedKeys = (keys: unknown[]) =>
  keys.map((key) => String((key as { pair_id: string }).pair_id)).sort();
const pair = (request: AgentExecutorRequest) => String(request.assignment.group_key.pair_id);
/** Calls that return after a short, uneven wait, so that a group commit has company. */
const uneven = (request: AgentExecutorRequest) =>
  delay(1 + ((Number(pair(request).slice(1)) * 7) % 5));

function setup(count: number, groups: boolean, concurrency = 3) {
  const f = runFixture(count);
  f.host.concurrency = concurrency;
  const stateStore = memoryStore(groups);
  const options = {
    projectDirectory: '/not-used',
    stateStore,
    run: { id: 'rows', mode: 'start' as const },
  };
  return {
    ...f,
    stateStore,
    options,
    run: (extra: Record<string, unknown> = {}) =>
      executeAgenticRun(f.host, f.context(), { ...options, ...extra }),
    resume: (extra: Record<string, unknown> = {}) =>
      executeAgenticRun(f.host, f.context(), {
        ...options,
        run: { id: 'rows', mode: 'resume' as const },
        ...extra,
      }),
  };
}

// Every scheduler scenario runs one command at a time and with group commit.
describe.each([
  ['one command at a time', false],
  ['group commit', true],
])('a row that fails for good (%s)', { timeout: 60_000 }, (_name, groups) => {
  it('is left out while the other rows complete, and no other call is stopped', async () => {
    const f = setup(20, groups);
    // Each call's signal ends with the call, so it is read while the call is still running.
    const abortedWhileRunning: boolean[] = [];
    f.host.executeAgent = async (request) => {
      await uneven(request);
      abortedWhileRunning.push(request.signal.aborted);
      if (pair(request) === 'p7') {
        return failed(request, { kind: 'provider', code: 'bad_request', retryable: false });
      }
      return succeeded(request);
    };
    const result = await f.run();
    expect(result.status).toBe('execution_complete');
    expect(result.processedKeys).toHaveLength(19);
    expect(result.processedKeys).not.toContainEqual({ pair_id: 'p7' });
    expect(result.failures).toEqual({
      rows: 1,
      reasons: [{ step_id: 'assess', kind: 'provider', code: 'bad_request', count: 1 }],
      keys: [{ pair_id: 'p7' }],
      retry_next_run: 1,
      given_up: 0,
    });
    expect(abortedWhileRunning).toHaveLength(20);
    expect(abortedWhileRunning.some(Boolean)).toBe(false);
    const state = f.stateStore.state();
    expect(state.status).toBe('execution_complete');
    // The saved output agrees with what the run returned, which publication digests.
    expect(agenticPublicationData(state).processedKeys).toEqual(result.processedKeys);
    if (groups) expect(f.stateStore.groups).toBeGreaterThan(0);
  });

  it('is skipped after its retryable failures use every attempt, and every attempt is charged', async () => {
    const f = setup(4, groups);
    f.host.priceUsage = () => 0.01;
    f.host.executeAgent = async (request) => {
      await uneven(request);
      return pair(request) === 'p2'
        ? failed(request, { kind: 'timeout', code: 'deadline', retryable: true })
        : succeeded(request);
    };
    const result = await f.run();
    expect(result.failures.reasons).toEqual([
      { step_id: 'assess', kind: 'timeout', code: 'deadline', count: 1 },
    ]);
    const state = f.stateStore.state();
    const work = state.work.find((item) => item.assignment.group_key.pair_id === 'p2')!;
    expect(work.attempts).toHaveLength(3);
    expect(work.attempts.every((attempt) => attempt.charge === 2)).toBe(true);
    expect(state.charged).toBe(2 * 6);
    expect(state.charged_microusd).toBe(6 * 10_000);
  });

  it.each([
    ['an auth failure', { kind: 'auth' as const, code: 'invalid_key', retryable: false }],
    [
      'rate limiting that outlasts the attempts',
      { kind: 'provider' as const, code: 'rate_limited', retryable: true },
    ],
    [
      'a code the host names',
      { kind: 'validation' as const, code: 'bad_config', retryable: false },
    ],
  ])('still stops the run and its calls for %s', async (_case, error) => {
    const f = setup(6, groups);
    f.host.isRunFailure = (failure) =>
      failure.code === 'bad_config' || failure.kind === 'auth' || failure.code === 'rate_limited';
    const signals: AbortSignal[] = [];
    f.host.executeAgent = async (request) => {
      signals.push(request.signal);
      if (pair(request) === 'p1') {
        await delay(5);
        return failed(request, error);
      }
      await delay(500, undefined, { signal: request.signal }).catch(() => undefined);
      return succeeded(request);
    };
    await expect(f.run()).rejects.toBeInstanceOf(AgenticAssignmentError);
    expect(signals.some((signal) => signal.aborted)).toBe(true);
  });

  it('stops without a host rule for auth and leaves a host code to the host', async () => {
    const f = setup(3, groups);
    f.host.executeAgent = async (request) =>
      pair(request) === 'p1'
        ? failed(request, { kind: 'auth', code: 'invalid_key', retryable: false })
        : succeeded(request);
    await expect(f.run()).rejects.toBeInstanceOf(AgenticAssignmentError);
    const g = setup(3, groups);
    // Without the host rule, a configuration code is one row's failure.
    g.host.executeAgent = async (request) =>
      pair(request) === 'p1'
        ? failed(request, { kind: 'validation', code: 'bad_config', retryable: false })
        : succeeded(request);
    expect((await g.run()).failures.rows).toBe(1);
  });

  it('still stops the run when an executor throws', async () => {
    const f = setup(5, groups);
    f.host.executeAgent = async (request) => {
      if (pair(request) === 'p1') throw new Error('Synthetic executor failure');
      return succeeded(request);
    };
    await expect(f.run()).rejects.toBeInstanceOf(AgenticHostError);
  });

  it('stops a step when more rows fail than limits.max_failed_rows allows', async () => {
    const failing = (count: number) => (request: AgentExecutorRequest) => {
      const index = Number(pair(request).slice(1));
      // Failures spread through the run, so the first rows to settle are mixed.
      return index % 9 === 8 && index < 9 * count
        ? failed(request, { kind: 'provider', code: 'bad_request', retryable: false })
        : succeeded(request);
    };
    const over = setup(100, groups);
    over.host.executeAgent = failing(11);
    await expect(over.run()).rejects.toMatchObject({
      code: 'limit',
      reason: 'too_many_failed_rows',
    });
    const at = setup(100, groups);
    at.host.executeAgent = failing(10);
    expect((await at.run()).failures.rows).toBe(10);
  });

  it('takes an absolute limits.max_failed_rows', async () => {
    const run = async (failures: number) => {
      const f = setup(30, groups);
      f.model.limits.max_failed_rows = 5;
      f.host.executeAgent = async (request) => {
        const index = Number(pair(request).slice(1));
        return index % 4 === 3 && index < 4 * failures
          ? failed(request, { kind: 'provider', code: 'bad_request', retryable: false })
          : succeeded(request);
      };
      return f.run();
    };
    expect((await run(5)).failures.rows).toBe(5);
    await expect(run(6)).rejects.toMatchObject({ reason: 'too_many_failed_rows' });
  });

  it('stops a step whose first five rows to finish all failed, after few calls', async () => {
    const f = setup(50, groups, 4);
    let calls = 0;
    f.host.executeAgent = async (request) => {
      calls++;
      await uneven(request);
      return failed(request, { kind: 'provider', code: 'bad_request', retryable: false });
    };
    const error = await f.run().catch((caught: unknown) => caught as Error);
    expect(error).toMatchObject({ code: 'limit', reason: 'too_many_failed_rows' });
    expect(error.message).toContain('The first 5 assignments of step "assess"');
    expect(error.message).not.toContain('Synthetic');
    expect(calls).toBeLessThanOrEqual(5 + 4);
  });

  it('keeps the old stop with on_row_failure: stop, from the model or the run option', async () => {
    const fail = (request: AgentExecutorRequest) =>
      pair(request) === 'p1'
        ? failed(request, { kind: 'provider', code: 'bad_request', retryable: false })
        : succeeded(request);
    const fromModel = setup(3, groups);
    fromModel.model.limits.on_row_failure = 'stop';
    fromModel.host.executeAgent = fail;
    await expect(fromModel.run()).rejects.toBeInstanceOf(AgenticAssignmentError);
    const fromOption = setup(3, groups);
    fromOption.host.executeAgent = fail;
    await expect(fromOption.run({ onRowFailure: 'stop' })).rejects.toBeInstanceOf(
      AgenticAssignmentError
    );
    // The run option overrides the model.
    const overridden = setup(3, groups);
    overridden.model.limits.on_row_failure = 'stop';
    overridden.host.executeAgent = fail;
    expect((await overridden.run({ onRowFailure: 'skip' })).failures.rows).toBe(1);
  });

  it('resumes after a stop without calling a saved failed row again', async () => {
    const f = setup(6, groups, 1);
    const calls: string[] = [];
    f.host.executeAgent = async (request) => {
      calls.push(pair(request));
      if (pair(request) === 'p1') {
        return failed(request, { kind: 'provider', code: 'bad_request', retryable: false });
      }
      if (pair(request) === 'p3') throw new Error('Synthetic executor failure');
      return succeeded(request);
    };
    await expect(f.run()).rejects.toBeInstanceOf(AgenticHostError);
    calls.length = 0;
    f.host.executeAgent = async (request) => {
      calls.push(pair(request));
      return succeeded(request);
    };
    const result = await f.resume();
    expect(calls).not.toContain('p1');
    expect(calls).toContain('p3');
    expect(result.failures.keys).toEqual([{ pair_id: 'p1' }]);
    expect(result.processedKeys).toHaveLength(5);
  });

  it('gives a non-retryable failure one more attempt on an explicit retry', async () => {
    const f = setup(4, groups, 1);
    // Stop at p2 so that the run can still be resumed with the failure saved.
    f.host.executeAgent = async (request) => {
      if (pair(request) === 'p0') {
        return failed(request, { kind: 'provider', code: 'bad_request', retryable: false });
      }
      if (pair(request) === 'p2') throw new Error('Synthetic executor failure');
      return succeeded(request);
    };
    await expect(f.run()).rejects.toBeInstanceOf(AgenticHostError);
    const calls: string[] = [];
    f.host.executeAgent = async (request) => {
      calls.push(pair(request));
      return succeeded(request);
    };
    const result = await f.resume({ retryFailedAssignments: true });
    expect(calls).toContain('p0');
    expect(result.failures.rows).toBe(0);
    expect(result.processedKeys).toHaveLength(4);
    const work = f.stateStore.state().work[0]!;
    expect(work.attempts).toHaveLength(2);
    expect(work.accepted?.status).toBe('succeeded');
  });

  it('keeps counting failed attempts toward the spend cap and stops there', async () => {
    const f = setup(10, groups, 2);
    const large = {
      status: 'measured' as const,
      input_tokens: 600,
      output_tokens: 400,
      total_tokens: 1000,
    };
    f.model.limits.tokens = 3500;
    // Every other row fails, so the cap is reached before the failure limits.
    f.host.executeAgent = async (request) => {
      await delay(2);
      const answer =
        Number(pair(request).slice(1)) % 2 === 0
          ? failed(request, { kind: 'provider', code: 'bad_request', retryable: false })
          : succeeded(request);
      return { ...answer, usage: large };
    };
    const error = await f.run().catch((caught: unknown) => caught as Error);
    expect(error).toMatchObject({ code: 'limit', reason: 'spend_cap_reached' });
    const state = f.stateStore.state();
    const failedWork = state.work.filter((work) => work.attempts.length && !work.accepted);
    expect(failedWork.length).toBeGreaterThan(0);
    expect(failedWork.every((work) => work.attempts[0]!.charge === 1000)).toBe(true);
    const charged = state.work.flatMap((work) => work.attempts).map((attempt) => attempt.charge);
    expect(state.charged).toBe(charged.reduce((sum, charge) => sum + charge, 0));
    expect(state.charged).toBeGreaterThanOrEqual(3500);
  });
});

describe('progress with rows that failed for good', () => {
  it('counts an interrupted row that used every attempt as failed, and skips it', async () => {
    const f = setup(3, false, 1);
    f.host.executeAgent = async (request) => {
      if (pair(request) === 'p1') throw new Error('Synthetic executor failure');
      return succeeded(request);
    };
    await expect(f.run({ maxAttempts: 1 })).rejects.toBeInstanceOf(AgenticHostError);
    const reports: ReturnType<typeof createAgenticProgress>[] = [];
    f.host.executeAgent = async (request) => succeeded(request);
    const result = await f.resume({
      maxAttempts: 1,
      onProgress: (progress: ReturnType<typeof createAgenticProgress>) => {
        reports.push(progress);
      },
    });
    expect(reports[0]).toMatchObject({ failed: 1, running: 0 });
    expect(reports.at(-1)).toMatchObject({ accepted: 2, failed: 1, pending: 0 });
    expect(result.failures.reasons).toEqual([
      { step_id: 'assess', kind: 'internal', code: 'interrupted', count: 1 },
    ]);
  });
});

/** Eight pairs in two clusters of four, assessed one by one and then reviewed by cluster. */
function plan(groups: boolean, second?: 'verify') {
  const w = benchmarkWorkload(10, 'plan', 1000);
  w.host.concurrency = 2;
  if (second) {
    const first = w.model.plan.steps[0]!;
    w.model.plan.steps.splice(1, 0, { ...structuredClone(first), id: second });
    const review = w.model.plan.steps[2]!;
    if (!('reduce' in review)) throw new Error('Expected a reduce step');
    review.reduce.over = [first.id, second];
  }
  const stateStore = memoryStore(groups);
  const options = {
    projectDirectory: '/not-used',
    stateStore,
    run: { id: 'plan-rows', mode: 'start' as const },
  };
  const context = () => ({
    ...w.context(),
    resolved: resolveAgenticModel(w.model, w.host),
  });
  return { ...w, stateStore, options, context };
}

describe.each([
  ['one command at a time', false],
  ['group commit', true],
])('a plan with a row that fails for good (%s)', { timeout: 60_000 }, (_name, groups) => {
  it('drops the whole downstream group of a failed row and reports it', async () => {
    const p = plan(groups);
    const succeed = p.host.executeAgent;
    p.host.executeAgent = async (request) =>
      request.assignment.step_id === 'assess' && request.assignment.group_key.pair_id === 'p5'
        ? failed(request, { kind: 'provider', code: 'bad_request', retryable: false })
        : succeed(request);
    const result = await executeAgenticRun(p.host, p.context(), p.options);
    const state = p.stateStore.state();
    const review = state.work.filter((work) => work.assignment.step_id === 'review');
    expect(review.map((work) => work.assignment.group_key)).toEqual([{ cluster_id: 'c0' }]);
    expect(sortedKeys(result.processedKeys)).toEqual(['p0', 'p1', 'p2', 'p3']);
    expect(result.failures.rows).toBe(4);
    expect(result.failures.reasons).toEqual([
      { step_id: 'review', kind: 'validation', code: 'upstream_failed', count: 3 },
      { step_id: 'assess', kind: 'provider', code: 'bad_request', count: 1 },
    ]);
    // The row's own failure first, then the rest of its group in key order.
    expect(result.failures.keys[0]).toEqual({ pair_id: 'p5' });
    expect(sortedKeys(result.failures.keys)).toEqual(['p4', 'p5', 'p6', 'p7']);
  });

  it('removes a failed key from every input of a reduce over two steps', async () => {
    const p = plan(groups, 'verify');
    const succeed = p.host.executeAgent;
    p.host.executeAgent = async (request) =>
      request.assignment.step_id === 'assess' && request.assignment.group_key.pair_id === 'p1'
        ? failed(request, { kind: 'provider', code: 'bad_request', retryable: false })
        : succeed(request);
    const result = await executeAgenticRun(p.host, p.context(), p.options);
    expect(sortedKeys(result.processedKeys)).toEqual(['p4', 'p5', 'p6', 'p7']);
    const review = p.stateStore.state().work.filter((work) => work.assignment.step_id === 'review');
    expect(review).toHaveLength(1);
    expect(Object.keys(review[0]!.assignment.inputs!)).toEqual(['assess', 'verify']);
  });

  it('freezes failed work once a later step is sealed, even for an explicit retry', async () => {
    const p = plan(groups);
    const succeed = p.host.executeAgent;
    p.host.executeAgent = async (request) => {
      if (request.assignment.step_id === 'review') throw new Error('Synthetic executor failure');
      return request.assignment.group_key.pair_id === 'p5'
        ? failed(request, { kind: 'provider', code: 'bad_request', retryable: false })
        : succeed(request);
    };
    await expect(executeAgenticRun(p.host, p.context(), p.options)).rejects.toBeInstanceOf(
      AgenticHostError
    );
    let state = p.stateStore.state();
    const index = state.work.findIndex(
      (work) => work.assignment.step_id === 'assess' && !work.accepted
    );
    // An explicit retry window would unblock the failure if the later step had not read it.
    state = applyAgenticCheckpoint(state, {
      type: 'begin_execution',
      operation_id: 'retry',
      retry_failed: true,
      expected_revision: state.revision,
      started_at: new Date().toISOString(),
      token_limit: null,
      cost_limit_microusd: null,
    });
    expect(() =>
      applyAgenticCheckpoint(state, {
        type: 'start_attempt',
        operation_id: 'start_attempt:again',
        expected_revision: state.revision,
        work: index,
        attempt_id: 'again',
        charge: 1,
        charge_microusd: 0,
      })
    ).toThrow(expect.objectContaining({ code: 'conflict' }));
    // A resume with a retry completes the plan without that row.
    p.host.executeAgent = succeed;
    const result = await executeAgenticRun(p.host, p.context(), {
      ...p.options,
      run: { id: 'plan-rows', mode: 'resume' },
      retryFailedAssignments: true,
    });
    expect(result.failures.rows).toBe(4);
  });
});

describe('checkpoints of runs with failed rows', () => {
  async function completed() {
    const f = setup(3, false, 1);
    f.host.executeAgent = async (request) =>
      pair(request) === 'p1'
        ? failed(request, { kind: 'provider', code: 'bad_request', retryable: false })
        : succeeded(request);
    await f.run();
    return f.stateStore.state();
  }

  it('accepts a completed snapshot with failed work, and refuses one whose failure was not final', async () => {
    const state = await completed();
    expect(AgenticRunSnapshotSchema.safeParse(state).success).toBe(true);
    const unfinished = structuredClone(state);
    // The last attempt of unaccepted work in a completed run must have failed or been cut off.
    unfinished.work[1]!.attempts.pop();
    unfinished.charged -= 2;
    unfinished.charged_microusd = 0;
    expect(AgenticRunSnapshotSchema.safeParse(unfinished).success).toBe(false);
  });

  it('completes with terminal failed work and refuses work that can still be attempted', async () => {
    const f = setup(2, false, 1);
    f.host.executeAgent = async (request) => {
      if (pair(request) === 'p1') throw new Error('Synthetic executor failure');
      return succeeded(request);
    };
    await expect(f.run()).rejects.toBeInstanceOf(AgenticHostError);
    let state = f.stateStore.state();
    const complete = (snapshot: AgenticRunSnapshot) =>
      applyAgenticCheckpoint(snapshot, {
        type: 'complete',
        operation_id: 'complete',
        expected_revision: snapshot.revision,
      });
    // p1's attempt was cut off and it has attempts left: it is not final.
    expect(() => complete(state)).toThrow(expect.objectContaining({ code: 'conflict' }));
    const finish = (attempt: string, retryable: boolean) => {
      state = applyAgenticCheckpoint(state, {
        type: 'finish_attempt',
        operation_id: `finish_attempt:${attempt}`,
        expected_revision: state.revision,
        work: 1,
        attempt_id: attempt,
        outcome: {
          contract_version: 2,
          attempt_id: attempt,
          status: 'failed',
          usage,
          error: { kind: 'provider', code: 'bad_request', retryable },
        },
        charge: 2,
        charge_microusd: 0,
      });
    };
    finish(state.work[1]!.attempts[0]!.id, true);
    expect(() => complete(state)).toThrow(expect.objectContaining({ code: 'conflict' }));
    state = applyAgenticCheckpoint(state, {
      type: 'start_attempt',
      operation_id: 'start_attempt:second',
      expected_revision: state.revision,
      work: 1,
      attempt_id: 'second',
      charge: 1,
      charge_microusd: 0,
    });
    finish('second', false);
    expect(complete(state).status).toBe('execution_complete');
  });

  it('refuses a later step while earlier work can still be attempted', async () => {
    const p = plan(false);
    const succeed = p.host.executeAgent;
    p.host.executeAgent = async (request) => {
      if (request.assignment.group_key.pair_id === 'p5') {
        return failed(request, { kind: 'provider', code: 'bad_request', retryable: true });
      }
      return succeed(request);
    };
    // One attempt per row leaves p5's retryable failure final; three leave it open.
    await executeAgenticRun(p.host, p.context(), { ...p.options, maxAttempts: 1 });
    const state = p.stateStore.state();
    const seal = state.sealed_steps![1]!;
    const open = structuredClone(state);
    // The same run, had it allowed more attempts, could not have read the failure yet.
    (open as { max_attempts: number }).max_attempts = 3;
    (open.definition as { maxAttempts: number }).maxAttempts = 3;
    open.identity = digestAgenticState(open.definition);
    expect(seal.revision).toBeGreaterThan(0);
    expect(AgenticRunSnapshotSchema.safeParse(open).success).toBe(false);
  });
});

const badRequest = (request: AgentExecutorRequest) =>
  failed(request, { kind: 'provider', code: 'bad_request', retryable: false });

describe.each([
  ['one command at a time', false],
  ['group commit', true],
])('the failure limits (%s)', { timeout: 60_000 }, (_name, groups) => {
  it('can be resumed after a stop that counted used-up attempts, with an explicit retry', async () => {
    const f = setup(20, groups, 1);
    f.host.executeAgent = async (request) =>
      failed(request, { kind: 'timeout', code: 'deadline', retryable: true });
    const stopped = await f.run().catch((caught: unknown) => caught as Error);
    expect(stopped).toMatchObject({ reason: 'too_many_failed_rows', detail: 'first_rows_failed' });
    expect(stopped.message).toContain('--agent-retry-failed');
    f.host.executeAgent = async (request) => succeeded(request);
    // A plain resume counts the same failures, so it stops the same way.
    await expect(f.resume()).rejects.toMatchObject({ detail: 'first_rows_failed' });
    const result = await f.resume({ retryFailedAssignments: true });
    expect(result.failures.rows).toBe(5);
    expect(result.processedKeys).toHaveLength(15);
  });

  it('can be resumed after a stop by allowing every row with max_failed_rows', async () => {
    const f = setup(20, groups, 1);
    f.host.executeAgent = async (request) => badRequest(request);
    await expect(f.run()).rejects.toMatchObject({ reason: 'too_many_failed_rows' });
    f.model.limits.max_failed_rows = '100%';
    f.host.executeAgent = async (request) => succeeded(request);
    const result = await f.resume();
    expect(result.failures.rows).toBe(5);
    expect(result.processedKeys).toHaveLength(15);
  });

  it('does not count attempts cut off by a crash toward the limits', async () => {
    const f = setup(20, groups, 8);
    f.host.executeAgent = async (request) => {
      if (pair(request) === 'p0') {
        await delay(5);
        throw new Error('Synthetic executor failure');
      }
      await delay(1_000, undefined, { signal: request.signal }).catch(() => undefined);
      return succeeded(request);
    };
    await expect(f.run({ maxAttempts: 1 })).rejects.toBeInstanceOf(AgenticHostError);
    const cut = f.stateStore.state().work.filter((work) => work.attempts.length).length;
    expect(cut).toBeGreaterThanOrEqual(5);
    f.host.executeAgent = async (request) => succeeded(request);
    const result = await f.resume({ maxAttempts: 1 });
    expect(result.failures.reasons).toEqual([
      { step_id: 'assess', kind: 'internal', code: 'interrupted', count: cut },
    ]);
    expect(result.processedKeys).toHaveLength(20 - cut);
  });

  it('stops a step of fewer than five rows when all of them fail', async () => {
    const f = setup(3, groups);
    f.host.executeAgent = async (request) => badRequest(request);
    await expect(f.run()).rejects.toMatchObject({
      reason: 'too_many_failed_rows',
      detail: 'all_rows_failed',
    });
    const allowed = setup(3, groups);
    allowed.model.limits.max_failed_rows = '100%';
    allowed.host.executeAgent = async (request) => badRequest(request);
    expect((await allowed.run()).failures.rows).toBe(3);
  });

  it('stops a reduce step whose only group fails', async () => {
    const w = benchmarkWorkload(5, 'plan', 1000);
    const succeed = w.host.executeAgent;
    w.host.executeAgent = async (request) =>
      request.assignment.step_id === 'review' ? badRequest(request) : succeed(request);
    await expect(
      executeAgenticRun(
        w.host,
        { ...w.context(), resolved: resolveAgenticModel(w.model, w.host) },
        {
          projectDirectory: '/not-used',
          stateStore: memoryStore(groups),
          run: { id: 'one-group', mode: 'start' },
        }
      )
    ).rejects.toMatchObject({ detail: 'all_rows_failed' });
  });

  it('stops the run for a refused source request, which points at configuration', async () => {
    const f = setup(4, groups);
    f.host.executeAgent = async (request) =>
      pair(request) === 'p1'
        ? failed(request, { kind: 'validation', code: 'source_access_denied', retryable: false })
        : succeeded(request);
    await expect(f.run()).rejects.toBeInstanceOf(AgenticAssignmentError);
  });
});

describe.each([
  ['one command at a time', false],
  ['group commit', true],
])(
  'a plan whose later step needs what a failed row would have said (%s)',
  { timeout: 60_000 },
  (_name, groups) => {
    it('drops every group of the later step: classify each row, then summarise each class', async () => {
      const p = plan(groups);
      // The source has no class: the first step's answer gives it.
      p.host.inputs.undecided_pairs = [
        { name: 'pair_id', type: 'string', nullable: false },
        { name: 'evidence', type: 'string', nullable: false },
      ];
      p.host.prepare = async () =>
        Array.from({ length: 8 }, (_, index) => ({ pair_id: `p${index}`, evidence: 'e' }));
      p.host.executeAgent = async (request) => {
        const keys = request.assignment.processed_keys as { pair_id: string }[];
        if (request.assignment.step_id === 'assess' && keys[0]!.pair_id === 'p5') {
          return badRequest(request);
        }
        return {
          ...succeeded(request),
          rows: keys.map(({ pair_id }) => ({
            pair_id,
            cluster_id: `c${Math.floor(Number(pair_id.slice(1)) / 4)}`,
            assessment: 'ok',
            _dogsled_evidence: null,
            _dogsled_confidence: null,
            _dogsled_reason: null,
          })),
        };
      };
      const result = await executeAgenticRun(p.host, p.context(), p.options);
      expect(
        p.stateStore.state().work.filter((work) => work.assignment.step_id === 'review')
      ).toEqual([]);
      expect(result.processedKeys).toEqual([]);
      expect(result.failures.rows).toBe(8);
      expect(result.failures.reasons).toEqual([
        { step_id: 'review', kind: 'validation', code: 'upstream_failed', count: 7 },
        { step_id: 'assess', kind: 'provider', code: 'bad_request', count: 1 },
      ]);
    });

    it('reports no failed rows when only a step after the output step failed', async () => {
      const p = plan(groups);
      p.model.output.from = 'assess';
      const succeed = p.host.executeAgent;
      p.host.executeAgent = async (request) =>
        request.assignment.step_id === 'review' && request.assignment.group_key.cluster_id === 'c1'
          ? badRequest(request)
          : succeed(request);
      const result = await executeAgenticRun(p.host, p.context(), p.options);
      expect(result.processedKeys).toHaveLength(8);
      expect(result.failures.rows).toBe(0);
    });

    it('keeps work a later step read left out, even if the host now calls its failure run-level', async () => {
      const p = plan(groups);
      const succeed = p.host.executeAgent;
      p.host.executeAgent = async (request) => {
        if (request.assignment.step_id === 'review') throw new Error('Synthetic executor failure');
        return request.assignment.group_key.pair_id === 'p5'
          ? failed(request, { kind: 'provider', code: 'odd_reply', retryable: false })
          : succeed(request);
      };
      await expect(executeAgenticRun(p.host, p.context(), p.options)).rejects.toBeInstanceOf(
        AgenticHostError
      );
      p.host.executeAgent = succeed;
      p.host.isRunFailure = (error) => error.code === 'odd_reply';
      const result = await executeAgenticRun(p.host, p.context(), {
        ...p.options,
        run: { id: 'plan-rows', mode: 'resume' },
      });
      expect(result.failures.rows).toBe(4);
    });
  }
);

describe('one command at a time and group commit', () => {
  it('stop at the same row with the same message', { timeout: 60_000 }, async () => {
    const stop = async (groups: boolean) => {
      const f = setup(20, groups, 1);
      f.host.executeAgent = async (request) =>
        pair(request) === 'p0' ? succeeded(request) : badRequest(request);
      const error = await f.run().catch((caught: unknown) => caught as Error);
      const finished = f.stateStore
        .state()
        .work.filter((work) => work.attempts.some((attempt) => attempt.outcome))
        .map((work) => work.assignment.group_key.pair_id);
      return { message: error.message, finished };
    };
    const single = await stop(false);
    const grouped = await stop(true);
    expect(single.message).toContain('too_many_failed_rows');
    expect(grouped).toEqual(single);
  });
});

/** assess (map) → verify (map over assess, by pair) → review (reduce over verify, by cluster). */
function threeSteps(groups: boolean) {
  const p = plan(groups);
  const [assess, review] = p.model.plan.steps as [AgenticStep, AgenticStep];
  const verify = {
    ...structuredClone(assess),
    id: 'verify',
    source: { ref: assess.id },
    map: { over: assess.id, group_by: ['pair_id'] },
  } as AgenticStep;
  if (!('reduce' in review)) throw new Error('Expected a reduce step');
  review.source = { ref: 'verify' };
  review.reduce.over = 'verify';
  p.model.plan.steps.splice(1, 0, verify);
  return p;
}

describe.each([
  ['one command at a time', false],
  ['group commit', true],
])(
  'a plan of three steps with a row that fails in the first (%s)',
  { timeout: 60_000 },
  (_name, groups) => {
    it('drops only the group of the last step that the failed row belongs to', async () => {
      const p = threeSteps(groups);
      const succeed = p.host.executeAgent;
      p.host.executeAgent = async (request) =>
        request.assignment.step_id === 'assess' && request.assignment.group_key.pair_id === 'p5'
          ? badRequest(request)
          : succeed(request);
      const result = await executeAgenticRun(p.host, p.context(), p.options);
      const review = p.stateStore
        .state()
        .work.filter((work) => work.assignment.step_id === 'review');
      expect(review.map((work) => work.assignment.group_key)).toEqual([{ cluster_id: 'c0' }]);
      expect(sortedKeys(result.processedKeys)).toEqual(['p0', 'p1', 'p2', 'p3']);
      expect(result.failures.reasons).toEqual([
        { step_id: 'review', kind: 'validation', code: 'upstream_failed', count: 3 },
        { step_id: 'assess', kind: 'provider', code: 'bad_request', count: 1 },
      ]);
    });

    it('still drops the whole last step when nothing upstream knows the failed row’s group', async () => {
      const p = threeSteps(groups);
      p.host.inputs.undecided_pairs = [
        { name: 'pair_id', type: 'string', nullable: false },
        { name: 'evidence', type: 'string', nullable: false },
      ];
      p.host.prepare = async () =>
        Array.from({ length: 8 }, (_, index) => ({ pair_id: `p${index}`, evidence: 'e' }));
      p.host.executeAgent = async (request) => {
        const keys = request.assignment.processed_keys as { pair_id: string }[];
        if (request.assignment.step_id === 'assess' && keys[0]!.pair_id === 'p5') {
          return badRequest(request);
        }
        return {
          ...succeeded(request),
          rows: keys.map(({ pair_id }) => ({
            pair_id,
            cluster_id: `c${Math.floor(Number(pair_id.slice(1)) / 4)}`,
            assessment: 'ok',
            _dogsled_evidence: null,
            _dogsled_confidence: null,
            _dogsled_reason: null,
          })),
        };
      };
      const result = await executeAgenticRun(p.host, p.context(), p.options);
      expect(
        p.stateStore.state().work.filter((work) => work.assignment.step_id === 'review')
      ).toEqual([]);
      expect(result.processedKeys).toEqual([]);
      expect(result.failures.rows).toBe(8);
    });
  }
);
