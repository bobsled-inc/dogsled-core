import type {
  LoadStrategy,
  LogMessage,
  VectorColumnNullReason,
  VectorColumnPlanEntry,
} from '@bobsled-inc/protocol';

import type { EmbedBatchResult } from './embed-result.js';
import type { HostTextRules, TextTruncation } from './embedding-text.js';

/** What the processor needs to know about one vector column with a host instruction. */
export interface VectorColumnState {
  readonly entry: VectorColumnPlanEntry;
  readonly provider: string;
  readonly model: string;
  readonly dimensions: number;
  /** How the column's own model cuts its texts. Another model's limit never applies. */
  readonly hostText: HostTextRules;
  /** False when the column gets no new vectors this run. */
  usable: boolean;
  /** Why the column gets no vectors, once it doesn't. */
  nullReason: VectorColumnNullReason | null;
  rowsEmbedded: number;
  rowsRefused: number;
  rowsWithoutVector: number;
  charactersEmbedded: number;
  /** A working column that this run doesn't add after all; it is neither embedded nor reported. */
  dropped?: boolean;
}

/**
 * The vector columns of a run with host instructions. Each column embeds with its instructed
 * model, and a column that can't gets null vectors instead of vectors of another model.
 */
export interface VectorColumns {
  column(stream: string, outputName: string): VectorColumnState | undefined;
  /**
   * The batch size for the models the run uses now. A full refresh connects the models of the
   * columns it rebuilds only once their SCHEMA arrives, so it can differ from the first size.
   */
  batchSize?(): number;
  /** The working column of a moving column, when the run adds it. */
  next(stream: string, outputName: string): VectorColumnState | undefined;
  /**
   * Pick how each moving column of a stream moves, from its SCHEMA (`vectorMoveMode`): a load
   * that is a full refresh embeds the target model into the column and adds no working column;
   * a keyless table embeds as without a move and adds none. Every SCHEMA of the stream must
   * give the same choice.
   */
  chooseMoves(schema: {
    stream: string;
    key_properties?: readonly string[] | undefined;
    load_strategy?: LoadStrategy | undefined;
    columns: ReadonlyArray<{ name: string }>;
  }): void;
  /**
   * Before a stream's SCHEMA is written: pick each column's mode (`chooseMoves`), and for a
   * column of a full refresh whose table already has it, prove the model works before the load
   * drops or replaces anything. Stops the run, writing nothing, when the model is unavailable
   * or has another length, or when a column the load will drop can't take one test text.
   */
  prepareSchema?(schema: {
    stream: string;
    key_properties?: readonly string[] | undefined;
    load_strategy?: LoadStrategy | undefined;
    columns: ReadonlyArray<{ name: string }>;
  }): Promise<void>;
  /** Embed texts of one stream. `outputNames[i]` is the column of `texts[i]`. */
  embed(stream: string, texts: string[], outputNames: string[]): Promise<EmbedBatchResult>;
  /** One LOG message per column, for the end of the run. */
  reports(): LogMessage[];
}

/** A cut that counts once its text is sent: a flush before that can still stop its column. */
export interface PendingTruncation {
  field: string;
  truncation: TextTruncation;
}

/**
 * Whether a text's cut counts now. Without instructions it always does. A column that takes no
 * vectors sends nothing, so nothing of it is cut; a text that a column sends counts at its flush.
 */
export function countsTruncationNow(
  column: VectorColumnState | undefined,
  text: string | null
): boolean {
  return !column || (column.usable && text === null);
}
