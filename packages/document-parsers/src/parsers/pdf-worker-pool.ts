import { memoryUsage } from 'node:process';

/**
 * Process-wide bookkeeping for PDF parses: a cap on parses running at once,
 * and a backstop on the process's resident memory shared by all of them.
 */

let activeParses = 0;
let peakActiveParses = 0;
const waitingParses: (() => void)[] = [];

export interface RunningParse {
  /** Heap plus buffers of the worker at the last check. */
  memoryBytes: number;
  readonly budgetBytes: number;
  readonly stop: () => void;
}

/** Parses in flight, and the process's resident memory before the first of them started. */
export const runningParses = new Set<RunningParse>();
let idleRss = 0;

/**
 * The process-wide backstop: when resident memory grows past the sum of the
 * running parses' budgets, the parse that uses the most memory is stopped,
 * so one large document cannot fail the others.
 */
export function checkProcessMemory(): void {
  let budget = 0;
  let largest: RunningParse | undefined;
  for (const parse of runningParses) {
    budget += parse.budgetBytes;
    if (!largest || parse.memoryBytes > largest.memoryBytes) largest = parse;
  }
  if (largest && memoryUsage.rss() - idleRss > budget) largest.stop();
}

/** How many parses ran at once since the last reset; for tests. */
export const pdfParseConcurrency = {
  get peak(): number {
    return peakActiveParses;
  },
  reset(): void {
    peakActiveParses = activeParses;
  },
};

export async function acquireParseSlot(maxConcurrent: number): Promise<void> {
  while (activeParses >= Math.max(1, maxConcurrent)) {
    await new Promise<void>((resolve) => waitingParses.push(resolve));
  }
  if (activeParses === 0) idleRss = memoryUsage.rss();
  activeParses += 1;
  peakActiveParses = Math.max(peakActiveParses, activeParses);
}

export function releaseParseSlot(): void {
  activeParses -= 1;
  waitingParses.shift()?.();
}
