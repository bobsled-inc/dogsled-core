import type { SnowflakeStatementResult } from './snowflake.js';

/**
 * The rows a COPY INTO loaded: the sum of `rows_loaded` over its result, which has one row per
 * file. The driver's own count is of updated rows, which a COPY is not, so it cannot be trusted
 * to say how many rows a COPY loaded. A COPY that found no file to load answers with its status
 * alone, and loaded none. Both keys are read in any case. A COPY that the loader sends again after
 * a lost reply finds its file loaded already, or purged, and so counts none, which leaves the
 * count short: the staged manifest's, or the rows that a direct load reports.
 */
export function copyLoadedRows(result: SnowflakeStatementResult): number {
  let total = 0;
  let listed = false;
  for (const row of result.getRows()) {
    for (const [key, value] of Object.entries(row)) {
      if (key.toLowerCase() !== 'rows_loaded') continue;
      const count = Number(value);
      if (Number.isFinite(count)) {
        total += count;
        listed = true;
      }
    }
  }
  if (listed) return total;
  const first: Record<string, unknown> = result.getRows()[0] ?? {};
  const statusKey = Object.keys(first).find((key) => key.toLowerCase() === 'status');
  const status = statusKey === undefined ? undefined : first[statusKey];
  if (typeof status === 'string' && /0 files processed/i.test(status)) return 0;
  return result.getAffectedRows();
}
