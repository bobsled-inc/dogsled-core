/**
 * Incremental models: which keys a run carries to the next one. The cursor moves past the whole
 * batch, so a key that failed for good is saved with the cursor and read back by the next run.
 */
import type { JsonValue } from '@bobsled-inc/protocol';
import {
  AGENTIC_MAX_RETRY_BYTES,
  AGENTIC_MAX_RETRY_ENTRIES,
  AgenticRetryEntrySchema,
  AgenticRetryListSchema,
  type AgenticCursorKey,
  type AgenticCursorStore,
  type AgenticRetryEntry,
} from './cursor.js';
export { agenticRetryKeyId, agenticUncarriedKeyColumns } from './retry-keys.js';
import { agenticRetryKeyId } from './retry-keys.js';
import { agenticFailedKeys } from './failure-summary.js';
import { AgenticStateError } from './state-errors.js';
import type { AgenticRunSnapshot } from './state.js';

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
  /** Carried keys whose rows the source no longer returned, so they left the list. */
  notFound: number;
}

/** Kinds, codes and step IDs are for reporting, so a long one is shortened to fit an entry. */
const clip = (value: string, max: number) => (value.length > max ? value.slice(0, max) : value);

/**
 * The next list, worked out from the frozen run only, so a repeated commit saves the same list:
 * each key that failed this run with its count of failed runs in a row, until it reaches
 * `retryRuns`. Keys that succeeded leave the list. The frozen carried entries are those whose
 * rows the source returned; one that the batch did not reach, because it stopped short, stays
 * as it was. Carried keys the source did not return left the list at preparation.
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
    retry.push({
      key,
      runs,
      step_id: clip(failed.step_id, 1024),
      kind: clip(failed.kind, 64),
      code: clip(failed.code, 256),
    });
  }
  const retryNextRun = retry.length;
  if (carried.size) {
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
  const notFound = Math.max(
    0,
    ...Object.values(run.plan_inputs ?? {}).map((input) => input.retry_missing ?? 0)
  );
  return { retry, retryNextRun, givenUp, notFound };
}

/**
 * Stops the run before it completes when the list cannot be saved with the cursor: too many
 * keys or bytes, or a key that a retry entry cannot hold. Checked before `complete`, so nothing
 * is published and the cursor does not move.
 */
export function assertAgenticRetryCapacity(outcome: AgenticRetryOutcome): void {
  const bytes = Buffer.byteLength(JSON.stringify(outcome.retry));
  const hint =
    'Fix the cause, then resume with --agent-resume --agent-retry-failed, or lower limits.max_failed_rows so that the run stops sooner.';
  const invalid = outcome.retry.find((entry) => !AgenticRetryEntrySchema.safeParse(entry).success);
  if (invalid) {
    const names = Object.keys(invalid.key);
    const cause = names.some((name) => name.length > 256)
      ? 'one of its key column names is longer than 256 characters'
      : names.length > 256
        ? 'it has more than 256 key columns'
        : `one of its values is longer than ${AGENTIC_MAX_RETRY_BYTES / 1024} KiB`;
    throw new AgenticStateError('limit', {
      reason: 'too_many_failed_rows',
      detail: 'key_not_carried',
      message: `A failed key cannot be carried to the next run: ${cause}. Nothing was published and the cursor did not move.`,
      hint,
    });
  }
  if (outcome.retry.length <= AGENTIC_MAX_RETRY_ENTRIES && bytes <= AGENTIC_MAX_RETRY_BYTES) {
    return;
  }
  throw new AgenticStateError('limit', {
    reason: 'too_many_failed_rows',
    detail: 'carry_full',
    message: `${outcome.retry.length} failed keys would be carried to the next run, more than the ${AGENTIC_MAX_RETRY_ENTRIES.toLocaleString('en-US')} keys or ${AGENTIC_MAX_RETRY_BYTES / 1024} KiB that an incremental cursor holds (carry_full). Nothing was published and the cursor did not move.`,
    hint,
  });
}

/**
 * The list a new batch carries, or undefined when it carries none. A batch carries when failed
 * rows are skipped, and also whenever the store holds keys from an earlier run, so that a run
 * with `on_row_failure: stop`, which stops on a carried row that fails again, never drops them.
 * A host that cannot read the keys while the store holds some stops the run before any work.
 */
export async function agenticRetriesToCarry(
  cursors: AgenticCursorStore,
  key: AgenticCursorKey,
  signature: string,
  runId: string,
  options: { mode: 'skip' | 'stop'; host: { incrementalRetryKeys?: true }; model: string }
): Promise<AgenticRetryEntry[] | undefined> {
  if (!cursors.retries) return undefined;
  const listed = AgenticRetryListSchema.parse(await cursors.retries(key, signature, runId));
  if (listed.length && options.host.incrementalRetryKeys !== true) {
    throw new AgenticStateError('conflict', {
      reason: 'retry_keys_unsupported',
      message: `The last run of agentic model "${options.model}" left ${listed.length} failed ${listed.length === 1 ? 'key' : 'keys'} to try again, and this host cannot read keys to retry (incrementalRetryKeys).`,
      hint: 'Run the model with a host that supports incrementalRetryKeys, such as the Dogsled CLI, so that those rows are not lost.',
    });
  }
  return options.mode === 'skip' || listed.length ? listed : undefined;
}
