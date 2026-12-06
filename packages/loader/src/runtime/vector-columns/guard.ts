import {
  CommandError,
  labelStateEmbeds,
  parseVectorColumnLabel,
  type SchemaColumn,
  type VectorColumnLabel,
  type VectorColumnPlan,
  type VectorColumnPlanEntry,
} from '@bobsled-inc/protocol';

import {
  columnKey,
  hasText,
  setLoadDescription,
  VectorLabelConflictError,
  type ExistingColumn,
  type VectorLabelStore,
} from './labels.js';
import type { EnsureTableOptions } from '../destinations/database.js';
import { snowflakeReplacesOnDrift } from '../destinations/snowflake-table-maintenance.js';

/** A guard refusal. The loader reports it without connection advice. */
export class VectorColumnGuardError extends CommandError {}

/**
 * A guard refusal as the loader reports a stream's failure, without connection advice. Any
 * other error comes back as it is.
 */
export function guardFailure(error: unknown, stream: string, destination: string): unknown {
  if (!(error instanceof VectorColumnGuardError)) return error;
  return new CommandError(
    `Failed to load stream "${stream}" to ${destination}: ${error.message}`,
    error.exitCode
  );
}

const AGAIN = 'Nothing was loaded into this table; run the pipeline again.';
const LOADED =
  'Rows may have been loaded into this table, but the run saved no state for it. Run the ' +
  'pipeline again with a full refresh to replace their vectors, one run per table at a time.';

/**
 * Hold a run's vector columns to its plan. Before a table changes, each vector column in the
 * SCHEMA must be in the plan with the planned model and length. After the table has its
 * columns, each column that takes vectors gets its label: a new column, an adopted one, or
 * one whose label a full refresh removed. When another run labelled a column with another
 * model since the plan was made, the load stops before it writes a row into that table. A
 * column that takes no vectors keeps its length, so its table doesn't change.
 *
 * Two runs that label the same column at once: on PostgreSQL the label write holds a lock
 * and writes only over an empty comment or the same label. Dogsled doesn't write labels
 * conditionally on Snowflake and BigQuery, so the guard reads a label back after writing it,
 * and again before its first BigQuery load job into the table, or on Snowflake at the run's
 * next state save or at the end of its input; another model's label there fails the run.
 */
export class VectorColumnGuard {
  /** Tables whose labels were checked, with the SCHEMA columns they were checked for. */
  private readonly labelled = new Map<string, string>();
  private readonly shapes = new Map<string, string>();
  private readonly confirmed = new Set<string>();
  /** Tables whose labels this run wrote and hasn't read back before a state save. */
  private readonly unverified = new Set<string>();
  /** BigQuery tables whose labels this run wrote and hasn't read back before a row change. */
  private readonly unloaded = new Set<string>();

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

  private embedding(table: string) {
    return this.entries(table).filter((entry) => labelStateEmbeds(entry.label));
  }

  private async read(schema: string, table: string) {
    const columns = (await this.store.readColumns(schema, [table])).get(table);
    return (column: string) => columns?.get(columnKey(this.store.dialect, column));
  }

  /**
   * Whether a column that takes vectors already has its label. Stops the load when it names
   * another model or is a comment that Dogsled didn't write.
   */
  private hasLabel(
    table: string,
    entry: VectorColumnPlanEntry,
    comment: string | null,
    outcome = AGAIN
  ): boolean {
    const label = parseVectorColumnLabel(comment);
    if (label?.model === entry.model && label.dimensions === entry.dimensions) return true;
    if (label) {
      throw new VectorColumnGuardError(
        `Vector column "${entry.column}" of table "${table}" is now labelled with model ` +
          `"${label.model}", not "${entry.model}": another run changed it. ${outcome}`,
        1
      );
    }
    if (hasText(comment)) {
      throw new VectorColumnGuardError(
        `Vector column "${entry.column}" of table "${table}" now has a comment that Dogsled ` +
          `didn't write, which a label would overwrite. ${outcome}`,
        1
      );
    }
    return false;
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
        throw new VectorColumnGuardError(
          `Vector column "${column.name}" of table "${table}" has no host instruction, so ` +
            'nothing was loaded into this table.',
          2
        );
      }
      const declared = column.embedded_from?.model;
      if (declared !== entry.model || column.dimension !== entry.dimensions) {
        throw new VectorColumnGuardError(
          `Vector column "${column.name}" of table "${table}" carries model ` +
            `"${declared ?? 'none'}" with ${column.dimension} dimensions, but its instruction ` +
            `names "${entry.model}" with ${entry.dimensions}, so nothing was loaded into this table.`,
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
   * Before a Snowflake table changes: a full refresh can replace a table that differs from its
   * SCHEMA, which removes every comment, so read the labels first. Stops the load when a column
   * that takes vectors names another model. Call it after `checkSchema`, with the options the
   * table is prepared with.
   */
  async checkBeforeTableChange(
    schema: string,
    table: string,
    options?: EnsureTableOptions
  ): Promise<void> {
    if (this.store.dialect !== 'snowflake') return;
    // A table that differs from the SCHEMA in a way the SCHEMA doesn't show, such as a column
    // the SCHEMA no longer has, is replaced even when the SCHEMA is the one already checked.
    if (snowflakeReplacesOnDrift(options)) this.labelled.delete(table);
    if (this.labelled.get(table) === (this.shapes.get(table) ?? '')) return;
    const embedding = this.embedding(table);
    if (embedding.length === 0) return;
    const find = await this.read(schema, table);
    for (const entry of embedding) {
      const found = find(entry.column);
      if (found) this.hasLabel(table, entry, found.comment);
    }
  }

  /**
   * Label the table's columns that take vectors, and put back the label of a mismatched column
   * that a table replacement removed. One metadata query per table, and again only after a
   * SCHEMA with other columns; on Snowflake and BigQuery one more to read back what it wrote.
   * Then confirm each of the table's planned columns once.
   */
  async labelColumns(schema: string, table: string): Promise<void> {
    const shape = this.shapes.get(table) ?? '';
    if (this.labelled.get(table) === shape) return;
    const entries = this.entries(table);
    const embedding = this.embedding(table);
    const mismatched = entries.filter((entry) => entry.label === 'mismatch' && entry.foundLabel);
    if (embedding.length > 0 || mismatched.length > 0) {
      const find = await this.read(schema, table);
      let wrote = false;
      for (const entry of embedding) {
        const found = find(entry.column);
        if (!found) {
          throw new VectorColumnGuardError(
            `Vector column "${entry.column}" of table "${table}" is missing after its table ` +
              'was prepared, so nothing was loaded into this table.',
            1
          );
        }
        if (this.hasLabel(table, entry, found.comment)) continue;
        await this.write(schema, table, found, entry, entry);
        wrote = true;
      }
      for (const entry of mismatched) {
        // A full refresh that replaced the table dropped the label of a column that keeps it.
        const found = find(entry.column);
        if (found && !hasText(found.comment)) {
          await this.write(schema, table, found, entry, entry.foundLabel!);
        }
      }
      if (wrote && this.store.dialect !== 'postgres') {
        // Another run can have labelled the column between the read and the write.
        await this.verify(schema, table, AGAIN);
        this.unverified.add(table);
        if (this.store.dialect === 'bigquery') this.unloaded.add(table);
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

  /**
   * The tables whose labels this run wrote on Snowflake or BigQuery and hasn't read back
   * since. A STATE can name another table than the one that holds the vectors, such as a
   * document resource whose chunks have their own table, and some streams send no STATE, so
   * the run checks all of them at every state save and at the end of its input.
   */
  tablesToCheck(): string[] {
    return [...this.unverified];
  }

  /**
   * Before a BigQuery load job: the job's schema writes this run's label again, which would
   * hide a label that another run wrote since, so read the labels back before the table's
   * first load or delete, while no row has changed yet. Snowflake loads leave comments alone,
   * so there the read-back waits for the state save or the end of the input.
   */
  async checkBeforeLoad(schema: string, table: string): Promise<void> {
    // Its own obligation: a state save that read the labels earlier doesn't replace it.
    if (!this.unloaded.has(table)) return;
    await this.verify(schema, table, AGAIN);
    this.unloaded.delete(table);
  }

  /**
   * Read back once more the labels this run wrote into a table, and stop when another run
   * labelled a column with another model.
   */
  async checkBeforeState(schema: string, table: string): Promise<void> {
    if (!this.unverified.has(table)) return;
    await this.verify(schema, table, LOADED);
    this.unverified.delete(table);
  }

  private async verify(schema: string, table: string, outcome: string): Promise<void> {
    const find = await this.read(schema, table);
    for (const entry of this.embedding(table)) {
      if (!this.hasLabel(table, entry, find(entry.column)?.comment ?? null, outcome)) {
        throw new VectorColumnGuardError(
          `Vector column "${entry.column}" of table "${table}" lost its label while the run ` +
            `was loading it: another run changed it. ${outcome}`,
          1
        );
      }
    }
  }

  private async write(
    schema: string,
    table: string,
    found: ExistingColumn,
    entry: VectorColumnPlanEntry,
    label: VectorColumnLabel
  ): Promise<void> {
    try {
      await this.store.writeLabel(schema, found.table, found.name, label);
    } catch (error) {
      if (!(error instanceof VectorLabelConflictError)) throw error;
      throw new VectorColumnGuardError(
        `Vector column "${entry.column}" of table "${table}" got another comment while the ` +
          `run was labelling it: another run changed it. ${AGAIN}`,
        1
      );
    }
  }
}
