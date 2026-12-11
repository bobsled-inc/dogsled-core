import type { VectorColumnPlan, VectorColumnPlanEntry } from '@bobsled-inc/protocol';

import { VectorColumnGuardError } from './guard.js';
import type { VectorLabelStore } from './labels.js';

/** The actions a plan holds for a table's column that drop, rename or add one. */
function needsColumnChange(entry: VectorColumnPlanEntry): boolean {
  if (entry.role === 'next') return false;
  const withFullRefresh =
    entry.destinationStrategy === 'full_refresh' ||
    entry.move?.destinationStrategy === 'full_refresh';
  return (
    (entry.move?.actions.length ?? 0) > 0 ||
    entry.cleanup !== undefined ||
    (withFullRefresh &&
      (entry.fullRefresh?.rebuilt !== undefined ||
        (entry.fullRefresh?.move?.actions.length ?? 0) > 0))
  );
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
    if (!needsColumnChange(entry)) continue;
    const refusal = await store.columnChangeRefusal(schema, entry.table, entry.column);
    if (refusal === undefined) continue;
    throw new VectorColumnGuardError(
      `Vector column "${entry.column}" of table "${entry.table}" needs a column change, but ` +
        `${refusal}. Nothing was changed. Load into a new table, or change the column by hand.`,
      1
    );
  }
}
