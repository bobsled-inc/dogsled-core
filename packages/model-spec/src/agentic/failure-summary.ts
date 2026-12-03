/** What a completed run left out, for its result, warnings and the CLI. */
import type { JsonValue } from '@bobsled-inc/protocol';
import { agenticSavedFailure, countAgenticFailureReasons } from './failure-policy.js';
import { agenticDroppedKeys } from './plan-work.js';
import type { AgenticRunSnapshot } from './state.js';
import { digestAgenticState } from './state.js';

/** At most this many failed keys are listed in a result. */
export const AGENTIC_MAX_REPORTED_FAILED_KEYS = 1000;

/** Rows that failed for good and were not published. Keys, kinds and codes only. */
export interface AgenticRowFailures {
  /** Output keys that were not published because their work failed. */
  rows: number;
  /** Failed keys by the step that failed them and its structured reason. */
  reasons: { step_id: string; kind: string; code: string; count: number }[];
  /** The first failed keys, in plan order. */
  keys: JsonValue[];
  /** Failed keys the next run tries again. */
  retry_next_run: number;
  /** Failed keys that later runs no longer try. */
  given_up: number;
  /** Incremental models: carried keys whose rows the source no longer returned. Set when any. */
  retry_not_found?: number;
}

export const AGENTIC_NO_ROW_FAILURES: Readonly<AgenticRowFailures> = Object.freeze({
  rows: 0,
  reasons: [],
  keys: [],
  retry_next_run: 0,
  given_up: 0,
});

/**
 * Every key a run left out of its output, once each, with the reason of the step that first lost
 * it: its own failure, or `validation`/`upstream_failed` for a group dropped because a member
 * failed earlier. A key the output step published is not listed, even if a step after the output
 * step failed it.
 */
export function agenticFailedKeys(
  run: AgenticRunSnapshot
): { key: Record<string, JsonValue>; step_id: string; kind: string; code: string }[] {
  const keys = (run.definition as { resolved: { model: { materialization: { keys: string[] } } } })
    .resolved.model.materialization.keys;
  const seen = new Set<string>();
  const failed: ReturnType<typeof agenticFailedKeys> = [];
  const add = (key: JsonValue, reason: { step_id: string; kind: string; code: string }) => {
    const row = key as Record<string, JsonValue>;
    const identity = digestAgenticState(keys.map((name) => row[name]));
    if (seen.has(identity)) return;
    seen.add(identity);
    failed.push({ key: structuredClone(row), ...reason });
  };
  if (run.work.every((work) => work.accepted)) return failed;
  // What publication holds: processed keys of accepted output work.
  const output = (run.definition as { resolved: { model: { output: { from: string } } } }).resolved
    .model.output.from;
  for (const work of run.work) {
    if (!work.accepted || (run.plan_inputs && work.assignment.step_id !== output)) continue;
    for (const key of work.assignment.processed_keys) {
      const row = key as Record<string, JsonValue>;
      seen.add(digestAgenticState(keys.map((name) => row[name])));
    }
  }
  for (const work of run.work) {
    if (work.accepted) continue;
    const reason = { step_id: work.assignment.step_id, ...agenticSavedFailure(work) };
    for (const key of work.assignment.processed_keys) add(key, reason);
  }
  for (const { step_id, key } of agenticDroppedKeys(run)) {
    add(key, { step_id, kind: 'validation', code: 'upstream_failed' });
  }
  return failed;
}

/**
 * The failures of a completed run. Without a retry list, every failed key is read again next run;
 * with one, the list says which keys the next run tries and how many were given up.
 */
export function summarizeAgenticFailures(
  run: AgenticRunSnapshot,
  retry?: { retryNextRun: number; givenUp: number; notFound?: number }
): AgenticRowFailures {
  const failed = agenticFailedKeys(run);
  const notFound = retry?.notFound ? { retry_not_found: retry.notFound } : {};
  if (!failed.length) return { ...AGENTIC_NO_ROW_FAILURES, reasons: [], keys: [], ...notFound };
  return {
    ...notFound,
    rows: failed.length,
    reasons: countAgenticFailureReasons(
      failed.map(({ step_id, kind, code }) => ({ step_id, kind, code })),
      (reason) => `${reason.step_id}\0${reason.kind}\0${reason.code}`
    ),
    keys: failed.slice(0, AGENTIC_MAX_REPORTED_FAILED_KEYS).map((item) => item.key),
    retry_next_run: retry ? retry.retryNextRun : failed.length,
    given_up: retry ? retry.givenUp : 0,
  };
}

/** One line for people: how many rows failed, why, and what happens to them. */
export function describeAgenticFailures(
  modelName: string,
  failures: AgenticRowFailures,
  published: number
): string {
  const reasons = failures.reasons
    .slice(0, 3)
    .map((reason) => `${reason.count} ${reason.kind} "${reason.code}" in step "${reason.step_id}"`)
    .join(', ');
  const more = failures.reasons.length > 3 ? ', and others' : '';
  const total = failures.rows + published;
  const next =
    failures.retry_next_run === failures.rows
      ? `${failures.rows === 1 ? 'It' : 'They'} will be tried again on the next run.`
      : [
          failures.retry_next_run
            ? `${failures.retry_next_run} will be tried again on the next run.`
            : '',
          failures.given_up
            ? `${failures.given_up} failed too many runs in a row and will not be tried again until the source row changes.`
            : '',
        ]
          .filter(Boolean)
          .join(' ');
  const missing = failures.retry_not_found
    ? `${failures.retry_not_found} ${failures.retry_not_found === 1 ? 'key' : 'keys'} to retry from an earlier run ${failures.retry_not_found === 1 ? 'was' : 'were'} not found in the source and will not be tried again.`
    : '';
  if (!failures.rows) return `Agentic model "${modelName}": ${missing}`;
  return `Agentic model "${modelName}": ${failures.rows} of ${total} rows failed and ${failures.rows === 1 ? 'was' : 'were'} not published (${reasons}${more}). ${failures.rows === 1 ? 'Its' : 'Their'} earlier output is kept. ${next} ${missing}`.trimEnd();
}
