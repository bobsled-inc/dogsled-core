import type {
  LogMessage,
  VectorColumnNullReason,
  VectorColumnPlanEntry,
} from '@bobsled-inc/protocol';

import type { EmbedBatchResult } from './embed-result.js';

/** What the processor needs to know about one vector column with a host instruction. */
export interface VectorColumnState {
  readonly entry: VectorColumnPlanEntry;
  readonly provider: string;
  readonly model: string;
  readonly dimensions: number;
  /** False when the column gets no new vectors this run. */
  usable: boolean;
  /** Why the column gets no vectors, once it doesn't. */
  nullReason: VectorColumnNullReason | null;
  rowsEmbedded: number;
  rowsRefused: number;
  rowsWithoutVector: number;
  charactersEmbedded: number;
}

/**
 * The vector columns of a run with host instructions. Each column embeds with its instructed
 * model, and a column that can't gets null vectors instead of vectors of another model.
 */
export interface VectorColumns {
  column(stream: string, outputName: string): VectorColumnState | undefined;
  /** Embed texts of one stream. `outputNames[i]` is the column of `texts[i]`. */
  embed(stream: string, texts: string[], outputNames: string[]): Promise<EmbedBatchResult>;
  /** One LOG message per column, for the end of the run. */
  reports(): LogMessage[];
}
