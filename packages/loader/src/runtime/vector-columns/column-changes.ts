import type { VectorColumnPlan, VectorColumnPlanEntry } from '@bobsled-inc/protocol';

import { VectorColumnGuardError } from './guard.js';
import type { VectorLabelStore } from './labels.js';
import { columnsChangedBy } from './moves.js';

/** The actions a plan holds for a table's column that drop, rename or add one. */
function plannedActions(entry: VectorColumnPlanEntry): string[] {
  if (entry.role === 'next') return [];
  const withFullRefresh =
    entry.destinationStrategy === 'full_refresh' ||
    entry.move?.destinationStrategy === 'full_refresh';
  return [
    ...(entry.move?.actions ?? []),
    ...(entry.cleanup !== undefined ? [entry.cleanup] : []),
    ...(withFullRefresh && entry.fullRefresh?.rebuilt !== undefined ? ['drop_column'] : []),
    ...(withFullRefresh ? (entry.fullRefresh?.move?.actions ?? []) : []),
  ];
}

/**
 * Refuse a plan that needs a column change the warehouse can't make, before the embed stage pays
 * for any vector. The guard checks again when a table loads, because the plan can't know every
 * load strategy.
 */
export async function refuseColumnChanges(
  store: VectorLabelStore,
  schema: string,
  plan: VectorColumnPlan
): Promise<void> {
  for (const entry of plan.columns) {
    for (const changed of columnsChangedBy(entry.column, plannedActions(entry))) {
      const refusal = await store.columnChangeRefusal(schema, entry.table, changed);
      if (refusal === undefined) continue;
      throw new VectorColumnGuardError(
        `Vector column "${entry.column}" of table "${entry.table}" needs a change to column ` +
          `"${changed}", but ${refusal}. Nothing was changed. Load into a new table, or change ` +
          'the column by hand.',
        1
      );
    }
  }
}
