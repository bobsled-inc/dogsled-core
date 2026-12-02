import { ExtractorPaginationError } from './errors.js';

export type WarnFn = (message: string) => Promise<void>;

const EMPTY_PAGE_LIMIT = 10_000;

/**
 * Detect loops in HTTP continuations with one checkpoint. Doubling the interval
 * between checkpoints lets it recognize cycles without retaining every cursor.
 */
export function createCycleDetector(): (value: string) => boolean {
  let checkpoint: string | undefined;
  let interval = 1;
  let steps = 0;
  return (value) => {
    if (value === checkpoint) return true;
    if (checkpoint === undefined || steps === interval) {
      checkpoint = value;
      interval *= 2;
      steps = 0;
    }
    steps += 1;
    return false;
  };
}

export function createEmptyPageCounter(): (recordCount: number) => boolean {
  let emptyPages = 0;
  return (recordCount) => {
    emptyPages = recordCount === 0 ? emptyPages + 1 : 0;
    return emptyPages >= EMPTY_PAGE_LIMIT;
  };
}

export async function failPagination(warn: WarnFn, message: string): Promise<never> {
  await warn(message);
  throw new ExtractorPaginationError(message);
}
