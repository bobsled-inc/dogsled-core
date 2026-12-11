import {
  nextColumnName,
  type LoadStrategy,
  parseVectorColumnLabel,
  splitNextColumnLabel,
  type VectorColumnInstruction,
  type VectorColumnLabel,
  type VectorColumnLabelState,
  type VectorColumnPlanEntry,
  type VectorMoveAction,
  type VectorRebuildReason,
  type VectorMovePlan,
} from '@bobsled-inc/protocol';

import { VECTOR_COLUMN_RULES } from './dialects.js';
import { columnKey, hasText, type ExistingColumn, type VectorColumnDialect } from './labels.js';

/**
 * Decide a moving column's plan from the labels of the column (COL) and its working column
 * (NEXT) alone, as docs/reference/vector-column-moves.md sets out. The instruction's `model`
 * is what the host's record says COL holds (A); `move` names the target (B).
 */

/** What a column's comment says, compared with the instruction's model A and target B. */
export type LabelKind = 'absent' | 'A' | 'B' | 'other' | 'empty' | 'foreign';

function sameLabel(label: VectorColumnLabel | null, other: VectorColumnLabel): boolean {
  return label !== null && label.model === other.model && label.dimensions === other.dimensions;
}

function kindOf(
  label: VectorColumnLabel | null,
  comment: string | null,
  a: VectorColumnLabel,
  b: VectorColumnLabel
): LabelKind {
  if (sameLabel(label, a)) return 'A';
  if (sameLabel(label, b)) return 'B';
  if (label) return 'other';
  return hasText(comment) ? 'foreign' : 'empty';
}

/** The label kind of COL. */
export function columnLabelKind(
  found: ExistingColumn | undefined,
  a: VectorColumnLabel,
  b: VectorColumnLabel
): LabelKind {
  if (!found) return 'absent';
  return kindOf(parseVectorColumnLabel(found.comment), found.comment, a, b);
}

/** The label kind of NEXT, whose label can carry a watermark line. */
export function nextLabelKind(
  found: ExistingColumn | undefined,
  a: VectorColumnLabel,
  b: VectorColumnLabel
): LabelKind {
  if (!found) return 'absent';
  const split = splitNextColumnLabel(found.comment);
  if (!split) return hasText(found.comment) ? 'foreign' : 'empty';
  return kindOf(parseVectorColumnLabel(split.labelLine), found.comment, a, b);
}

/** Whether a label kind is a Dogsled label, which Dogsled may drop the column of. */
function isDogsledLabel(kind: LabelKind): boolean {
  return kind === 'A' || kind === 'B' || kind === 'other';
}

/** A moving column's decision: COL's entry fields, its move plan, and NEXT's entry if any. */
export interface MoveDecision {
  /** What COL holds or gets this run. */
  model: string;
  dimensions: number;
  label: VectorColumnLabelState;
  foundLabel: VectorColumnLabel | null;
  foreignComment: boolean;
  move: VectorMovePlan;
  /** A full refresh drops COL, which the label check would have refused, for this reason. */
  rebuilt?: VectorRebuildReason;
  /** NEXT takes the target model's vectors this run. */
  next: { label: 'written' | 'matched'; nextLabel: string | null } | null;
}

export interface MoveInput {
  instruction: VectorColumnInstruction & { move: NonNullable<VectorColumnInstruction['move']> };
  dialect: VectorColumnDialect;
  /** The table's columns, keyed by `columnKey`; empty when the table doesn't exist. */
  columns: ReadonlyMap<string, ExistingColumn> | undefined;
  /** Decide for a load that is a full refresh. */
  fullRefresh: boolean;
  /** The destination side of the table's load strategy, which the plan records. */
  destinationStrategy?: LoadStrategy | null;
  /** COL exists without a label and holds no vector, from one probe (`empty / B` only). */
  columnIsEmpty?: boolean;
  /** The run embeds another column of the stream under the working column's name. */
  nextNameTaken?: boolean;
}

/** Whether the working column's name fits the warehouse. */
export function nextNameFits(dialect: VectorColumnDialect, column: string): boolean {
  const longest = VECTOR_COLUMN_RULES[dialect].maxIdentifierBytes;
  return longest === undefined || Buffer.byteLength(nextColumnName(column)) <= longest;
}

/**
 * Whether `columns` needs one probe of COL's vectors to decide: COL unlabelled and NEXT
 * labelled with the target, the state of a swap that a load interrupted. Not in a full refresh.
 */
export function needsEmptinessCheck(
  input: Pick<MoveInput, 'instruction' | 'dialect' | 'columns'> & { fullRefresh?: boolean }
): boolean {
  const { instruction, dialect, columns } = input;
  // A full refresh drops an unlabelled column whatever it holds.
  if (input.fullRefresh) return false;
  const a = { model: instruction.model, dimensions: instruction.dimensions };
  const b = { model: instruction.move.model, dimensions: instruction.move.dimensions };
  const col = columns?.get(columnKey(dialect, instruction.column));
  const next = columns?.get(columnKey(dialect, nextColumnName(instruction.column)));
  return columnLabelKind(col, a, b) === 'empty' && nextLabelKind(next, a, b) === 'B';
}

export function decideMove(input: MoveInput): MoveDecision {
  const { instruction, dialect, columns } = input;
  const a = { model: instruction.model, dimensions: instruction.dimensions };
  const b = { model: instruction.move.model, dimensions: instruction.move.dimensions };
  const colFound = columns?.get(columnKey(dialect, instruction.column));
  const nextFound = columns?.get(columnKey(dialect, nextColumnName(instruction.column)));
  const col = columnLabelKind(colFound, a, b);
  const next = nextLabelKind(nextFound, a, b);
  const nextColumn = nextFound?.name ?? nextColumnName(instruction.column);
  const colLabel = colFound ? parseVectorColumnLabel(colFound.comment) : null;

  const plan = (
    phase: VectorMovePlan['phase'],
    actions: VectorMoveAction[],
    reason: VectorMovePlan['reason'] = null
  ): VectorMovePlan => ({
    kind: input.fullRefresh ? 'full_refresh' : 'fill',
    currentModel: a.model,
    currentDimensions: a.dimensions,
    targetModel: b.model,
    targetDimensions: b.dimensions,
    phase,
    reason,
    // In this version only a full refresh finishes a move, and a full refresh also solves a
    // conflict: it drops the column and builds it again with the target model.
    needsFullRefresh: phase !== 'ready',
    nextColumn,
    destinationStrategy: input.destinationStrategy ?? null,
    actions,
  });
  /** COL as the label check decides it for model A, with the move in `conflict`. */
  const conflict = (reason: NonNullable<VectorMovePlan['reason']>): MoveDecision => {
    const state: VectorColumnLabelState =
      col === 'A' ? 'matched' : col === 'other' || col === 'B' ? 'mismatch' : 'missing';
    return {
      ...a,
      label: state,
      foundLabel: state === 'mismatch' ? colLabel : null,
      foreignComment: col === 'foreign',
      move: plan('conflict', [], reason),
      next: null,
    };
  };
  /** COL holds or gets B, as the label check decides it for model B. */
  const asTarget = (
    phase: VectorMovePlan['phase'],
    actions: VectorMoveAction[],
    label: VectorColumnLabelState,
    rebuilt?: VectorRebuildReason
  ): MoveDecision => ({
    ...b,
    label,
    foundLabel: null,
    foreignComment: false,
    move: plan(phase, actions),
    ...(rebuilt ? { rebuilt } : {}),
    next: null,
  });
  /** COL keeps A and takes null; NEXT takes B. */
  const moving = (
    phase: VectorMovePlan['phase'],
    actions: VectorMoveAction[],
    nextState: 'written' | 'matched'
  ): MoveDecision => ({
    ...a,
    label: 'matched',
    foundLabel: null,
    foreignComment: false,
    move: plan(phase, actions),
    next: { label: nextState, nextLabel: nextState === 'matched' ? nextFound!.comment : null },
  });

  if (!input.fullRefresh) {
    if (!nextNameFits(dialect, instruction.column) && col !== 'foreign' && col !== 'other') {
      return conflict('name_too_long');
    }
    if (input.nextNameTaken && col !== 'foreign' && col !== 'other') {
      return conflict('working_column_taken');
    }
  }

  if (input.fullRefresh) {
    // The move finishes in this run: drop a working column with a Dogsled label, and replace
    // COL with the target model before any row loads. A full refresh replaces every row, so it
    // keeps no working column, and a long name or a taken one is no obstacle; a working column
    // that the run declares itself is never dropped. COL goes whatever it holds, except a column
    // that already has the target's label, which a restarted run keeps: a column the label
    // check would refuse, or one without a label, is rebuilt (`rebuilt`).
    const dropNext: VectorMoveAction[] =
      isDogsledLabel(next) && !input.nextNameTaken ? ['drop_next'] : [];
    if (col === 'absent') return asTarget('ready', dropNext, 'written');
    if (col === 'B') return asTarget('ready', dropNext, 'matched');
    return asTarget(
      'ready',
      [...dropNext, 'drop_column'],
      'written',
      col === 'foreign'
        ? 'foreign_comment'
        : col === 'other'
          ? 'model_mismatch'
          : col === 'empty'
            ? 'label_missing'
            : undefined
    );
  }

  switch (col) {
    case 'foreign':
      return conflict('foreign_comment');
    case 'other':
      return conflict('model_mismatch');
    case 'absent':
      if (next === 'absent') return asTarget('ready', [], 'written');
      if (next === 'B') return asTarget('swapped', ['rename_next'], 'matched');
      return conflict('working_column_taken');
    case 'A':
      if (next === 'absent') return moving('started', [], 'written');
      if (next === 'B') return moving('filling', [], 'matched');
      if (next === 'other' || next === 'A') return moving('restarted', ['drop_next'], 'written');
      return conflict('working_column_taken');
    case 'B':
      if (isDogsledLabel(next)) return asTarget('ready', ['drop_next'], 'matched');
      return asTarget('ready', [], 'matched');
    case 'empty':
      if (next === 'B' && input.columnIsEmpty) {
        return asTarget('swapped', ['drop_empty_column', 'rename_next'], 'matched');
      }
      return conflict('label_missing');
  }
}

/**
 * For a column without a move: what to do with its working column, if anything. A column named
 * `<column>__next` with a Dogsled label is the working column of a move of `<column>`, unless
 * the run declares a vector column of that name for the stream (`nextDeclared`): then it is
 * never dropped or renamed.
 */
export function decideCleanup(
  instruction: VectorColumnInstruction,
  dialect: VectorColumnDialect,
  columns: ReadonlyMap<string, ExistingColumn> | undefined,
  nextDeclared: boolean
): VectorColumnPlanEntry['cleanup'] | undefined {
  if (nextDeclared) return undefined;
  const model = { model: instruction.model, dimensions: instruction.dimensions };
  const colFound = columns?.get(columnKey(dialect, instruction.column));
  const nextFound = columns?.get(columnKey(dialect, nextColumnName(instruction.column)));
  if (!nextFound) return undefined;
  const split = splitNextColumnLabel(nextFound.comment);
  const nextLabel = split ? parseVectorColumnLabel(split.labelLine) : null;
  if (!nextLabel) return undefined;
  if (!colFound) return sameLabel(nextLabel, model) ? 'finish_rename' : undefined;
  return sameLabel(parseVectorColumnLabel(colFound.comment), model) ? 'drop_next' : undefined;
}

/**
 * Why a full refresh rebuilds a column that has no move: its comment is no label of the
 * instructed model. `adopt` has no meaning here: an unlabelled column holds vectors of a model
 * that nobody knows, so it is always rebuilt. `undefined` when the column is absent or
 * matches. The plan and the load's re-check decide with this one function.
 */
export function decideRebuild(
  instruction: Pick<VectorColumnInstruction, 'column' | 'model' | 'dimensions'>,
  dialect: VectorColumnDialect,
  columns: ReadonlyMap<string, ExistingColumn> | undefined
): VectorRebuildReason | undefined {
  const found = columns?.get(columnKey(dialect, instruction.column));
  if (!found) return undefined;
  const label = parseVectorColumnLabel(found.comment);
  if (label) return sameLabel(label, instruction) ? undefined : 'model_mismatch';
  if (hasText(found.comment)) return 'foreign_comment';
  return 'label_missing';
}

/**
 * The columns a list of move actions changes, for a base column: dropping or finishing a rename
 * changes the working column, renaming it also changes the base column, and any other action
 * changes the base column.
 */
export function columnsChangedBy(column: string, actions: readonly string[]): string[] {
  const changed = new Set<string>();
  for (const action of actions) {
    if (action === 'drop_next' || action === 'finish_rename') {
      changed.add(nextColumnName(column));
    } else if (action === 'rename_next') {
      changed.add(nextColumnName(column));
      changed.add(column);
    } else {
      changed.add(column);
    }
  }
  return [...changed];
}
