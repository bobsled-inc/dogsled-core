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

export interface OffsetPage {
  /** Items in the page array, or `undefined` when the record path selects part of it. */
  readonly served: number | undefined;
  /** Records the page produced. */
  readonly records: number;
  /** The limit the request asked for. */
  readonly requested: number;
}

export interface OffsetProgress {
  /** The offset of the next page. */
  readonly offset: number;
  /** Record a page and return whether the listing may have another page. */
  next(page: OffsetPage): boolean;
}

/**
 * Advance an offset listing by the items each page held, not by the limit it
 * asked for. A server that serves fewer items than the limit, such as one that
 * caps its page size, is then read in full instead of skipping the positions
 * between its page and the limit. A short page ends the listing only when an
 * earlier page was longer, because the first short page may be the server's cap;
 * otherwise the next request decides, and an empty page ends the listing.
 *
 * When the record path selects only part of a page, such as a filter, the page's
 * length is unknown. The listing then advances by the requested limit and ends at
 * a page with fewer records than that limit, as it did before. The first page
 * continues regardless when `probeAfterFirstPage` is set.
 */
export function createOffsetProgress(probeAfterFirstPage: boolean): OffsetProgress {
  let offset = 0;
  let longestPage = 0;
  let first = true;
  return {
    get offset() {
      return offset;
    },
    next({ served, records, requested }) {
      const wasFirst = first;
      first = false;
      if (served === undefined) {
        offset += requested;
        return records >= requested || (wasFirst && probeAfterFirstPage);
      }
      offset += served;
      const shorterThanEarlier = served < Math.min(requested, longestPage);
      longestPage = Math.max(longestPage, served);
      return served > 0 && !shorterThanEarlier;
    },
  };
}

export async function failPagination(warn: WarnFn, message: string): Promise<never> {
  await warn(message);
  throw new ExtractorPaginationError(message);
}
