/**
 * What happens when one assignment fails for good. Everything here is a pure function of saved
 * state, so one command at a time and group commit decide the same way, and a resumed run
 * decides as the run that saved it did.
 */
import { isAgenticFailureBlocked } from './execution-window.js';
import { AgenticStateError } from './state-errors.js';
import { agenticRetryKeyId, agenticUncarriedKeyColumns } from './retry-keys.js';
import type { JsonValue } from '@bobsled-inc/protocol';
import type { AgenticRunSnapshot } from './state.js';

type Work = AgenticRunSnapshot['work'][number];
type Attempt = Work['attempts'][number];

export type AgenticRowFailureMode = 'skip' | 'stop';

/** The structured reason a work item failed. Kinds and codes only, never provider text. */
export interface AgenticRowFailureReason {
  kind: string;
  code: string;
}

export interface AgenticRowFailurePolicy {
  mode: AgenticRowFailureMode;
  /** The most failed assignments a step may have: a count, or a percentage of its assignments. */
  maxFailedRows: { count: number } | { percent: number };
  /** How many runs in a row an incremental key may fail before it is given up. */
  retryRuns: number;
  /** A host's own rule for failures that must stop the whole run. In memory only. */
  isRunFailure?: (error: AgenticRowFailureReason) => boolean;
}

/** Applied in code, not as schema defaults, so saved definitions keep their digests. */
export const AGENTIC_ROW_FAILURE_DEFAULTS = {
  on_row_failure: 'skip',
  max_failed_rows: '10%',
  row_retry_runs: 3,
} as const;

/** A step whose first this-many settled assignments all failed is stopped. */
export const AGENTIC_FIRST_ROWS_CHECKED = 5;
/** The rate breaker needs at least this many failed assignments in a step. */
export const AGENTIC_MIN_FAILED_ROWS = 5;

const INTERRUPTED: AgenticRowFailureReason = { kind: 'internal', code: 'interrupted' };

export function resolveAgenticRowFailurePolicy(
  limits: {
    on_row_failure?: AgenticRowFailureMode | undefined;
    max_failed_rows?: number | string | undefined;
    row_retry_runs?: number | undefined;
  },
  options: {
    override?: AgenticRowFailureMode | undefined;
    isRunFailure?: ((error: AgenticRowFailureReason) => boolean) | undefined;
  } = {}
): AgenticRowFailurePolicy {
  const max = limits.max_failed_rows ?? AGENTIC_ROW_FAILURE_DEFAULTS.max_failed_rows;
  return {
    mode: options.override ?? limits.on_row_failure ?? AGENTIC_ROW_FAILURE_DEFAULTS.on_row_failure,
    maxFailedRows: typeof max === 'number' ? { count: max } : { percent: Number.parseInt(max, 10) },
    retryRuns: limits.row_retry_runs ?? AGENTIC_ROW_FAILURE_DEFAULTS.row_retry_runs,
    ...(options.isRunFailure ? { isRunFailure: options.isRunFailure } : {}),
  };
}

/**
 * The policy of one invocation: the run option, else the model's limits, else the defaults. The
 * cursor of an incremental model moves past the whole batch, so such a model skips a row only
 * when its host and cursor store can carry the row's key to the next run. Otherwise it stops,
 * and says why when skipping was asked for.
 */
export function agenticRunRowFailurePolicy(
  model: {
    name: string;
    limits: Parameters<typeof resolveAgenticRowFailurePolicy>[0];
    sources: Record<string, { incremental?: unknown }>;
    materialization?: { keys: string[] };
  },
  override: AgenticRowFailureMode | undefined,
  isRunFailure: AgenticRowFailurePolicy['isRunFailure'],
  retry: {
    host: boolean;
    cursors: boolean;
    /** The input columns, which say whether each key can be matched exactly in the source. */
    columns?: readonly { name: string; type: string }[];
    /** The key column types the host matches exactly. Omitted: every type that can be. */
    keyTypes?: readonly string[] | undefined;
  } = { host: false, cursors: false }
): { policy: AgenticRowFailurePolicy; warnings: string[] } {
  if (override !== undefined && override !== 'skip' && override !== 'stop') {
    throw new AgenticStateError('limit', {
      reason: 'invalid_option',
      message: 'onRowFailure must be "skip" or "stop".',
    });
  }
  const policy = resolveAgenticRowFailurePolicy(model.limits, { override, isRunFailure });
  const incremental = Object.values(model.sources).some((source) => source.incremental);
  const uncarried = retry.columns
    ? agenticUncarriedKeyColumns(model.materialization?.keys ?? [], retry.columns, retry.keyTypes)
    : [];
  if (
    !incremental ||
    policy.mode === 'stop' ||
    (retry.host && retry.cursors && !uncarried.length)
  ) {
    return { policy, warnings: [] };
  }
  const missing = !retry.host
    ? 'its host cannot read keys to retry (incrementalRetryKeys)'
    : !retry.cursors
      ? 'its cursor store cannot save keys to retry'
      : `its key columns ${uncarried.map((name) => `"${name}"`).join(', ')} cannot be matched exactly in the source (only string, integer, boolean and date keys can)`;
  // Said only when skipping was asked for; by default the run quietly keeps the old stop.
  const asked = (override ?? model.limits.on_row_failure) === 'skip';
  return {
    policy: { ...policy, mode: 'stop' },
    warnings: asked
      ? [
          `Agentic model "${model.name}" reads incremental input and ${missing}, so a row that fails for good stops the run instead of being tried again on the next run.`,
        ]
      : [],
  };
}

/** An attempt without an outcome that a later invocation found: its process stopped. */
function interruptedBefore(run: AgenticRunSnapshot, attempt: Attempt, revision: number): boolean {
  return (
    !attempt.outcome &&
    (run.execution_windows?.some(
      (window) => window.revision > attempt.start_revision && window.revision < revision
    ) ??
      false)
  );
}

/**
 * Why a work item can make no further attempt at `revision`, or undefined when it still can or
 * is accepted: (a) its last attempt failed and is blocked, (b) its last attempt failed and every
 * attempt is used, or (c) every attempt is used and the last was interrupted.
 */
export function agenticWorkFailure(
  run: AgenticRunSnapshot,
  work: Work,
  revision = run.revision
): AgenticRowFailureReason | undefined {
  if (work.accepted) return undefined;
  const last = work.attempts.at(-1);
  if (!last) return undefined;
  if (last.outcome?.status === 'failed') {
    const { kind, code } = last.outcome.error;
    if (isAgenticFailureBlocked(run, last, revision) || work.attempts.length >= run.max_attempts) {
      return { kind, code };
    }
    return undefined;
  }
  if (work.attempts.length >= run.max_attempts && interruptedBefore(run, last, revision)) {
    return INTERRUPTED;
  }
  return undefined;
}

/** Whether a plan step after this work's step is sealed, which freezes this work. */
export function isAgenticWorkFrozen(
  run: AgenticRunSnapshot,
  work: Work,
  revision = run.revision
): boolean {
  const sealed = run.sealed_steps?.filter((step) => step.revision < revision) ?? [];
  const index = sealed.findIndex((step) => step.id === work.assignment.step_id);
  return index !== -1 && index < sealed.length - 1;
}

/** Why unaccepted work failed, as its last attempt saved it, whatever retry window came later. */
export function agenticSavedFailure(work: Work): AgenticRowFailureReason {
  const outcome = work.attempts.at(-1)?.outcome;
  return outcome?.status === 'failed'
    ? { kind: outcome.error.kind, code: outcome.error.code }
    : INTERRUPTED;
}

/**
 * Why unaccepted work is settled without an answer at `revision`, or undefined when it is
 * accepted or can still be attempted. Work that a later step froze counts too.
 */
export function agenticTerminalFailure(
  run: AgenticRunSnapshot,
  work: Work,
  revision = run.revision
): AgenticRowFailureReason | undefined {
  if (work.accepted) return undefined;
  return (
    agenticWorkFailure(run, work, revision) ??
    (isAgenticWorkFrozen(run, work, revision) ? agenticSavedFailure(work) : undefined)
  );
}

export function isAgenticWorkTerminal(
  run: AgenticRunSnapshot,
  work: Work,
  revision = run.revision
): boolean {
  return agenticTerminalFailure(run, work, revision) !== undefined;
}

/** Accepted, or terminal at `revision`: nothing more can happen to it. */
export function isAgenticWorkSettled(
  run: AgenticRunSnapshot,
  work: Work,
  revision = run.revision
): boolean {
  return !!work.accepted || isAgenticWorkTerminal(run, work, revision);
}

/** Whether every work item is accepted or terminal at the current revision. */
export function isAgenticRunSettled(run: AgenticRunSnapshot): boolean {
  return run.work.every((work) => isAgenticWorkSettled(run, work));
}

/**
 * Whether a completed run may hold its work: each item is accepted, or its last attempt failed or
 * was left without an outcome after every attempt was used. Whether a failure was blocked is not
 * checked here, because a later retry window changes that answer.
 */
export function mayCompleteWith(run: AgenticRunSnapshot): boolean {
  return run.work.every((work) => {
    if (work.accepted) return true;
    const last = work.attempts.at(-1);
    return (
      !!last &&
      (last.outcome?.status === 'failed' ||
        (!last.outcome && work.attempts.length >= run.max_attempts))
    );
  });
}

/** Failures that say the run, not one row, is broken. A host may name its own. */
export function isAgenticRunFailure(
  error: AgenticRowFailureReason,
  policy: Pick<AgenticRowFailurePolicy, 'isRunFailure'>
): boolean {
  if (policy.isRunFailure) return policy.isRunFailure({ kind: error.kind, code: error.code });
  // A refused source request points at the step's configuration, not at one row. A used-up
  // turn limit stays a row failure: some rows need more turns than others.
  return (
    error.kind === 'auth' ||
    error.kind === 'cancellation' ||
    error.code === 'rate_limited' ||
    error.code === 'source_access_denied'
  );
}

/** Kind and code pairs with their counts, most frequent first, then by kind and code. */
export function countAgenticFailureReasons<T extends AgenticRowFailureReason>(
  reasons: readonly T[],
  identity: (reason: T) => string = (reason) => `${reason.kind}\0${reason.code}`
): (T & { count: number })[] {
  const counts = new Map<string, T & { count: number }>();
  for (const reason of reasons) {
    const key = identity(reason);
    const known = counts.get(key);
    if (known) known.count++;
    else counts.set(key, { ...reason, count: 1 });
  }
  return [...counts.values()].sort(
    (left, right) => right.count - left.count || identity(left).localeCompare(identity(right))
  );
}

function describeReasons(reasons: readonly AgenticRowFailureReason[]): string {
  const top = countAgenticFailureReasons(reasons);
  const shown = top
    .slice(0, 3)
    .map((reason) => `${reason.count} ${reason.kind} "${reason.code}"`)
    .join(', ');
  return top.length > 3 ? `${shown}, and others` : shown;
}

/** Where a work item settled: its last finish, or the start of an attempt that was cut off. */
const settledAt = (work: Work): number => {
  const last = work.attempts.at(-1);
  return last?.finish_revision ?? last?.start_revision ?? 0;
};

/** The revision of the latest explicit retry window: failures saved before it no longer count. */
const retryResetRevision = (run: AgenticRunSnapshot): number =>
  run.execution_windows?.filter((window) => window.retry_failed).at(-1)?.revision ?? -1;

/**
 * Whether the failed assignments of one step stop the run. Counted are failures saved since the
 * latest explicit retry (`--agent-retry-failed`), so a retry starts the count again; the rows
 * that failed before it stay left out. Attempts cut off by a crash are not counted: they say
 * nothing about the step. The rules, in order:
 * - `all_rows_failed`: every assignment of the step settled and none was accepted;
 * - `first_rows_failed`: the first five (or all, when fewer) to settle all failed;
 * - `max_failed_rows`: at least five failed and more than `limits.max_failed_rows` allows.
 * A `max_failed_rows` that allows every assignment of the step turns all three off.
 */
export function agenticFailureThresholdStop(
  run: AgenticRunSnapshot,
  stepId: string,
  policy: Pick<AgenticRowFailurePolicy, 'maxFailedRows'>
): AgenticStateError | undefined {
  const reset = retryResetRevision(run);
  // Keys carried from an earlier run are known to have failed; failing again says nothing new
  // about the step, so work made only of them is left out of the count.
  const keys = (run.definition as { resolved: { model: { materialization: { keys: string[] } } } })
    .resolved.model.materialization.keys;
  const carried = new Set(run.retry_carried?.map((entry) => agenticRetryKeyId(entry.key, keys)));
  const onlyCarried = (work: Work) =>
    carried.size > 0 &&
    work.assignment.processed_keys.every((key) =>
      carried.has(agenticRetryKeyId(key as Record<string, JsonValue>, keys))
    );
  let total = 0;
  let accepted = 0;
  let open = 0;
  const settled: { revision: number; failure?: AgenticRowFailureReason }[] = [];
  const failures: AgenticRowFailureReason[] = [];
  for (const work of run.work) {
    if (work.assignment.step_id !== stepId || onlyCarried(work)) continue;
    total++;
    if (work.accepted) {
      accepted++;
      if (settledAt(work) > reset) settled.push({ revision: settledAt(work) });
      continue;
    }
    const failure = agenticTerminalFailure(run, work);
    if (!failure) {
      open++;
      continue;
    }
    if (failure.code === INTERRUPTED.code && failure.kind === INTERRUPTED.kind) continue;
    if (settledAt(work) <= reset) continue;
    failures.push(failure);
    settled.push({ revision: settledAt(work), failure });
  }
  if (!failures.length) return undefined;
  const { maxFailedRows } = policy;
  const allowed =
    'count' in maxFailedRows
      ? maxFailedRows.count
      : Math.floor((maxFailedRows.percent * total) / 100);
  if (allowed >= total) return undefined;
  const limit =
    'count' in maxFailedRows ? String(maxFailedRows.count) : `${maxFailedRows.percent}%`;
  const hint = `Fix the cause, then resume with --agent-resume --agent-retry-failed: the count starts again, and the rows that failed stay out and are tried on the next run. Or set limits.max_failed_rows to at least ${total} (or "100%") and resume to accept them.`;
  const stop = (detail: string, message: string) =>
    new AgenticStateError('limit', { reason: 'too_many_failed_rows', detail, message, hint });
  if (open === 0 && accepted === 0) {
    return stop(
      'all_rows_failed',
      `All ${total} assignments of step "${stepId}" failed (${describeReasons(failures)}), so the step itself looks broken.`
    );
  }
  const firstCount = Math.min(AGENTIC_FIRST_ROWS_CHECKED, total);
  const first = settled.sort((left, right) => left.revision - right.revision).slice(0, firstCount);
  if (first.length === firstCount && first.every((item) => item.failure)) {
    return stop(
      'first_rows_failed',
      `The first ${firstCount} assignments of step "${stepId}" to finish all failed (${describeReasons(first.map((item) => item.failure!))}), so the step itself looks broken. ${failures.length} of ${total} assignments of the step have failed.`
    );
  }
  if (failures.length < AGENTIC_MIN_FAILED_ROWS || failures.length <= allowed) return undefined;
  return stop(
    'max_failed_rows',
    `${failures.length} of ${total} assignments of step "${stepId}" failed (${describeReasons(failures)}), more than limits.max_failed_rows (${limit}) allows.`
  );
}
