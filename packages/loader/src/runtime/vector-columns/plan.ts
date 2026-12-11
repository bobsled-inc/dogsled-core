import {
  CommandError,
  labelStateEmbeds,
  nextColumnName,
  parseVectorColumnLabel,
  VECTOR_COLUMN_FORMAT,
  VectorColumnPlanSchema,
  type LoadStrategy,
  type VectorColumnPlan,
  type VectorColumnLabelState,
  type VectorColumnPlanEntry,
  type VectorColumnRequest,
} from '@bobsled-inc/protocol';

import { VECTOR_COLUMN_RULES } from './dialects.js';
import {
  columnKey,
  hasText,
  type ExistingColumn,
  type VectorColumnDialect,
  type VectorLabelStore,
} from './labels.js';
import { decideCleanup, decideMove, decideRebuild, needsEmptinessCheck } from './moves.js';

/** The destination side of each table's load strategy, as the load will resolve it. */
export type DestinationStrategies = (table: string) => LoadStrategy | null;

/** Whether a table has an ownership marker, which keeps a full refresh from changing columns. */
export type OwnedTables = (table: string) => boolean;

/** Moving columns whose COL holds no vector, by table and column. */
export type EmptyColumns = ReadonlySet<string>;

function emptyKey(table: string, column: string): string {
  return `${table}\u0000${column}`;
}

/**
 * Decide, for each vector column of a run, whether it takes vectors, from the host's
 * instruction and the column's label:
 * - no such column: `written`, the run creates and labels it;
 * - a label with the instructed model and length: `matched`;
 * - a label with another model or length: `mismatch`, no vectors;
 * - no Dogsled label: `missing`, no vectors, unless the instruction adopts it: `adopted`. A
 *   column whose comment is other text stays `missing`, since a label would overwrite it.
 *
 * A column that takes no vectors keeps its length: the label's, or the one the warehouse
 * reported.
 *
 * A moving column gets two decisions from the same labels: the entry's own, for a load that is
 * no full refresh, and `fullRefresh`, for one that is. The embed and load stages pick one once
 * the stream's SCHEMA tells them the table's load strategy.
 *
 * Any other column that exists in the table gets a `fullRefresh` too: a column with no label of
 * the instructed model is dropped and built again with it (`rebuilt`), since a full refresh
 * replaces every row and there is nothing left to mix. `adopt` has no meaning there. A table
 * with an ownership marker gets none: its column stays as it is, and the load changes no column.
 */
export function decideVectorColumns(
  request: VectorColumnRequest,
  tableFor: (stream: string) => string,
  existing: ReadonlyMap<string, ReadonlyMap<string, ExistingColumn>>,
  dialect: VectorColumnDialect = 'postgres',
  emptyColumns: EmptyColumns = new Set(),
  destinationStrategyFor: DestinationStrategies = () => null,
  ownedTable: OwnedTables = () => false
): VectorColumnPlan {
  /** The run declares a vector column of `stream` named `column`'s working column. */
  const nextDeclared = (stream: string, column: string): boolean =>
    request.columns.some(
      (other) =>
        other.stream === stream &&
        columnKey(dialect, other.column) === columnKey(dialect, nextColumnName(column))
    );
  const requestedModelFor = (model: string): string | null =>
    request.requestedModel !== null && request.requestedModel !== model
      ? request.requestedModel
      : null;
  const columns = request.columns.flatMap(
    ({ stream, column, sourceColumn }): VectorColumnPlanEntry[] => {
      const table = tableFor(stream);
      const instruction = request.instructions.find(
        (candidate) => candidate.table === table && candidate.column === column
      );
      if (!instruction) {
        throw new CommandError(
          `The host gave no instruction for vector column "${column}" of table "${table}", so ` +
            'nothing was embedded.',
          2
        );
      }
      if (instruction.move) {
        const tableColumns = existing.get(table);
        const input = {
          instruction: { ...instruction, move: instruction.move },
          dialect,
          columns: tableColumns,
          destinationStrategy: destinationStrategyFor(table),
          columnIsEmpty: emptyColumns.has(emptyKey(table, column)),
          nextNameTaken: nextDeclared(stream, column),
        };
        const decision = decideMove({ ...input, fullRefresh: false });
        const whenFullRefresh = decideMove({ ...input, fullRefresh: true });
        const found = tableColumns?.get(columnKey(dialect, column));
        const columnFields = (chosen: typeof decision) => ({
          model: chosen.model,
          dimensions: chosen.dimensions,
          label: chosen.label,
          foundLabel: chosen.foundLabel,
          foreignComment: chosen.foreignComment,
          requestedModel: requestedModelFor(chosen.model),
          columnDimensions: labelStateEmbeds(chosen.label)
            ? null
            : (found?.dimensions ??
              (chosen.label === 'mismatch' ? chosen.foundLabel!.dimensions : null)),
        });
        const base: VectorColumnPlanEntry = {
          stream,
          table,
          column,
          sourceColumn,
          ...columnFields(decision),
          move: decision.move,
          fullRefresh: {
            ...columnFields(whenFullRefresh),
            move: whenFullRefresh.move,
            ...(whenFullRefresh.rebuilt ? { rebuilt: whenFullRefresh.rebuilt } : {}),
          },
        };
        if (!decision.next) return [base];
        const next: VectorColumnPlanEntry = {
          stream,
          table,
          column: nextColumnName(column),
          sourceColumn,
          model: instruction.move.model,
          dimensions: instruction.move.dimensions,
          label: decision.next.label,
          foundLabel: null,
          foreignComment: false,
          requestedModel: requestedModelFor(instruction.move.model),
          columnDimensions: null,
          role: 'next',
          baseColumn: column,
          nextLabel: decision.next.nextLabel,
        };
        return [base, next];
      }
      const cleanup = decideCleanup(
        instruction,
        dialect,
        existing.get(table),
        nextDeclared(stream, column)
      );
      const { model, dimensions } = instruction;
      const found = existing.get(table)?.get(columnKey(dialect, column));
      const label = found ? parseVectorColumnLabel(found.comment) : null;
      const same = label !== null && label.model === model && label.dimensions === dimensions;
      const foreignComment = found !== undefined && label === null && hasText(found.comment);
      const state: VectorColumnLabelState = !found
        ? cleanup === 'finish_rename'
          ? 'matched'
          : 'written'
        : same
          ? 'matched'
          : label
            ? 'mismatch'
            : instruction.adopt && !foreignComment
              ? 'adopted'
              : 'missing';
      const entry: VectorColumnPlanEntry = {
        stream,
        table,
        column,
        sourceColumn,
        model,
        dimensions,
        label: state,
        foundLabel: label && !same ? label : null,
        foreignComment,
        requestedModel: requestedModelFor(model),
        columnDimensions: labelStateEmbeds(state)
          ? null
          : (found?.dimensions ?? (state === 'mismatch' ? label!.dimensions : null)),
        ...(cleanup ? { cleanup } : {}),
      };
      if (!found || ownedTable(table)) return [entry];
      // A full refresh drops the column when the label check would have refused it, and builds
      // it again with the instructed model, whatever `adopt` says. A column with the label keeps
      // it, and only the model is checked.
      const rebuilt = decideRebuild(instruction, dialect, existing.get(table));
      return [
        {
          ...entry,
          destinationStrategy: destinationStrategyFor(table),
          fullRefresh: {
            model,
            dimensions,
            label: rebuilt ? 'written' : state,
            foundLabel: rebuilt ? null : entry.foundLabel,
            foreignComment: rebuilt ? false : foreignComment,
            requestedModel: entry.requestedModel,
            columnDimensions: rebuilt ? null : entry.columnDimensions,
            ...(rebuilt ? { rebuilt } : {}),
          },
        },
      ];
    }
  );
  return VectorColumnPlanSchema.parse({ formatVersion: VECTOR_COLUMN_FORMAT, columns });
}

/** Read the labels of the run's tables in one query, then decide. Reads only. */
export async function planVectorColumns(
  store: VectorLabelStore,
  schema: string,
  request: VectorColumnRequest,
  tableFor: (stream: string) => string,
  destinationStrategyFor: DestinationStrategies = () => null,
  ownedTable: OwnedTables = () => false
): Promise<VectorColumnPlan> {
  const tables = [...new Set(request.columns.map(({ stream }) => tableFor(stream)))];
  const existing = await store.readColumns(schema, tables);
  // A load can re-add COL while a swap renames; such a COL is dropped only when it holds no
  // vector, which one probe tells.
  const empty = new Set<string>();
  for (const { stream, column } of request.columns) {
    const table = tableFor(stream);
    const instruction = request.instructions.find(
      (candidate) => candidate.table === table && candidate.column === column
    );
    if (!instruction?.move) continue;
    const columns = existing.get(table);
    const input = {
      instruction: { ...instruction, move: instruction.move },
      dialect: store.dialect,
      columns,
    };
    if (!needsEmptinessCheck(input)) continue;
    const found = columns!.get(columnKey(store.dialect, column))!;
    if (!(await store.holdsVector(schema, found.table, found.name))) {
      empty.add(emptyKey(table, column));
    }
  }
  const plan = decideVectorColumns(
    request,
    tableFor,
    existing,
    store.dialect,
    empty,
    destinationStrategyFor,
    ownedTable
  );
  const rules = VECTOR_COLUMN_RULES[store.dialect];
  if (rules.readVectorLengths === undefined) return plan;
  // Where the metadata query has no vector length (Snowflake's INFORMATION_SCHEMA), so read it for the columns that take
  // no vectors and keep their length: an unlabelled one, and a mismatched one, whose label
  // can name another length than the column has.
  const lengths = new Map<string, Map<string, number>>();
  for (const entry of plan.columns) {
    // A moving column's full-refresh decision can take no vectors too.
    const targets = [entry, ...(entry.fullRefresh ? [entry.fullRefresh] : [])].filter(
      (target) => target.label === 'missing' || target.label === 'mismatch'
    );
    if (targets.length === 0) continue;
    const found = existing.get(entry.table)?.get(columnKey(store.dialect, entry.column));
    if (!found) continue;
    if (!lengths.has(entry.table)) {
      lengths.set(entry.table, await store.readVectorLengths(schema, found.table));
    }
    const length = lengths.get(entry.table)!.get(columnKey(store.dialect, entry.column));
    for (const target of targets) target.columnDimensions = length ?? target.columnDimensions;
  }
  return plan;
}
