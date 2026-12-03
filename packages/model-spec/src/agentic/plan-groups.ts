/**
 * The inputs and groups of one plan step, worked out from saved inputs and settled work. Keys that
 * an earlier step could not produce leave every input, and each group that held one is dropped.
 */
import type { JsonValue } from '@bobsled-inc/protocol';
import { isAgenticWorkTerminal } from './failure-policy.js';
import type { AgenticColumn, AgenticStep } from './model.js';
import type { ResolvedAgenticModel } from './resolve.js';
import type { AgenticRunSnapshot } from './state.js';
import { digestAgenticState } from './state.js';

export type Row = Record<string, JsonValue>;
export interface PreparedPlanInput {
  ref: string;
  retrieved_at: string;
  columns: AgenticColumn[];
  rows: JsonValue[];
  /** The source had rows past this batch. */
  more?: true;
  /** Carried keys whose rows the source did not return. */
  retry_missing?: number;
}
export interface PlanDefinition {
  resolved: ResolvedAgenticModel;
  tokensPerAssignment?: number;
}
export function agenticStepRefs(step: AgenticStep): string[] {
  return 'map' in step
    ? [step.source.ref]
    : Array.isArray(step.reduce.over)
      ? step.reduce.over
      : [step.reduce.over];
}
export function fields(row: Row, names: string[]): Row {
  const result: Row = {};
  for (const name of names) {
    const value = row[name];
    if (value === undefined || value === null || typeof value === 'object') {
      throw new Error(`Missing scalar grouping key ${name}`);
    }
    result[name] = value;
  }
  return result;
}
export const unique = (rows: Row[]): Row[] => [
  ...new Map(rows.map((row) => [digestAgenticState(row), row])).values(),
];
interface InputData extends PreparedPlanInput {
  markers: Row[];
  /** Rows that tell which downstream group each failed upstream key belonged to. */
  failedMarkers: Row[];
}
function stepInput(run: AgenticRunSnapshot, ref: string): InputData {
  const { resolved } = run.definition as unknown as PlanDefinition;
  const keys = resolved.model.materialization.keys;
  if (Object.hasOwn(resolved.model.sources, ref)) {
    const saved = run.plan_inputs?.[ref];
    if (!saved) throw new Error('Prepared input is missing');
    return { ...saved, markers: saved.rows.map((row) => row as Row), failedMarkers: [] };
  }
  const resolvedStep = resolved.steps.find((item) => item.step.id === ref);
  if (!resolvedStep || !run.sealed_steps?.some((step) => step.id === ref)) {
    throw new Error('Required upstream step is missing');
  }
  const work = run.work.filter((item) => item.assignment.step_id === ref);
  const rows: Row[] = [];
  const markers: Row[] = [];
  const failedMarkers: Row[] = [];
  let retrieved_at = run.started_at;
  for (const item of work) {
    const accepted = item.accepted;
    // Work without an answer failed for good: the transition and the consistency check only
    // let a later step read a step whose work is settled.
    if (!accepted) {
      if (!isAgenticWorkTerminal(run, item)) {
        throw new Error('Required upstream step is incomplete');
      }
      for (const row of item.assignment.input.rows) failedMarkers.push(row as Row);
      for (const key of item.assignment.processed_keys) {
        failedMarkers.push({ ...item.assignment.group_key, ...(key as Row) });
      }
      continue;
    }
    if (accepted.status === 'failed') throw new Error('Required upstream step failed');
    for (const key of item.assignment.processed_keys) {
      markers.push({ ...item.assignment.group_key, ...(key as Row) });
    }
    for (const row of accepted.rows) rows.push({ ...(row as Row), _dogsled_run_id: run.key.id });
    const finished = item.attempts.find(
      (attempt) => attempt.id === accepted.attempt_id
    )?.finished_at;
    if (finished && Date.parse(finished) > Date.parse(retrieved_at)) retrieved_at = finished;
  }
  // Output rows carry all keys. Empty successful work keeps its keys through markers.
  for (const row of rows) fields(row, keys);
  return {
    ref,
    columns: [
      ...resolvedStep.step.columns,
      ...resolved.output_columns.filter((column) => column.name.startsWith('_dogsled_')),
    ],
    rows,
    markers,
    failedMarkers,
    retrieved_at,
  };
}

/** The keys a step was given that its accepted work does not cover. */
export interface AgenticStepLoss {
  /**
   * Every key the step's output lacks, by key digest: its own failures and what it dropped. Each
   * value is the best-known row for the key: its key fields and any other fields seen for it in
   * the rows of this step and of earlier ones, so a later step can still tell its group.
   */
  lost: Map<string, Row>;
  /** Keys of downstream groups dropped because a member failed upstream; none failed itself. */
  dropped: Row[];
}

interface StepGroups {
  byInput: {
    ref: string;
    data: InputData;
    groups: Map<string, { key: Row; rows: JsonValue[]; keys: Row[] }>;
  }[];
  allGroups: string[];
  /** Upstream losses and the keys of the groups this step dropped for them. */
  lost: Map<string, Row>;
  dropped: Row[];
}

/** Adds what `row` says about a key to what is known; the nearer step's values win. */
function learn(known: Map<string, Row>, id: string, row: Row): void {
  known.set(id, { ...known.get(id), ...row });
}

/** A key's identity: the digest of its fields in materialization-key order. */
function keyIdentity(row: Row, keys: string[]): string {
  return digestAgenticState(fields(row, keys));
}

function hasFields(row: Row, names: string[]): boolean {
  return names.every((name) => {
    const value = row[name];
    return value !== undefined && value !== null && typeof value !== 'object';
  });
}

type LossMemo = Map<number, AgenticStepLoss>;

/** Keys that the earlier steps this one reads could not produce. */
export function upstreamLoss(run: AgenticRunSnapshot, stepIndex: number, memo: LossMemo) {
  const { resolved } = run.definition as unknown as PlanDefinition;
  const upstream = new Map<string, Row>();
  for (const ref of agenticStepRefs(resolved.steps[stepIndex]!.step)) {
    const index = resolved.steps.findIndex((item) => item.step.id === ref);
    if (index === -1 || index >= stepIndex) continue;
    for (const [id, key] of stepLoss(run, index, memo).lost) upstream.set(id, key);
  }
  return upstream;
}

/** What a sealed step's output lacks. Groups are worked out only when something upstream failed. */
function stepLoss(run: AgenticRunSnapshot, stepIndex: number, memo: LossMemo): AgenticStepLoss {
  const known = memo.get(stepIndex);
  if (known) return known;
  const { resolved } = run.definition as unknown as PlanDefinition;
  const keys = resolved.model.materialization.keys;
  const upstream = upstreamLoss(run, stepIndex, memo);
  const { lost, dropped } = upstream.size
    ? stepGroups(run, stepIndex, upstream)
    : { lost: upstream, dropped: [] };
  // This step's own failures, once it has run, are lost to the steps after it.
  const stepId = resolved.steps[stepIndex]!.step.id;
  for (const work of run.work) {
    if (work.assignment.step_id !== stepId || work.accepted) continue;
    for (const key of work.assignment.processed_keys) {
      const row = fields(key as Row, keys);
      const id = digestAgenticState(row);
      learn(lost, id, { ...work.assignment.group_key, ...row });
      // The failed work's own input rows hold what an earlier step knew about the key.
      for (const input of work.assignment.input.rows as Row[]) {
        if (hasFields(input, keys) && keyIdentity(input, keys) === id) learn(lost, id, input);
      }
    }
  }
  const loss = { lost, dropped };
  memo.set(stepIndex, loss);
  return loss;
}

/**
 * The groups of a step's inputs. Rows of keys lost upstream leave every input, sources included,
 * so a reduce over a step and a source still sees the same key set.
 */
export function stepGroups(
  run: AgenticRunSnapshot,
  stepIndex: number,
  upstream: Map<string, Row>
): StepGroups {
  const { resolved } = run.definition as unknown as PlanDefinition;
  const current = resolved.steps[stepIndex];
  if (!current) throw new Error('Plan step is missing');
  const step = current.step;
  const grouping = 'map' in step ? step.map : step.reduce;
  const refs = agenticStepRefs(step);
  const keys = resolved.model.materialization.keys;
  const tainted = new Set<string>();
  // What is known about each lost key, from earlier steps and from this step's inputs.
  const known = new Map(upstream);
  const byInput = refs.map((ref) => {
    const data = stepInput(run, ref);
    const groups = new Map<string, { key: Row; rows: JsonValue[]; keys: Row[] }>();
    const isLost = (row: Row) => upstream.size > 0 && upstream.has(keyIdentity(row, keys));
    const add = (row: Row, output: boolean) => {
      const key = fields(row, grouping.group_by);
      const identity = digestAgenticState(key);
      if (isLost(row)) {
        learn(known, keyIdentity(row, keys), row);
        return;
      }
      let group = groups.get(identity);
      if (!group) {
        group = { key, rows: [], keys: [] };
        groups.set(identity, group);
      }
      group.keys.push(fields(row, keys));
      if (output) group.rows.push(row);
    };
    for (const row of data.rows) add(row as Row, true);
    for (const marker of data.failedMarkers) {
      if (hasFields(marker, keys)) learn(known, keyIdentity(marker, keys), marker);
    }
    // Markers cannot invent grouping fields introduced only by an output row.
    let outputKeys: Set<string> | undefined;
    for (const marker of data.markers) {
      if (grouping.group_by.every((name) => marker[name] !== undefined)) add(marker, false);
      else if (!data.rows.length) {
        throw new Error('Empty work cannot supply the requested grouping keys');
      } else {
        // add() already extracted every row's keys; hash them once, not once per marker.
        outputKeys ??= new Set(
          data.rows.map((row) => digestAgenticState(fields(row as Row, keys)))
        );
        if (!outputKeys.has(digestAgenticState(fields(marker, keys)))) {
          throw new Error('Empty work cannot supply the requested grouping keys');
        }
      }
    }
    return { ref, data, groups };
  });
  // A lost key marks the group its best-known row names. One whose grouping values nothing
  // knows, such as a column that only the failed step's answer would have given, could belong
  // to any group, so every group is dropped.
  let unknown = false;
  for (const id of upstream.keys()) {
    const row = known.get(id)!;
    if (hasFields(row, grouping.group_by)) {
      tainted.add(digestAgenticState(fields(row, grouping.group_by)));
    } else {
      unknown = true;
    }
  }
  if (unknown) {
    for (const input of byInput) for (const id of input.groups.keys()) tainted.add(id);
  }
  // A group that lost a member upstream is dropped whole: a partial reduce is never published.
  const lost = known;
  const dropped: Row[] = [];
  for (const id of tainted) {
    for (const input of byInput) {
      const group = input.groups.get(id);
      if (!group) continue;
      input.groups.delete(id);
      for (const key of unique(group.keys)) {
        const identity = digestAgenticState(key);
        const isNew = !lost.has(identity);
        learn(lost, identity, { ...group.key, ...key });
        for (const row of group.rows as Row[]) {
          if (keyIdentity(row, keys) === identity) learn(lost, identity, row);
        }
        if (isNew) dropped.push(key);
      }
    }
  }
  for (const input of byInput) {
    const seenKeys = new Map<string, string>();
    for (const [id, group] of input.groups) {
      group.keys = unique(group.keys);
      for (const key of group.keys) {
        const identity = digestAgenticState(key);
        if (seenKeys.has(identity) && seenKeys.get(identity) !== id) {
          throw new Error('A replacement key belongs to more than one group');
        }
        seenKeys.set(identity, id);
      }
    }
  }
  return {
    byInput,
    allGroups: [...new Set(byInput.flatMap((input) => [...input.groups.keys()]))].sort(),
    lost,
    dropped,
  };
}

/** The keys each sealed step after the first dropped because an earlier step failed them. */
export function agenticDroppedKeys(run: AgenticRunSnapshot): { step_id: string; key: Row }[] {
  if (!run.plan_inputs || !run.sealed_steps) return [];
  const { resolved } = run.definition as unknown as PlanDefinition;
  const memo: LossMemo = new Map();
  return run.sealed_steps.flatMap((_, index) =>
    stepLoss(run, index, memo).dropped.map((key) => ({
      step_id: resolved.steps[index]!.step.id,
      key,
    }))
  );
}
