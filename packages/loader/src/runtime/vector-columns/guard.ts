import {
  CommandError,
  labelStateEmbeds,
  parseVectorColumnLabel,
  type SchemaColumn,
  type VectorColumnPlan,
  type VectorColumnPlanEntry,
} from '@bobsled-inc/protocol';

import { columnKey, setLoadDescription, type VectorLabelStore } from './labels.js';
import { hasText } from './plan.js';

/**
 * Hold a run's vector columns to its plan. Before a table changes, each vector column in the
 * SCHEMA must be in the plan with the planned model and length. After the table has its
 * columns, each column that takes vectors gets its label: a new column, an adopted one, or
 * one whose label a full refresh removed. When another run labelled a column with another
 * model since the plan was made, the load stops before it writes a row. A column that takes
 * no vectors keeps its length, so its table doesn't change.
 */
export class VectorColumnGuard {
  /** Tables whose labels were checked, with the SCHEMA columns they were checked for. */
  private readonly labelled = new Map<string, string>();
  private readonly shapes = new Map<string, string>();
  private readonly confirmed = new Set<string>();

  /**
   * `onPrepared` hears of each planned column once, after its table is prepared and its label
   * checked: the column exists and, when it takes vectors, carries its instructed label.
   */
  constructor(
    private readonly plan: VectorColumnPlan,
    private readonly store: VectorLabelStore,
    private readonly onPrepared?: (entry: VectorColumnPlanEntry) => void
  ) {}

  private entries(table: string) {
    return this.plan.columns.filter((entry) => entry.table === table);
  }

  /**
   * Check a SCHEMA against the plan, and give each vector column that takes no vectors the
   * length it has in the warehouse. Sends nothing to the warehouse.
   */
  checkSchema(table: string, columns: readonly SchemaColumn[]): void {
    // A SCHEMA with other columns can make the destination replace the table, which drops
    // comments, so the labels of such a table are checked again.
    this.shapes.set(table, JSON.stringify(columns.map(({ name, type }) => [name, type])));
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
      if (!labelStateEmbeds(entry.label) && entry.columnDimensions !== null) {
        // 0 keeps a PostgreSQL vector column that has no declared length.
        column.dimension = entry.columnDimensions;
      }
      if (this.store.dialect === 'bigquery') {
        if (labelStateEmbeds(entry.label)) setLoadDescription(column, entry);
        else if (entry.foundLabel) setLoadDescription(column, entry.foundLabel);
      }
    }
  }

  /**
   * Label the table's columns that take vectors, and put back the label of a mismatched column
   * that a table replacement removed. One metadata query per table, and again only after a
   * SCHEMA with other columns. Then confirm each of the table's planned columns once.
   */
  async labelColumns(schema: string, table: string): Promise<void> {
    const shape = this.shapes.get(table) ?? '';
    if (this.labelled.get(table) === shape) return;
    const entries = this.entries(table);
    const embedding = entries.filter((entry) => labelStateEmbeds(entry.label));
    const mismatched = entries.filter((entry) => entry.label === 'mismatch' && entry.foundLabel);
    if (embedding.length > 0 || mismatched.length > 0) {
      const columns = (await this.store.readColumns(schema, [table])).get(table);
      const find = (column: string) => columns?.get(columnKey(this.store.dialect, column));
      for (const entry of embedding) {
        const found = find(entry.column);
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
        if (hasText(found.comment)) {
          throw new CommandError(
            `Vector column "${entry.column}" of table "${table}" now has a comment that Dogsled ` +
              "didn't write, which a label would overwrite. Nothing was loaded; run the " +
              'pipeline again.',
            1
          );
        }
        await this.store.writeLabel(schema, found.table, found.name, entry);
      }
      for (const entry of mismatched) {
        // A full refresh that replaced the table dropped the label of a column that keeps it.
        const found = find(entry.column);
        if (found && !hasText(found.comment)) {
          await this.store.writeLabel(schema, found.table, found.name, entry.foundLabel!);
        }
      }
    }
    this.labelled.set(table, shape);
    for (const entry of entries) {
      const key = `${entry.table}\u0000${entry.column}`;
      if (this.confirmed.has(key)) continue;
      this.confirmed.add(key);
      this.onPrepared?.(entry);
    }
  }
}
