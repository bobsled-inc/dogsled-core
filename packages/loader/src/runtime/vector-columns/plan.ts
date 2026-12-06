import {
  CommandError,
  labelStateEmbeds,
  parseVectorColumnLabel,
  VECTOR_COLUMN_FORMAT,
  VectorColumnPlanSchema,
  type VectorColumnPlan,
  type VectorColumnLabelState,
  type VectorColumnPlanEntry,
  type VectorColumnRequest,
} from '@bobsled-inc/protocol';

import {
  columnKey,
  hasText,
  type ExistingColumn,
  type VectorColumnDialect,
  type VectorLabelStore,
} from './labels.js';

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
 */
export function decideVectorColumns(
  request: VectorColumnRequest,
  tableFor: (stream: string) => string,
  existing: ReadonlyMap<string, ReadonlyMap<string, ExistingColumn>>,
  dialect: VectorColumnDialect = 'postgres'
): VectorColumnPlan {
  const columns = request.columns.map(({ stream, column, sourceColumn }): VectorColumnPlanEntry => {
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
    const { model, dimensions } = instruction;
    const found = existing.get(table)?.get(columnKey(dialect, column));
    const label = found ? parseVectorColumnLabel(found.comment) : null;
    const same = label !== null && label.model === model && label.dimensions === dimensions;
    const foreignComment = found !== undefined && label === null && hasText(found.comment);
    const state: VectorColumnLabelState = !found
      ? 'written'
      : same
        ? 'matched'
        : label
          ? 'mismatch'
          : instruction.adopt && !foreignComment
            ? 'adopted'
            : 'missing';
    return {
      stream,
      table,
      column,
      sourceColumn,
      model,
      dimensions,
      label: state,
      foundLabel: label && !same ? label : null,
      foreignComment,
      requestedModel:
        request.requestedModel !== null && request.requestedModel !== model
          ? request.requestedModel
          : null,
      columnDimensions: labelStateEmbeds(state)
        ? null
        : (found?.dimensions ?? (state === 'mismatch' ? label!.dimensions : null)),
    };
  });
  return VectorColumnPlanSchema.parse({ formatVersion: VECTOR_COLUMN_FORMAT, columns });
}

/** Read the labels of the run's tables in one query, then decide. Reads only. */
export async function planVectorColumns(
  store: VectorLabelStore,
  schema: string,
  request: VectorColumnRequest,
  tableFor: (stream: string) => string
): Promise<VectorColumnPlan> {
  const tables = [...new Set(request.columns.map(({ stream }) => tableFor(stream)))];
  const existing = await store.readColumns(schema, tables);
  const plan = decideVectorColumns(request, tableFor, existing, store.dialect);
  if (store.dialect !== 'snowflake') return plan;
  // Snowflake's INFORMATION_SCHEMA has no vector length, so read it for the columns that take
  // no vectors and keep their length: an unlabelled one, and a mismatched one, whose label
  // can name another length than the column has.
  const lengths = new Map<string, Map<string, number>>();
  for (const entry of plan.columns) {
    if (entry.label !== 'missing' && entry.label !== 'mismatch') continue;
    const found = existing.get(entry.table)?.get(columnKey('snowflake', entry.column));
    if (!found) continue;
    if (!lengths.has(entry.table)) {
      lengths.set(entry.table, await store.readSnowflakeVectorLengths(schema, found.table));
    }
    entry.columnDimensions =
      lengths.get(entry.table)!.get(columnKey('snowflake', entry.column)) ?? entry.columnDimensions;
  }
  return plan;
}
