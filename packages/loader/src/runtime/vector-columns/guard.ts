import {
  CommandError,
  formatVectorColumnLabel,
  labelStateEmbeds,
  nextColumnName,
  parseVectorColumnLabel,
  splitNextColumnLabel,
  vectorMoveEntry,
  vectorMoveLoadShape,
  vectorMoveMode,
  type LoadStrategy,
  type SchemaColumn,
  type VectorColumnInstruction,
  type VectorColumnLabel,
  type VectorColumnPlan,
  type VectorColumnPlanEntry,
  type VectorColumnPrepared,
  type VectorMoveAction,
  type VectorMoveMode,
} from '@bobsled-inc/protocol';

import {
  columnKey,
  hasText,
  setLoadDescription,
  VectorColumnReAddError,
  VectorLabelConflictError,
  VectorMoveConflictError,
  warehouseColumnName,
  type ExistingColumn,
  type MoveExpectation,
  type VectorLabelStore,
} from './labels.js';
import { VECTOR_COLUMN_RULES } from './dialects.js';
import {
  columnsChangedBy,
  decideCleanup,
  decideMove,
  decideRebuild,
  needsEmptinessCheck,
} from './moves.js';
import type { EnsureTableOptions } from '../destinations/database.js';

/** A guard refusal. The loader reports it without connection advice. */
export class VectorColumnGuardError extends CommandError {}

/**
 * A guard refusal as the loader reports a stream's failure, without connection advice. Any
 * other error comes back as it is.
 */
export function guardFailure(error: unknown, stream: string, destination: string): unknown {
  if (!(error instanceof VectorColumnGuardError)) return error;
  const failure = new CommandError(
    `Failed to load stream "${stream}" to ${destination}: ${error.message}`,
    error.exitCode
  );
  // The warehouse's full error stays with the failure, for the logs.
  if (error.cause !== undefined) failure.cause = error.cause;
  return failure;
}

const REASON_LIMIT = 300;

/** The first line of a warehouse error, cut to a length that fits a message. */
function shortReason(cause: unknown): string {
  const text = cause instanceof Error ? cause.message : String(cause);
  const line = (text.split(/\r?\n/).find((part) => part.trim() !== '') ?? '')
    .trim()
    .replace(/[.\s]+$/, '');
  return line.length > REASON_LIMIT ? `${line.slice(0, REASON_LIMIT - 3)}...` : line;
}

/** The rows of the stream's earlier SCHEMAs can already be loaded when the load stops. */
const AGAIN = 'Nothing from this SCHEMA on was loaded into this table; run the pipeline again.';

/** What the load knows of a stream from its SCHEMA, which decides how a move can run. */
export interface VectorStreamShape {
  stream: string;
  key_properties?: readonly string[] | undefined;
  load_strategy?: LoadStrategy | undefined;
  /** The destination side of the table's load strategy, from the load's own options. */
  destinationStrategy?: LoadStrategy | null;
  /** The table's load is a full refresh. */
  fullRefresh: boolean;
  /** The table has an ownership marker, which the destination checks when it prepares it. */
  ownershipMarker?: boolean;
}

/** The label in a planned column's comment; a working column's second line is its watermark. */
function labelIn(entry: VectorColumnPlanEntry, comment: string | null): VectorColumnLabel | null {
  if (entry.role !== 'next') return parseVectorColumnLabel(comment);
  const split = splitNextColumnLabel(comment);
  return split ? parseVectorColumnLabel(split.labelLine) : null;
}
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
  /** Each table's SCHEMA columns, which give the type of a column the guard puts back. */
  private readonly schemaColumns = new Map<string, readonly SchemaColumn[]>();
  private readonly confirmed = new Set<string>();
  /** Tables whose labels this run wrote and hasn't read back before a state save. */
  private readonly unverified = new Set<string>();
  /** BigQuery tables whose labels this run wrote and hasn't read back before a row change. */
  private readonly unloaded = new Set<string>();
  /** The mode of each moving column, by table and column, from the table's first SCHEMA. */
  private readonly modes = new Map<string, VectorMoveMode>();
  /** How each moving column loads (`vectorMoveLoadShape`), from its stream's first SCHEMA. */
  private readonly loadShapes = new Map<string, string>();
  /** Tables whose move changes this run made or decided against. */
  private readonly moved = new Set<string>();
  /** Tables whose columns this run dropped or renamed. */
  private readonly altered = new Set<string>();

  /**
   * `onPrepared` hears of each planned column once, after its table is prepared and its label
   * checked: the column exists and, when it takes vectors, carries its instructed label.
   */
  constructor(
    private readonly plan: VectorColumnPlan,
    private readonly store: VectorLabelStore,
    private readonly onPrepared?: (
      entry: VectorColumnPlanEntry,
      move?: VectorColumnPrepared['move'],
      fullRefresh?: boolean
    ) => void,
    /**
     * Whether the destination's restored state says a full refresh already replaced the
     * table's rows earlier in this run, as a restart finds it.
     */
    private readonly replaced?: (schema: string, table: string) => boolean
  ) {}

  private get rules() {
    return VECTOR_COLUMN_RULES[this.store.dialect];
  }

  /**
   * How the load treats the column an entry belongs to, as the embed stage decided from the
   * same SCHEMA: a full refresh finishes the move or rebuilds the column; a keyless table keeps
   * no working column, so its move is `blocked` and the load makes no change for it.
   */
  private mode(entry: VectorColumnPlanEntry): VectorMoveMode {
    const column = entry.role === 'next' ? (entry.baseColumn ?? '') : entry.column;
    return this.modes.get(`${entry.table}\u0000${column}`) ?? 'fill';
  }

  private blocked(entry: VectorColumnPlanEntry): boolean {
    return this.mode(entry) === 'blocked';
  }

  /**
   * The table's planned columns as this load takes them: a moving column's decision for its
   * mode, and a working column only for a move that keeps one.
   */
  private entries(table: string): VectorColumnPlanEntry[] {
    return this.plan.columns.flatMap((entry) => {
      if (entry.table !== table) return [];
      if (entry.role === 'next') return this.mode(entry) === 'fill' ? [entry] : [];
      return [vectorMoveEntry(entry, this.mode(entry))];
    });
  }

  private embedding(table: string) {
    return this.entries(table).filter((entry) => labelStateEmbeds(entry.label));
  }

  private async read(schema: string, table: string) {
    // BigQuery's INFORMATION_SCHEMA can lag behind a DROP or RENAME; the table's metadata can't.
    const columns = this.altered.has(table)
      ? await this.store.readTable(schema, table)
      : (await this.store.readColumns(schema, [table])).get(table);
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
    const label = labelIn(entry, comment);
    if (label?.model === entry.model && label.dimensions === entry.dimensions) return true;
    if (label) {
      throw new VectorColumnGuardError(
        `Vector column "${entry.column}" of table "${table}" is now labelled with model ` +
          `"${label.model}", not "${entry.model}": another run changed it. ${outcome}`,
        1
      );
    }
    if (hasText(comment)) {
      // Line 1 of a working column's label is a column label; a second line alone is no label.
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
  checkSchema(table: string, columns: readonly SchemaColumn[], shape?: VectorStreamShape): void {
    if (shape?.ownershipMarker) this.refuseOwnedTableChanges(table);
    this.checkMoves(table, columns, shape);
    // A move or a clean-up changes the table before it is prepared, so the SCHEMA must carry
    // every column that the change is for.
    for (const entry of this.entries(table)) {
      if (!entry.move && !entry.cleanup && !entry.rebuilt && entry.role !== 'next') continue;
      if (!columns.some((column) => column.type === 'vector' && column.name === entry.column)) {
        throw new VectorColumnGuardError(
          `Vector column "${entry.column}" of table "${table}" has planned changes, but the ` +
            "stream's SCHEMA doesn't carry it, so nothing from this SCHEMA on was loaded into " +
            'this table.',
          2
        );
      }
    }
    // A SCHEMA with other columns can make the destination replace the table, which drops
    // comments, so the labels of such a table are checked again.
    this.shapes.set(table, JSON.stringify(columns.map(({ name, type }) => [name, type])));
    this.schemaColumns.set(table, columns);
    for (const column of columns) {
      if (column.type !== 'vector') continue;
      const entry = this.entries(table).find((candidate) => candidate.column === column.name);
      if (!entry) {
        throw new VectorColumnGuardError(
          `Vector column "${column.name}" of table "${table}" has no host instruction, so ` +
            'nothing from this SCHEMA on was loaded into this table.',
          2
        );
      }
      const declared = column.embedded_from?.model;
      if (declared !== entry.model || column.dimension !== entry.dimensions) {
        throw new VectorColumnGuardError(
          `Vector column "${column.name}" of table "${table}" carries model ` +
            `"${declared ?? 'none'}" with ${column.dimension} dimensions, but its instruction ` +
            `names "${entry.model}" with ${entry.dimensions}, so nothing from this SCHEMA on was ` +
            'loaded into this table.',
          2
        );
      }
      if (!labelStateEmbeds(entry.label) && entry.columnDimensions !== null) {
        // 0 keeps a PostgreSQL vector column that has no declared length.
        column.dimension = entry.columnDimensions;
      }
      if (this.rules.labelsRideOnLoadJobs) {
        // A working column keeps its whole label, watermark included, through every load.
        if (labelStateEmbeds(entry.label) && entry.role === 'next' && entry.nextLabel) {
          setLoadDescription(column, entry.nextLabel);
        } else if (labelStateEmbeds(entry.label)) setLoadDescription(column, entry);
        else if (entry.foundLabel) setLoadDescription(column, entry.foundLabel);
      }
    }
  }

  /**
   * Move changes run before the destination prepares the table, which is where it checks the
   * table's ownership marker, so a table with a marker takes no planned move or clean-up.
   */
  private refuseOwnedTableChanges(table: string): void {
    const entry = this.plan.columns.find(
      (candidate) =>
        candidate.table === table &&
        (candidate.move || candidate.cleanup || candidate.fullRefresh?.rebuilt)
    );
    if (!entry) return;
    const column = entry.role === 'next' ? (entry.baseColumn ?? entry.column) : entry.column;
    const unsupported =
      "this table has an ownership marker, and moves aren't supported yet on a table with an " +
      'ownership marker, so nothing was loaded into this table.';
    if (!entry.move && !entry.cleanup) {
      throw new VectorColumnGuardError(
        `Vector column "${column}" of table "${table}" was planned without knowing that the ` +
          'table has an ownership marker, so a full refresh could change its column; nothing ' +
          'was loaded into this table. Plan the run with the same ownership marker options.',
        2
      );
    }
    throw new VectorColumnGuardError(
      entry.cleanup
        ? `Vector column "${column}" of table "${table}" has a working column ` +
            `"${nextColumnName(column)}" left by an earlier move, but ${unsupported} Drop the ` +
            'working column yourself, or load the stream without a table ownership marker.'
        : `Vector column "${column}" of table "${table}" has a planned move, but ${unsupported} ` +
            "Remove `move` from the column's instruction, or load the stream without a table " +
            'ownership marker.',
      2
    );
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
    const replacesOnDrift = this.rules.replacesTableOnDrift;
    if (replacesOnDrift === undefined) return;
    // A table that differs from the SCHEMA in a way the SCHEMA doesn't show, such as a column
    // the SCHEMA no longer has, is replaced even when the SCHEMA is the one already checked.
    if (replacesOnDrift(options)) this.labelled.delete(table);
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
              'was prepared, so nothing from this SCHEMA on was loaded into this table.',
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
      if (wrote && this.rules.readsBackAfterWrite) {
        // Another run can have labelled the column between the read and the write.
        await this.verify(schema, table, AGAIN);
        this.unverified.add(table);
        if (this.rules.labelsRideOnLoadJobs) this.unloaded.add(table);
      }
    }
    this.labelled.set(table, shape);
    for (const entry of entries) {
      const key = `${entry.table}\u0000${entry.column}`;
      if (this.confirmed.has(key)) continue;
      this.confirmed.add(key);
      if (!entry.move) {
        const original = this.plan.columns.find(
          (candidate) => candidate.table === entry.table && candidate.column === entry.column
        );
        this.onPrepared?.(
          entry,
          undefined,
          original?.fullRefresh?.rebuilt ? this.mode(entry) === 'full_refresh' : undefined
        );
        continue;
      }
      this.onPrepared?.(
        entry,
        this.blocked(entry)
          ? { kind: 'fill', phase: 'blocked', reason: null, needsFullRefresh: true }
          : {
              kind: entry.move.kind,
              phase: entry.move.phase,
              reason: entry.move.reason,
              needsFullRefresh: entry.move.needsFullRefresh,
            }
      );
    }
  }

  /**
   * For a table with moving columns, or columns that a full refresh can rebuild, pick each
   * one's mode from the SCHEMA, as the embed stage does (`vectorMoveMode`): a load that is a full
   * refresh finishes the move or rebuilds the column, and otherwise the stream's key decides
   * whether the table can keep a working column. The plan must have been
   * made with this load's own load options, and every SCHEMA of the run must give the same
   * mode. The SCHEMA's vector columns must then fit the mode, which `checkSchema` checks.
   */
  private checkMoves(
    table: string,
    columns: readonly SchemaColumn[],
    shape: VectorStreamShape | undefined
  ): void {
    const moving = this.plan.columns.filter(
      (entry) => entry.table === table && (entry.move || entry.fullRefresh?.rebuilt)
    );
    if (moving.length === 0) return;
    if (!shape) {
      throw new VectorColumnGuardError(
        `Table "${table}" has a moving vector column, but the load doesn't know how it loads ` +
          'the table, so nothing was loaded into this table.',
        2
      );
    }
    for (const entry of moving) {
      const planned = entry.move
        ? entry.move.destinationStrategy
        : (entry.destinationStrategy ?? null);
      if (planned !== (shape.destinationStrategy ?? null)) {
        throw new VectorColumnGuardError(
          `Vector column "${entry.column}" of table "${table}" was planned for load strategy ` +
            `"${planned ?? 'from the source'}", but this load uses ` +
            `"${shape.destinationStrategy ?? 'the one from the source'}", so nothing was ` +
            'loaded into this table.',
          2
        );
      }
      const mode = vectorMoveMode(entry, { ...shape, columns });
      if ((mode === 'full_refresh') !== shape.fullRefresh) {
        throw new VectorColumnGuardError(
          `Vector column "${entry.column}" of table "${table}" can't tell whether this load is ` +
            'a full refresh, so nothing was loaded into this table.',
          2
        );
      }
      const key = `${table}\u0000${entry.column}`;
      const loadShape = vectorMoveLoadShape(entry, { ...shape, columns });
      const known = this.loadShapes.get(key);
      if (known !== undefined && known !== loadShape) {
        // The loads of the stream's earlier SCHEMA finished before this one was checked.
        throw new VectorColumnGuardError(
          `Stream "${shape.stream}" changed its load strategy or its key during the run while ` +
            `vector column "${entry.column}" of table "${table}" is moving. Rows that it sent ` +
            'before this SCHEMA stay loaded, and nothing after it was loaded; run the pipeline ' +
            'again.',
          1
        );
      }
      this.loadShapes.set(key, loadShape);
      this.modes.set(key, mode);
    }
  }

  /**
   * Make the table's planned move changes, once per run, after `checkSchema` and before the
   * table is prepared. Before each statement it reads the labels again and decides from them
   * as the plan did; when they no longer give the same changes, another run changed the
   * table, and the load stops before it changes anything more.
   */
  async applyMoves(schema: string, table: string): Promise<void> {
    if (this.moved.has(table)) return;
    this.moved.add(table);
    // Every refusal comes before the first change, so a refused column leaves the others as
    // they are.
    const planned: Array<{
      entry: VectorColumnPlanEntry;
      actions: VectorMoveAction[] | Array<'finish_rename'>;
    }> = [];
    for (const entry of this.entries(table)) {
      if (entry.role === 'next') continue;
      const actions: VectorMoveAction[] | Array<'finish_rename'> = entry.move
        ? this.blocked(entry)
          ? []
          : entry.move.actions
        : entry.rebuilt
          ? ['drop_column']
          : entry.cleanup === 'drop_next'
            ? ['drop_next']
            : entry.cleanup === 'finish_rename'
              ? ['finish_rename']
              : [];
      if (actions.length > 0) planned.push({ entry, actions });
    }
    for (const { entry, actions } of planned) {
      for (const changed of columnsChangedBy(entry.column, actions)) {
        const refusal =
          this.rules.refusesColumnChanges ??
          (this.rules.blocksColumnChange
            ? await this.store.columnChangeRefusal(schema, table, changed)
            : undefined);
        if (refusal === undefined) continue;
        throw new VectorColumnGuardError(
          `Vector column "${entry.column}" of table "${table}" needs a change to column ` +
            `"${changed}", but ${refusal}. Nothing was changed in this table; streams loaded ` +
            'earlier in this run are loaded. Load into a new table, or change the column by hand.',
          1
        );
      }
      if (actions.some((action) => action === 'drop_column') && this.replaced?.(schema, table)) {
        throw new VectorColumnGuardError(
          `Vector column "${entry.column}" of table "${table}" would be dropped, but a full ` +
            'refresh already replaced the rows of this table earlier in this run, so the ' +
            'vectors loaded since would go with it. Nothing from this SCHEMA on was loaded into ' +
            "this table. The loader's saved state says so: clear it for this table (delete the " +
            'loader checkpoint of this run), then run the full refresh again.',
          1
        );
      }
    }
    for (const { entry, actions } of planned) {
      for (let index = 0; index < actions.length; index += 1) {
        const columns = await this.store.readTable(schema, table);
        const remaining = actions.slice(index);
        if (!(await this.stillPlanned(schema, entry, columns, remaining))) {
          throw this.changed(entry);
        }
        const find = (column: string) => columns?.get(columnKey(this.store.dialect, column));
        const col = find(entry.column);
        const next = find(nextColumnName(entry.column));
        // On PostgreSQL the change checks again, in its own transaction, that the table is as
        // just read.
        const expect: MoveExpectation = {
          columns: [
            {
              name: col?.name ?? entry.column,
              comment: col ? col.comment : undefined,
              ...(col?.commentCut ? { cut: true } : {}),
            },
            {
              name: next?.name ?? nextColumnName(entry.column),
              comment: next ? next.comment : undefined,
              ...(next?.commentCut ? { cut: true } : {}),
            },
          ],
          ...(actions[index] === 'drop_empty_column' ? { emptyColumn: col!.name } : {}),
        };
        this.altered.add(table);
        // The column this action changes, for the message when the warehouse refuses.
        const failed =
          actions[index] === 'drop_next' || actions[index] === 'finish_rename'
            ? (next?.name ?? nextColumnName(entry.column))
            : (col?.name ?? entry.column);
        try {
          switch (actions[index]) {
            case 'drop_next':
              await this.store.dropColumn(schema, next!.table, next!.name, expect);
              break;
            case 'drop_empty_column':
              await this.store.dropColumn(schema, col!.table, col!.name, expect);
              break;
            case 'drop_column':
              // The table keeps a column of the SCHEMA's type, so the destination finds a table
              // that fits under every schema behaviour; the label comes after the table is
              // prepared.
              await this.store.replaceColumn(
                schema,
                col!.table,
                col!.name,
                await this.columnSqlType(table, entry),
                expect
              );
              break;
            case 'rename_next':
            case 'finish_rename':
              await this.rename(schema, entry, next!, expect);
              break;
          }
        } catch (error) {
          if (error instanceof VectorMoveConflictError) throw this.changed(entry);
          if (this.rules.dependsOnColumn?.(error)) {
            throw new VectorColumnGuardError(
              `Column "${failed}" of table "${table}" can't be dropped or renamed because ` +
                'another object depends on it, such as a view, so this column is unchanged. ' +
                'Other columns of this table may already have been replaced in this run. Drop ' +
                'or change that object, then run the full refresh again.',
              1
            );
          }
          if (error instanceof VectorColumnReAddError) {
            const reason = shortReason(error.cause);
            const failure = new VectorColumnGuardError(
              `Vector column "${entry.column}" of table "${table}" was dropped, and adding it ` +
                `again as ${error.sqlType} failed: ${reason}. The table is without the column and ` +
                'no row was loaded into it. Fix that, add the column with that type yourself, or ' +
                'run once with schema behavior `evolve`, which adds it, and then run the full ' +
                'refresh again.',
              1
            );
            failure.cause = error.cause;
            throw failure;
          }
          throw error;
        }
      }
    }
  }

  /** The type the destination gives the column's SCHEMA entry, so the column is put back as is. */
  private async columnSqlType(table: string, entry: VectorColumnPlanEntry): Promise<string> {
    const column = this.schemaColumns
      .get(table)
      ?.find((candidate) => candidate.type === 'vector' && candidate.name === entry.column);
    if (!column) {
      throw new VectorColumnGuardError(
        `Vector column "${entry.column}" of table "${table}" is not in the stream's SCHEMA, so ` +
          'nothing from this SCHEMA on was loaded into this table.',
        2
      );
    }
    return this.rules.sqlType(column, () => this.store.vectorExtensionSchema());
  }

  private changed(entry: VectorColumnPlanEntry): VectorColumnGuardError {
    return new VectorColumnGuardError(
      `Vector column "${entry.column}" of table "${entry.table}" or its working column changed ` +
        `since the run read their labels: another run changed them. ${AGAIN}`,
      1
    );
  }

  /**
   * Rename the working column to the column, then leave the column only its label: the
   * working column's label can have a second line, which a column's label never has.
   */
  private async rename(
    schema: string,
    entry: VectorColumnPlanEntry,
    next: ExistingColumn,
    expect: MoveExpectation
  ): Promise<void> {
    const column = warehouseColumnName(this.store.dialect, entry.column);
    await this.store.renameColumn(schema, next.table, next.name, column, expect);
    const label = parseVectorColumnLabel(splitNextColumnLabel(next.comment)?.labelLine);
    if (!label || next.comment === formatVectorColumnLabel(label)) return;
    try {
      await this.store.writeLabel(schema, next.table, column, label, next.comment ?? undefined);
    } catch (error) {
      if (error instanceof VectorLabelConflictError) throw this.changed(entry);
      throw error;
    }
  }

  /** Whether the labels read now give the changes still to make. */
  private async stillPlanned(
    schema: string,
    entry: VectorColumnPlanEntry,
    columns: ReadonlyMap<string, ExistingColumn> | undefined,
    remaining: readonly string[]
  ): Promise<boolean> {
    const dialect = this.store.dialect;
    const nextDeclared = this.plan.columns.some(
      (other) =>
        other.stream === entry.stream &&
        other.role !== 'next' &&
        columnKey(dialect, other.column) === columnKey(dialect, nextColumnName(entry.column))
    );
    if (!entry.move) {
      const instruction = {
        table: entry.table,
        column: entry.column,
        model: entry.model,
        dimensions: entry.dimensions,
      } satisfies VectorColumnInstruction;
      if (entry.rebuilt) {
        // Only the decision the plan made drops the column: the same label, or lack of one.
        return (
          remaining.length === 1 &&
          remaining[0] === 'drop_column' &&
          decideRebuild(instruction, dialect, columns) === entry.rebuilt
        );
      }
      return (
        remaining.length === 1 &&
        decideCleanup(instruction, dialect, columns, nextDeclared) === remaining[0]
      );
    }
    const move = entry.move;
    const input = {
      instruction: {
        table: entry.table,
        column: entry.column,
        model: move.currentModel,
        dimensions: move.currentDimensions,
        move: { model: move.targetModel, dimensions: move.targetDimensions, path: 'fill' as const },
      },
      dialect,
      columns,
      fullRefresh: move.kind === 'full_refresh',
      nextNameTaken: nextDeclared,
    };
    let columnIsEmpty = false;
    if (needsEmptinessCheck(input)) {
      const col = columns!.get(columnKey(dialect, entry.column))!;
      columnIsEmpty = !(await this.store.holdsVector(schema, col.table, col.name));
    }
    const decided = decideMove({ ...input, columnIsEmpty }).move.actions;
    return decided.length === remaining.length && decided.every((a, i) => a === remaining[i]);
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
