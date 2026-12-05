import {
  CommandError,
  parseVectorColumnLabel,
  VECTOR_COLUMN_FORMAT,
  VectorColumnPlanSchema,
  type VectorColumnPlan,
  type VectorColumnPlanEntry,
  type VectorColumnRequest,
} from '@bobsled-inc/protocol';

import type { ExistingColumn, VectorLabelStore } from './labels.js';

/**
 * Decide, for each vector column of a run, whether it takes vectors, from the host's
 * instruction and the column's label:
 * - no such column: `written`, the run creates and labels it;
 * - a label with the instructed model and length: `matched`;
 * - a label with another model or length: `mismatch`, no vectors;
 * - no Dogsled label: `missing`, no vectors, unless the instruction adopts it: `adopted`.
 */
export function decideVectorColumns(
  request: VectorColumnRequest,
  tableFor: (stream: string) => string,
  existing: ReadonlyMap<string, ReadonlyMap<string, ExistingColumn>>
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
    const found = existing.get(table)?.get(column.toLowerCase());
    const label = found ? parseVectorColumnLabel(found.comment) : null;
    const same = label !== null && label.model === model && label.dimensions === dimensions;
    return {
      stream,
      table,
      column,
      sourceColumn,
      model,
      dimensions,
      label: !found
        ? 'written'
        : same
          ? 'matched'
          : label
            ? 'mismatch'
            : instruction.adopt
              ? 'adopted'
              : 'missing',
      foundLabel: label && !same ? label : null,
      requestedModel:
        request.requestedModel !== null && request.requestedModel !== model
          ? request.requestedModel
          : null,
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
  return decideVectorColumns(request, tableFor, await store.readColumns(schema, tables));
}
