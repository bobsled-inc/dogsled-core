import { z } from 'zod';

import {
  effectiveLoadStrategy,
  LOAD_STRATEGIES,
  loadStrategyForKeys,
  type LoadStrategy,
} from './definitions.js';
import {
  VECTOR_MOVE_KINDS,
  VECTOR_MOVE_PHASES,
  VECTOR_MOVE_REASONS,
  vectorFillKey,
  VectorColumnMoveSchema,
  VectorMovePlanSchema,
  VectorMoveReportSchema,
} from './vector-moves.js';
import type { VectorMovePlan, VectorMoveReport } from './vector-moves.js';

/**
 * Vector column labels: a host application tells a run, for each vector column, the exact
 * embedding model and vector length to use. Dogsled labels each column with its model and
 * never writes the vectors of another model into a labelled column. Without the host's
 * instructions nothing here is used. The contract is docs/reference/vector-column-labels.md.
 */

/** The format version of the files that pass labels and instructions between stages. */
export const VECTOR_COLUMN_FORMAT = 1;

/** The `event` of the LOG message that reports one vector column after a run. */
export const VECTOR_COLUMN_EVENT = 'embedding.vector_column';

/** The `error` code a host answers with HTTP 409 for a model it cannot embed with. */
export const HOST_MODEL_UNAVAILABLE = 'model_unavailable';

const LABEL_PREFIX = 'dogsled-embed v1: ';
/**
 * A model id: 1 to 200 printable ASCII characters without quotes, backslashes or backticks, so
 * a label is a plain string literal in every warehouse.
 */
export const VECTOR_MODEL_ID_PATTERN = /^[\x20\x21\x23-\x26\x28-\x5b\x5d-\x5f\x61-\x7e]{1,200}$/;
const LABEL_RE =
  /^dogsled-embed v1: model=([\x20\x21\x23-\x26\x28-\x5b\x5d-\x5f\x61-\x7e]{1,200}), dims=([1-9][0-9]{0,4})$/;
export const MAX_VECTOR_DIMENSIONS = 16_384;

/** A column's label: the model and length of its vectors. */
export interface VectorColumnLabel {
  model: string;
  dimensions: number;
}

/** The label text Dogsled writes as a column's comment or description. */
export function formatVectorColumnLabel(label: VectorColumnLabel): string {
  return `${LABEL_PREFIX}model=${label.model}, dims=${label.dimensions}`;
}

/** The label in a column's comment, or `null` when the comment is no Dogsled label. */
export function parseVectorColumnLabel(
  comment: string | null | undefined
): VectorColumnLabel | null {
  const match = comment ? LABEL_RE.exec(comment) : null;
  if (!match) return null;
  const dimensions = Number(match[2]);
  return dimensions <= MAX_VECTOR_DIMENSIONS ? { model: match[1]!, dimensions } : null;
}

/**
 * What a run found on a column before it embedded:
 * - `written`: no such column; the run creates it and labels it.
 * - `matched`: the column's label names the instructed model and length.
 * - `mismatch`: the label names another model or length; the run writes no vectors into it.
 * - `missing`: the column has no Dogsled label; the run writes no vectors into it. A column
 *   whose comment is text Dogsled didn't write stays `missing` even when the instruction
 *   adopts it: Dogsled never overwrites that text.
 * - `adopted`: the column had no Dogsled label and no other comment, and the instruction said
 *   to adopt it.
 */
export const VECTOR_COLUMN_LABEL_STATES = [
  'written',
  'matched',
  'mismatch',
  'missing',
  'adopted',
] as const;
export type VectorColumnLabelState = (typeof VECTOR_COLUMN_LABEL_STATES)[number];

/** Why a column's rows with text got null vectors. */
export const VECTOR_COLUMN_NULL_REASONS = [
  'model_mismatch',
  'label_missing',
  'model_unavailable',
  'dimensions_mismatch',
  'foreign_comment',
  'moving',
] as const;
export type VectorColumnNullReason = (typeof VECTOR_COLUMN_NULL_REASONS)[number];

/**
 * Why a full refresh dropped a column and built it again with the instructed model: it had no
 * Dogsled label, another model's label, or a comment that Dogsled didn't write.
 */
export const VECTOR_REBUILD_REASONS = [
  'label_missing',
  'model_mismatch',
  'foreign_comment',
] as const;
export type VectorRebuildReason = (typeof VECTOR_REBUILD_REASONS)[number];

const ModelIdSchema = z.string().regex(VECTOR_MODEL_ID_PATTERN);
const NameSchema = z.string().min(1).max(1024);
const DimensionsSchema = z.number().int().positive().max(MAX_VECTOR_DIMENSIONS);

/** The host's instruction for one vector column. */
export const VectorColumnInstructionSchema = z
  .object({
    /** The table, as the loader names it. */
    table: NameSchema,
    /** The vector column. */
    column: NameSchema,
    /** The exact model to embed with. */
    model: ModelIdSchema,
    /** The vector length of that model. */
    dimensions: DimensionsSchema,
    /** Label a column that has no Dogsled label with this model, and embed into it. */
    adopt: z.boolean().optional(),
    /** Move the column to another model; until the host drops it, `model` is what it holds. */
    move: VectorColumnMoveSchema.optional(),
  })
  .strict()
  .refine(
    (instruction) =>
      !instruction.move ||
      instruction.move.model !== instruction.model ||
      instruction.move.dimensions !== instruction.dimensions,
    { message: 'a move needs another model or length than the column holds', path: ['move'] }
  );

export type VectorColumnInstruction = z.infer<typeof VectorColumnInstructionSchema>;

/**
 * What a full-refresh load does to a column instead: the column's fields, its move when it has
 * one, and `rebuilt` when the load drops the column and builds it again.
 */
export const VectorFullRefreshSchema = z
  .object({
    model: ModelIdSchema,
    dimensions: DimensionsSchema,
    label: z.enum(VECTOR_COLUMN_LABEL_STATES),
    foundLabel: z
      .object({ model: ModelIdSchema, dimensions: DimensionsSchema })
      .strict()
      .nullable(),
    foreignComment: z.boolean(),
    requestedModel: ModelIdSchema.nullable(),
    columnDimensions: z.number().int().min(0).max(MAX_VECTOR_DIMENSIONS).nullable(),
    move: VectorMovePlanSchema.optional(),
    rebuilt: z.enum(VECTOR_REBUILD_REASONS).optional(),
  })
  .strict();

/** The earlier name of `VectorFullRefreshSchema`, from when only a moving column had one. */
export const VectorMoveFullRefreshSchema = VectorFullRefreshSchema;

export const VectorColumnPlanEntrySchema = z
  .object({
    /** The protocol stream. */
    stream: NameSchema,
    /** The table the loader writes the stream to. */
    table: NameSchema,
    /** The vector column. */
    column: NameSchema,
    /** The text column its vectors are made from. */
    sourceColumn: NameSchema,
    /** The instructed model and length. */
    model: ModelIdSchema,
    dimensions: DimensionsSchema,
    /** What the run found on the column. Only `written`, `matched` and `adopted` embed. */
    label: z.enum(VECTOR_COLUMN_LABEL_STATES),
    /** The column's label when it names another model or length. */
    foundLabel: z
      .object({ model: ModelIdSchema, dimensions: DimensionsSchema })
      .strict()
      .nullable(),
    /** The column has a comment that is no Dogsled label, which Dogsled never overwrites. */
    foreignComment: z.boolean(),
    /** The embed block's `model`, when it differs from the instructed one. */
    requestedModel: ModelIdSchema.nullable(),
    /**
     * For a column that takes no vectors, its vector length in the warehouse when known, which
     * the load keeps: `0` for a PostgreSQL `vector` without a declared length. `null` otherwise.
     */
    columnDimensions: z.number().int().min(0).max(MAX_VECTOR_DIMENSIONS).nullable(),
    /**
     * `next` for the working column of a moving column (`baseColumn`), which takes the target
     * model's vectors. Absent for every other column.
     */
    role: z.literal('next').optional(),
    baseColumn: NameSchema.optional(),
    /** A working column's label as the run read it, watermark included, to keep on BigQuery. */
    nextLabel: z.string().max(1024).nullable().optional(),
    /**
     * A moving column's plan for a load that is no full refresh, which the entry's fields
     * describe. Absent without a move.
     */
    move: VectorMovePlanSchema.nullable().optional(),
    /**
     * What a load that is a full refresh does instead: for a moving column, finish the move;
     * for another column that exists in the table, rebuild it when it has no label of the
     * instructed model, or keep it. Absent for a new column.
     */
    fullRefresh: VectorFullRefreshSchema.optional(),
    /**
     * For a column without a move that has `fullRefresh`: the destination side of the table's
     * load strategy as the plan step found it, which with the SCHEMA's strategy tells whether the
     * load is a full refresh. A move keeps it in `move`.
     */
    destinationStrategy: z.enum(LOAD_STRATEGIES).nullable().optional(),
    /**
     * Set on the entry a full refresh uses (`vectorMoveEntry`): the column is dropped and built
     * again with the instructed model, for this reason.
     */
    rebuilt: z.enum(VECTOR_REBUILD_REASONS).optional(),
    /** For a column without a move whose working column has a Dogsled label. */
    cleanup: z.enum(['drop_next', 'finish_rename']).optional(),
  })
  .strict();

export const VectorColumnPlanSchema = z
  .object({
    formatVersion: z.literal(VECTOR_COLUMN_FORMAT),
    columns: z.array(VectorColumnPlanEntrySchema),
  })
  .strict();

export type VectorColumnPlanEntry = z.infer<typeof VectorColumnPlanEntrySchema>;
export type VectorColumnPlan = z.infer<typeof VectorColumnPlanSchema>;

/**
 * How a load treats a column that has a move or a full-refresh alternative: `fill` as the entry
 * plans it, `full_refresh` as its `fullRefresh` plans it, or `blocked`: the table is keyless, so
 * a moving column embeds as it would without a move and its working column isn't added.
 */
export type VectorMoveMode = 'fill' | 'full_refresh' | 'blocked';

/**
 * A column's mode from its stream's SCHEMA: a load that is a full refresh uses the column's
 * `fullRefresh`; otherwise a keyless table can't keep a moving column's working column. The
 * embed and load stages decide from the same SCHEMA and the plan's destination strategy, so
 * they agree. A column with neither a move nor a `fullRefresh` is always `fill`.
 */
export function vectorMoveMode(
  entry: VectorColumnPlanEntry,
  schema: {
    stream: string;
    key_properties?: readonly string[] | undefined;
    load_strategy?: LoadStrategy | undefined;
    columns: ReadonlyArray<{ name: string }>;
  }
): VectorMoveMode {
  const move = entry.move;
  if (!move && !entry.fullRefresh) return 'fill';
  const strategy = loadStrategyForKeys(
    effectiveLoadStrategy(
      move ? move.destinationStrategy : (entry.destinationStrategy ?? null),
      schema.load_strategy
    ),
    schema.key_properties ?? []
  );
  if (strategy === 'full_refresh') return 'full_refresh';
  return move && vectorMoveUsesNext(move) && vectorFillKey(schema) === null ? 'blocked' : 'fill';
}

/**
 * What a moving column's load takes from its stream's SCHEMA: the mode, the load strategy, the
 * key a working column finds rows by, and the SCHEMA's own `key_properties`, which can change
 * while that key doesn't, as for a document stream's chunks. Every SCHEMA of the stream in one
 * run must give the same, so the embed and load stages never switch how they move the column
 * part-way.
 */
export function vectorMoveLoadShape(
  entry: VectorColumnPlanEntry,
  schema: Parameters<typeof vectorMoveMode>[1]
): string {
  const keys = schema.key_properties ?? [];
  const strategy = loadStrategyForKeys(
    effectiveLoadStrategy(
      entry.move ? entry.move.destinationStrategy : (entry.destinationStrategy ?? null),
      schema.load_strategy
    ),
    keys
  );
  return JSON.stringify([
    vectorMoveMode(entry, schema),
    strategy,
    vectorFillKey(schema)?.key ?? null,
    keys,
  ]);
}

/** Whether a move's plan adds or keeps a working column for the target model this run. */
export function vectorMoveUsesNext(move: VectorMovePlan): boolean {
  return move.phase === 'started' || move.phase === 'filling' || move.phase === 'restarted';
}

/** A column's entry for a mode: the full-refresh alternative merged in; else the entry itself. */
export function vectorMoveEntry(
  entry: VectorColumnPlanEntry,
  mode: VectorMoveMode
): VectorColumnPlanEntry {
  if (mode !== 'full_refresh' || !entry.fullRefresh) return entry;
  const { fullRefresh, ...rest } = entry;
  return { ...rest, ...fullRefresh };
}

/** Whether the run embeds into a column in this label state. */
export function labelStateEmbeds(state: VectorColumnLabelState): boolean {
  return state === 'written' || state === 'matched' || state === 'adopted';
}

/** One vector column after a run, as the `embedding.vector_column` event reports it. */
export interface VectorColumnReport {
  stream: string;
  table: string;
  column: string;
  sourceColumn: string;
  /** The instructed model and length. */
  model: string;
  dimensions: number;
  label: VectorColumnLabelState;
  /** The column's label, when it names another model or length. */
  foundLabel: VectorColumnLabel | null;
  /** The embed block's `model`, when it differs from the instructed one. */
  requestedModel: string | null;
  /** Rows that got a vector. */
  rowsEmbedded: number;
  /** Rows whose text the host refused one by one; their vectors are null. */
  rowsRefused: number;
  /** Rows with text that got a null vector because the column took no vectors this run. */
  rowsWithoutVector: number;
  /** Why `rowsWithoutVector` rows have null vectors; `null` when the column took vectors. */
  nullReason: VectorColumnNullReason | null;
  /** Characters of the texts sent for this column, in JavaScript string units. */
  charactersEmbedded: number;
  /** The column's move, for a run with a move instruction; `null` otherwise. */
  move?: VectorMoveReport | null;
  /** Set when a full refresh dropped the column and built it again, and why. */
  rebuilt?: VectorRebuildReason;
}

/** What a run asks the loader to look up: its vector columns and the host's instructions. */
export const VectorColumnRequestSchema = z
  .object({
    formatVersion: z.literal(VECTOR_COLUMN_FORMAT),
    columns: z.array(
      z.object({ stream: NameSchema, column: NameSchema, sourceColumn: NameSchema }).strict()
    ),
    instructions: z.array(VectorColumnInstructionSchema),
    /** The embed block's `model`. */
    requestedModel: ModelIdSchema.nullable(),
  })
  .strict();

export type VectorColumnRequest = z.infer<typeof VectorColumnRequestSchema>;

const CountSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/** The attributes of an `embedding.vector_column` event, checked before a host sees them. */
export const VectorColumnReportSchema = z
  .object({
    stream: NameSchema,
    table: NameSchema,
    column: NameSchema,
    sourceColumn: NameSchema,
    model: ModelIdSchema,
    dimensions: DimensionsSchema,
    label: z.enum(VECTOR_COLUMN_LABEL_STATES),
    foundLabel: z
      .object({ model: ModelIdSchema, dimensions: DimensionsSchema })
      .strict()
      .nullable(),
    requestedModel: ModelIdSchema.nullable(),
    rowsEmbedded: CountSchema,
    rowsRefused: CountSchema,
    rowsWithoutVector: CountSchema,
    nullReason: z.enum(VECTOR_COLUMN_NULL_REASONS).nullable(),
    charactersEmbedded: CountSchema,
    move: VectorMoveReportSchema.nullable().optional(),
    rebuilt: z.enum(VECTOR_REBUILD_REASONS).optional(),
  })
  .strict();

/**
 * The `event` of the LOG message the loader writes once it has prepared a vector column's
 * table and checked the column's label: the column exists and, when it takes vectors, carries
 * its instructed label.
 */
export const VECTOR_COLUMN_PREPARED_EVENT = 'embedding.vector_column_prepared';

/** The attributes of an `embedding.vector_column_prepared` event. */
export const VectorColumnPreparedSchema = z
  .object({
    table: NameSchema,
    column: NameSchema,
    /**
     * Whether the load treated the column as a full refresh, for a column that has a
     * full-refresh alternative but no move; a moving column's `move.kind` tells.
     */
    fullRefresh: z.boolean().optional(),
    /**
     * A moving column's phase once the load made its changes: the plan's, or `blocked` when
     * the table is keyless and the move needs a full refresh.
     */
    move: z
      .object({
        kind: z.enum(VECTOR_MOVE_KINDS),
        phase: z.enum(VECTOR_MOVE_PHASES),
        reason: z.enum(VECTOR_MOVE_REASONS).nullable(),
        needsFullRefresh: z.boolean(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type VectorColumnPrepared = z.infer<typeof VectorColumnPreparedSchema>;
