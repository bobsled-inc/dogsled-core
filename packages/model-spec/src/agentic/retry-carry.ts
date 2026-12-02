/**
 * Incremental models: which keys a run carries to the next one. The cursor moves past the whole
 * batch, so a key that failed for good is saved with the cursor and read back by the next run.
 */
import type { JsonValue } from '@bobsled-inc/protocol';
import {
  AGENTIC_MAX_RETRY_BYTES,
  AGENTIC_MAX_RETRY_ENTRIES,
  type AgenticRetryEntry,
} from './cursor.js';
import { agenticFailedKeys } from './failure-summary.js';
import { AgenticStateError } from './state-errors.js';
import { digestAgenticState, type AgenticRunSnapshot } from './state.js';

/** A key's identity: its values in materialization-key order. */
export function agenticRetryKeyId(row: Record<string, JsonValue>, keys: readonly string[]): string {
  return digestAgenticState(keys.map((name) => row[name] ?? null));
}

const materializationKeys = (run: AgenticRunSnapshot): string[] =>
  (run.definition as { resolved: { model: { materialization: { keys: string[] } } } }).resolved
    .model.materialization.keys;

export interface AgenticRetryOutcome {
  /** The list to commit with the cursor. */
  retry: AgenticRetryEntry[];
  /** Keys that failed this run and the next run tries again. */
  retryNextRun: number;
  /** Keys that failed `row_retry_runs` runs in a row and are no longer tried. */
  givenUp: number;
}

/**
 * The next list, worked out from the frozen run only, so a repeated commit saves the same list:
 * each key that failed this run with its count of failed runs in a row, until it reaches
 * `retryRuns`. Keys that succeeded leave the list, and so do carried keys the source no longer
 * returned. When the batch stopped short, a carried key it did not reach stays as it was.
 */
export function nextAgenticRetryList(
  run: AgenticRunSnapshot,
  retryRuns: number
): AgenticRetryOutcome {
  const keys = materializationKeys(run);
  const carried = new Map(
    (run.retry_carried ?? []).map((entry) => [agenticRetryKeyId(entry.key, keys), entry])
  );
  const retry: AgenticRetryEntry[] = [];
  const failedIds = new Set<string>();
  let givenUp = 0;
  for (const failed of agenticFailedKeys(run)) {
    const id = agenticRetryKeyId(failed.key, keys);
    failedIds.add(id);
    const runs = (carried.get(id)?.runs ?? 0) + 1;
    if (runs >= retryRuns) {
      givenUp++;
      continue;
    }
    const key = Object.fromEntries(
      keys.map((name) => [name, failed.key[name]])
    ) as AgenticRetryEntry['key'];
    retry.push({ key, runs, step_id: failed.step_id, kind: failed.kind, code: failed.code });
  }
  const retryNextRun = retry.length;
  if (carried.size && Object.values(run.plan_inputs ?? {}).some((input) => input.more)) {
    const seen = new Set(
      run.work.flatMap((work) =>
        work.assignment.processed_keys.map((key) =>
          agenticRetryKeyId(key as Record<string, JsonValue>, keys)
        )
      )
    );
    for (const [id, entry] of carried) {
      if (!seen.has(id) && !failedIds.has(id)) retry.push(entry);
    }
  }
  return { retry, retryNextRun, givenUp };
}

/** Stops the run before it completes when the list would not fit in the cursor record. */
export function assertAgenticRetryCapacity(outcome: AgenticRetryOutcome): void {
  const bytes = Buffer.byteLength(JSON.stringify(outcome.retry));
  if (outcome.retry.length <= AGENTIC_MAX_RETRY_ENTRIES && bytes <= AGENTIC_MAX_RETRY_BYTES) {
    return;
  }
  throw new AgenticStateError('limit', {
    reason: 'too_many_failed_rows',
    message: `${outcome.retry.length} failed keys would be carried to the next run, more than the ${AGENTIC_MAX_RETRY_ENTRIES.toLocaleString('en-US')} keys or ${AGENTIC_MAX_RETRY_BYTES / 1024} KiB that an incremental cursor holds (carry_full). Nothing was published and the cursor did not move.`,
    hint: 'Fix the cause, then resume with --agent-resume --agent-retry-failed, or lower limits.max_failed_rows so that the run stops sooner.',
  });
}
