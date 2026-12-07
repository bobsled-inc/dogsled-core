import { z } from 'zod';

import { LOAD_STRATEGIES } from './definitions.js';

/**
 * Moving a vector column to another model. The host names the target model in a column's
 * instruction; Dogsled adds a working column `<column>__next` and embeds new rows with the
 * target model into it, and a full refresh with the same move finishes it. The warehouse
 * holds the whole state: the two columns and their labels. The contract is
 * docs/reference/vector-column-moves.md.
 */

/** The suffix of a vector column's working column during a move. */
export const VECTOR_NEXT_SUFFIX = '__next';

/** The longest PostgreSQL identifier, in bytes. A longer name is cut, so it is refused. */
export const POSTGRES_MAX_IDENTIFIER_BYTES = 63;

/** The working column of a vector column, as the loader names it. */
export function nextColumnName(column: string): string {
  return `${column}${VECTOR_NEXT_SUFFIX}`;
}

/**
 * How a run moves a column: `fill` keeps the current model's rows while the working column
 * takes the target model; `full_refresh` replaces the column in a load that is a full refresh.
 * Each run picks one from the table's load strategy, once the SCHEMA tells it.
 */
export const VECTOR_MOVE_KINDS = ['fill', 'full_refresh'] as const;
export type VectorMoveKind = (typeof VECTOR_MOVE_KINDS)[number];

/**
 * Where a move stands after a run:
 * - `started`: the working column was added this run;
 * - `filling`: the working column takes the target model's vectors for new rows;
 * - `swapped`: the working column replaced the column this run, after a swap that stopped part-way;
 * - `ready`: the column holds the target model only; the host can switch to it;
 * - `restarted`: the target changed during the move, so the working column was replaced;
 * - `blocked`: the move needs a full refresh (`needsFullRefresh`);
 * - `conflict`: the warehouse disagrees with the instruction (`reason`); nothing was changed.
 */
export const VECTOR_MOVE_PHASES = [
  'started',
  'filling',
  'swapped',
  'ready',
  'restarted',
  'blocked',
  'conflict',
] as const;
export type VectorMovePhase = (typeof VECTOR_MOVE_PHASES)[number];

/** Why a move is in `conflict`. */
export const VECTOR_MOVE_REASONS = [
  'working_column_taken',
  'model_mismatch',
  'label_missing',
  'foreign_comment',
  'name_too_long',
] as const;
export type VectorMoveReason = (typeof VECTOR_MOVE_REASONS)[number];

/** Why the target model gave a moving column's rows null vectors in its working column. */
export const VECTOR_MOVE_TARGET_NULL_REASONS = [
  'model_unavailable',
  'dimensions_mismatch',
] as const;
export type VectorMoveTargetNullReason = (typeof VECTOR_MOVE_TARGET_NULL_REASONS)[number];

/**
 * The changes the load stage makes to a moving column's table before it prepares it, each
 * after it reads the labels again:
 * - `drop_next`: drop a working column that has a Dogsled label (cancel, restart, stray);
 * - `rename_next`: a swap stopped after its DROP; rename the working column to the column;
 * - `drop_empty_column`: a load re-added the column during a swap; drop it if it holds no
 *   vector, then rename the working column;
 * - `drop_column`: a full refresh replaces the column with the target model.
 */
export const VECTOR_MOVE_ACTIONS = [
  'drop_next',
  'rename_next',
  'drop_empty_column',
  'drop_column',
] as const;
export type VectorMoveAction = (typeof VECTOR_MOVE_ACTIONS)[number];

const ModelIdSchema = z.string().regex(/^[\x20\x21\x23-\x26\x28-\x5b\x5d-\x5f\x61-\x7e]{1,200}$/);
const NameSchema = z.string().min(1).max(1024);
const DimensionsSchema = z.number().int().positive().max(16_384);
const CountSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/** The target of a move, in a column's instruction. */
export const VectorColumnMoveSchema = z
  .object({
    model: ModelIdSchema,
    dimensions: DimensionsSchema,
    /** `fill` keeps search on the current model until the swap. */
    path: z.literal('fill'),
  })
  .strict();
export type VectorColumnMove = z.infer<typeof VectorColumnMoveSchema>;

/** What the run plans for a moving column, on its plan entry. */
export const VectorMovePlanSchema = z
  .object({
    kind: z.enum(VECTOR_MOVE_KINDS),
    /** The model the instruction says the column holds, which the load stage decides from again. */
    currentModel: ModelIdSchema,
    currentDimensions: DimensionsSchema,
    targetModel: ModelIdSchema,
    targetDimensions: DimensionsSchema,
    /** The phase the run reaches. */
    phase: z.enum(VECTOR_MOVE_PHASES),
    reason: z.enum(VECTOR_MOVE_REASONS).nullable(),
    needsFullRefresh: z.boolean(),
    /** The working column, as the warehouse names it when it exists. */
    nextColumn: NameSchema,
    /**
     * The destination side of the table's load strategy as the plan step found it, from the
     * same load options as the load (`destinationLoadStrategy`). With the SCHEMA's strategy it
     * tells whether the load is a full refresh.
     */
    destinationStrategy: z.enum(LOAD_STRATEGIES).nullable(),
    /** Changes before the table is prepared, in order. */
    actions: z.array(z.enum(VECTOR_MOVE_ACTIONS)),
  })
  .strict();
export type VectorMovePlan = z.infer<typeof VectorMovePlanSchema>;

/** A move as the run reports it, on the column's report. */
export const VectorMoveReportSchema = z
  .object({
    kind: z.enum(VECTOR_MOVE_KINDS),
    targetModel: ModelIdSchema,
    targetDimensions: DimensionsSchema,
    phase: z.enum(VECTOR_MOVE_PHASES),
    reason: z.enum(VECTOR_MOVE_REASONS).nullable(),
    needsFullRefresh: z.boolean(),
    /** Characters sent with the target model this run. */
    charactersUsed: CountSchema,
    /**
     * Why rows with text got no vector of the target model this run, in the working column or,
     * in a full refresh, in the column; `null` when the target model took them.
     */
    targetNullReason: z.enum(VECTOR_MOVE_TARGET_NULL_REASONS).nullable(),
    /** Rows whose text the host refused one by one for the target model. */
    targetRowsRefused: CountSchema,
    /** Rows with text that got no vector of the target model because the host couldn't use it. */
    targetRowsWithoutVector: CountSchema,
  })
  .strict();
export type VectorMoveReport = z.infer<typeof VectorMoveReportSchema>;

/** The prefix of the second line that a working column's label can have. */
const WATERMARK_PREFIX = 'fill-after=';
const WATERMARK_RE = /^fill-after=([\x20-\x7e]{1,512})$/;

/** The longest label Dogsled reads back whole; a longer comment is no label. */
export const MAX_VECTOR_LABEL_CHARACTERS = 512;

/** A fill position: the order value and the key of the last row fully done. */
export interface FillWatermark {
  /** The order column's value, or `null` where the key alone orders (PostgreSQL). */
  order: string | null;
  /** The key's values, or `null` when only the order value fits in the label. */
  key: Array<string | number | boolean | null> | null;
}

/** JSON in printable ASCII, so a watermark is a plain string literal in every warehouse. */
function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\u007f-￿]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`
  );
}

/**
 * The working column's label with its watermark line. The whole watermark when it fits in
 * `MAX_VECTOR_LABEL_CHARACTERS`; else the order value only, whose ties are read again; else
 * no watermark, and the next fill starts from the beginning.
 */
export function formatNextColumnLabel(
  label: string,
  watermark: FillWatermark | null
): { text: string; watermark: 'full' | 'order_only' | 'none' } {
  if (watermark === null) return { text: label, watermark: 'none' };
  const fits = (value: FillWatermark): string | undefined => {
    // Only a watermark that the label's reader accepts back, such as a key of at most 16 values.
    const parsed = FillWatermarkSchema.safeParse({ order: value.order, key: value.key });
    if (!parsed.success) return undefined;
    const text = `${label}\n${WATERMARK_PREFIX}${asciiJson(parsed.data)}`;
    return text.length <= MAX_VECTOR_LABEL_CHARACTERS && splitNextColumnLabel(text) !== null
      ? text
      : undefined;
  };
  const full = fits(watermark);
  if (full !== undefined) return { text: full, watermark: 'full' };
  const orderOnly = watermark.order === null ? undefined : fits({ ...watermark, key: null });
  if (orderOnly !== undefined) return { text: orderOnly, watermark: 'order_only' };
  return { text: label, watermark: 'none' };
}

/**
 * Split a working column's comment into its label line and its watermark. `null` when the
 * comment is longer than `MAX_VECTOR_LABEL_CHARACTERS`, which a cut comment always is, or has
 * more lines, or a second line that isn't exactly what Dogsled writes for its watermark: such a
 * comment is not one that Dogsled wrote.
 */
export function splitNextColumnLabel(
  comment: string | null | undefined
): { labelLine: string; watermark: FillWatermark | null } | null {
  if (!comment || comment.length > MAX_VECTOR_LABEL_CHARACTERS) return null;
  const lines = comment.split('\n');
  if (lines.length === 1) return { labelLine: lines[0]!, watermark: null };
  if (lines.length !== 2) return null;
  const match = WATERMARK_RE.exec(lines[1]!);
  if (!match) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[1]!);
  } catch {
    return null;
  }
  const watermark = FillWatermarkSchema.safeParse(parsed);
  if (!watermark.success) return null;
  // Only Dogsled's own formatting counts: spaces or other JSON for the same value don't.
  if (lines[1] !== `${WATERMARK_PREFIX}${asciiJson(watermark.data)}`) return null;
  return { labelLine: lines[0]!, watermark: watermark.data };
}

const FillWatermarkSchema = z
  .object({
    order: z.string().max(512).nullable(),
    key: z
      .array(z.union([z.string().max(512), z.number(), z.boolean(), z.null()]))
      .max(16)
      .nullable(),
  })
  .strict();

/**
 * How a fill finds a row again: by its key, and whether the key alone pins the row's text.
 * - a stream with `key_properties`: those columns; merge tables keep the key unique, and an
 *   append table can hold one key twice, so the fill also compares the text there;
 * - Dogsled's document streams, which declare no key: `chunk_id` of a `__chunks` stream, a hash
 *   of the chunk's text, and `document_version_id` of a `__documents` stream;
 * - `null` for any other stream: its table is keyless, and a move there needs a full refresh.
 * The embed and load stages decide from the same SCHEMA, so they agree.
 */
export function vectorFillKey(schema: {
  stream: string;
  key_properties?: readonly string[] | undefined;
  load_strategy?: string | undefined;
  columns: ReadonlyArray<{ name: string }>;
}): { key: string[]; textPinned: boolean } | null {
  const keys = schema.key_properties ?? [];
  if (keys.length > 0) return { key: [...keys], textPinned: schema.load_strategy === 'merge' };
  const has = (name: string) => schema.columns.some((column) => column.name === name);
  if (schema.stream.endsWith('__chunks') && has('chunk_id')) {
    return { key: ['chunk_id'], textPinned: true };
  }
  if (schema.stream.endsWith('__documents') && has('document_version_id')) {
    return { key: ['document_version_id'], textPinned: true };
  }
  return null;
}
