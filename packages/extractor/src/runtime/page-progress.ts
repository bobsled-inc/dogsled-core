/**
 * Loop protection for pagination. Pagination has no page-count limit: a
 * listing reads until the provider ends it. These checks end a provider loop
 * that would otherwise never finish. A caller that passes an abort signal
 * bounds total time.
 */

export type WarnFn = (message: string) => Promise<void>;

export const CYCLE_DETECTION_WINDOW = 3;
/**
 * Empty pages in a row after which a cursor or next-URL listing stops, though
 * the provider still returns a next page. Offset and page-number listings
 * already end on their first empty page. It matches the old 10,000-page cap,
 * so this rule never cuts short a listing that the cap let through in full.
 */
export const EMPTY_PAGE_LIMIT = 10_000;

/**
 * Returns a check that is true once the same value (a cursor or next URL)
 * arrives CYCLE_DETECTION_WINDOW times in a row. It keeps only the last
 * value, so memory stays constant however many pages a resource reads.
 */
export function createCycleDetector(): (value: string) => boolean {
  let lastValue: string | undefined;
  let repeats = 0;
  return (value) => {
    if (value === lastValue) {
      repeats += 1;
    } else {
      lastValue = value;
      repeats = 1;
    }
    return repeats >= CYCLE_DETECTION_WINDOW;
  };
}

/**
 * What a pagination loop does with the page it just fetched: pass it on, drop
 * it because it repeats the page before it, or stop the listing.
 */
export type PageVerdict = 'yield' | 'skip' | 'stop_repeated' | 'stop_empty';

/**
 * Returns a check that watches each page's records for a provider that has
 * stopped making progress:
 * - a non-empty page with the same records as the non-empty page before it
 *   is dropped, and the third such page in a row stops the listing. One
 *   repeated page, such as page 0 and page 1 of an API that serves both as
 *   its first page, costs nothing;
 * - EMPTY_PAGE_LIMIT empty pages in a row stop the listing. Empty pages
 *   neither count as repeats nor end a run of them.
 */
export function createProgressGuard(): (records: readonly unknown[]) => PageVerdict {
  let lastFingerprint: string | undefined;
  let arrivals = 0;
  let emptyPages = 0;
  return (records) => {
    if (records.length === 0) {
      emptyPages += 1;
      return emptyPages >= EMPTY_PAGE_LIMIT ? 'stop_empty' : 'yield';
    }
    emptyPages = 0;
    const fingerprint = recordsFingerprint(records);
    if (fingerprint !== undefined && fingerprint === lastFingerprint) {
      arrivals += 1;
      return arrivals >= CYCLE_DETECTION_WINDOW ? 'stop_repeated' : 'skip';
    }
    lastFingerprint = fingerprint;
    arrivals = 1;
    return 'yield';
  };
}

/** Records serialized for comparison, or undefined when they cannot be. */
function recordsFingerprint(records: readonly unknown[]): string | undefined {
  try {
    return JSON.stringify(records);
  } catch {
    return undefined;
  }
}

/**
 * Returns a function that warns about a page the progress guard dropped or
 * stopped on, and returns true when the listing stops. `label` names the
 * page, such as `offset=200`; `parameter` is the paging parameter a provider
 * may be ignoring, when the loop has one.
 */
export function createPageReporter(
  warn: WarnFn,
  provider: 'API' | 'tool',
  parameter?: string
): (verdict: PageVerdict, label: string) => Promise<boolean> {
  return async (verdict, label) => {
    switch (verdict) {
      case 'yield':
        return false;
      case 'skip':
        await warn(
          `Pagination skipped a page at ${label} that returned the same records as the page before it`
        );
        return false;
      case 'stop_repeated':
        await warn(
          `Pagination stopped at ${label} after the same records came back ${CYCLE_DETECTION_WINDOW} times in a row` +
            (parameter ? `, so the ${provider} may be ignoring "${parameter}"` : '')
        );
        return true;
      case 'stop_empty':
        await warn(
          `Pagination stopped at ${label} after ${EMPTY_PAGE_LIMIT} empty pages in a row, although the ${provider} kept returning a next page`
        );
        return true;
    }
  };
}
