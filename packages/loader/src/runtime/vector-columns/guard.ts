import {
  CommandError,
  labelStateEmbeds,
  parseVectorColumnLabel,
  type SchemaColumn,
  type VectorColumnPlan,
} from '@bobsled-inc/protocol';

import { setLoadDescription, type VectorLabelStore } from './labels.js';

/**
 * Hold a run's vector columns to its plan. Before a table changes, each vector column in the
 * SCHEMA must be in the plan with the planned model and length. After the table has its
 * columns, each column that takes vectors gets its label: a new column, an adopted one, or
 * one whose label a full refresh removed. When another run labelled a column with another
 * model since the plan was made, the load stops before it writes a row.
 */
export class VectorColumnGuard {
  private readonly labelled = new Set<string>();

  constructor(
    private readonly plan: VectorColumnPlan,
    private readonly store: VectorLabelStore
  ) {}

  private entries(table: string) {
    return this.plan.columns.filter((entry) => entry.table === table);
  }

  /** Check a SCHEMA against the plan. Sends nothing to the warehouse. */
  checkSchema(table: string, columns: readonly SchemaColumn[]): void {
    for (const column of columns) {
      if (column.type !== 'vector') continue;
      const entry = this.entries(table).find((candidate) => candidate.column === column.name);
      if (!entry) {
        throw new CommandError(
          `Vector column "${column.name}" of table "${table}" has no host instruction, so ` +
            'nothing was loaded.',
          2
        );
      }
      const declared = column.embedded_from?.model;
      if (declared !== entry.model || column.dimension !== entry.dimensions) {
        throw new CommandError(
          `Vector column "${column.name}" of table "${table}" carries model ` +
            `"${declared ?? 'none'}" with ${column.dimension} dimensions, but its instruction ` +
            `names "${entry.model}" with ${entry.dimensions}, so nothing was loaded.`,
          2
        );
      }
      if (this.store.dialect === 'bigquery' && labelStateEmbeds(entry.label)) {
        setLoadDescription(column, entry);
      }
    }
  }

  /** Label the table's columns that take vectors. One metadata query per table and run. */
  async labelColumns(schema: string, table: string): Promise<void> {
    if (this.labelled.has(table)) return;
    const embedding = this.entries(table).filter((entry) => labelStateEmbeds(entry.label));
    if (embedding.length > 0) {
      const columns = (await this.store.readColumns(schema, [table])).get(table);
      for (const entry of embedding) {
        const found = columns?.get(entry.column.toLowerCase());
        if (!found) {
          throw new CommandError(
            `Vector column "${entry.column}" of table "${table}" is missing after its table ` +
              'was prepared, so nothing was loaded.',
            1
          );
        }
        const label = parseVectorColumnLabel(found.comment);
        if (label?.model === entry.model && label.dimensions === entry.dimensions) continue;
        if (label) {
          throw new CommandError(
            `Vector column "${entry.column}" of table "${table}" is now labelled with model ` +
              `"${label.model}", not "${entry.model}": another run changed it. Nothing was ` +
              'loaded; run the pipeline again.',
            1
          );
        }
        await this.store.writeLabel(schema, found.table, found.name, entry);
      }
    }
    this.labelled.add(table);
  }
}
