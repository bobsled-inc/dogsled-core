import { getHeapStatistics } from 'node:v8';
import { Worker } from 'node:worker_threads';

import { MB, MIN_HEAP_MB, timeLimitMs } from './pdf-limits.js';
import type { PdfParserLimits } from './pdf-limits.js';
import { pdfSandboxWorkerUrl } from './pdf-sandbox-source.js';
import type { PdfWorkerRequest } from './pdf-worker.js';
import { validatePdfWorkerMessage } from './pdf-worker-message.js';
import type { PdfRunOutcome } from './pdf-worker-message.js';
import { checkProcessMemory, runningParses } from './pdf-worker-pool.js';
import type { RunningParse } from './pdf-worker-pool.js';

const MEMORY_CHECK_INTERVAL_MS = 50;

/** The worker heap after the 64 MB floor and the process's own heap limit. */
function workerHeapMb(limits: PdfParserLimits): number {
  const processLimitMb = Math.floor(getHeapStatistics().heap_size_limit / MB);
  return Math.max(MIN_HEAP_MB, Math.min(limits.maxHeapMb, processLimitMb));
}

/**
 * The fallback: runs one document in a new worker thread and settles exactly
 * once. The worker gets a transferred copy of the bytes, no environment, no
 * arguments and its own stdout and stderr, which are discarded. Its memory is
 * read from the worker itself, with a process-wide backstop shared by the
 * parses in flight. A worker is a thread of the host process, not a
 * security boundary.
 */
export function runPdfWorker(input: Uint8Array, limits: PdfParserLimits): Promise<PdfRunOutcome> {
  return new Promise((resolve) => {
    const bytes = new Uint8Array(input);
    const request: PdfWorkerRequest = {
      bytes,
      maxPages: limits.maxPages,
      maxTextChars: limits.maxExtractedTextChars,
    };
    const heapMb = workerHeapMb(limits);
    const memoryLimitBytes = limits.maxMemoryMb * MB;
    let worker: Worker;
    try {
      worker = new Worker(pdfSandboxWorkerUrl(), {
        workerData: request,
        transferList: [bytes.buffer],
        env: {},
        argv: [],
        execArgv: [],
        stdout: true,
        stderr: true,
        resourceLimits: {
          maxOldGenerationSizeMb: heapMb,
          maxYoungGenerationSizeMb: Math.min(64, heapMb),
          stackSizeMb: 4,
        },
      });
    } catch {
      resolve({ status: 'failed', message: 'Could not start the PDF worker' });
      return;
    }
    worker.stdout.resume();
    worker.stderr.resume();
    let settled = false;
    const memoryLimit = (): PdfRunOutcome => ({
      status: 'limit',
      message: `PDF parsing exceeded the ${limits.maxMemoryMb} MB memory limit`,
    });
    const running: RunningParse = {
      memoryBytes: 0,
      budgetBytes: memoryLimitBytes + 2 * input.byteLength,
      stop: () => finish(memoryLimit()),
    };
    const finish = (outcome: PdfRunOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(memoryCheck);
      runningParses.delete(running);
      void worker.terminate();
      resolve(outcome);
    };
    const timeoutMs = timeLimitMs(limits, input.byteLength);
    const timer = setTimeout(
      () =>
        finish({ status: 'limit', message: `PDF parsing exceeded the ${timeoutMs} ms time limit` }),
      timeoutMs
    );
    runningParses.add(running);
    const memoryCheck = setInterval(() => {
      worker
        .getHeapStatistics()
        .then((stats) => {
          running.memoryBytes = stats.used_heap_size + stats.external_memory;
          if (running.memoryBytes > memoryLimitBytes) finish(memoryLimit());
          else checkProcessMemory();
        })
        .catch(() => undefined);
    }, MEMORY_CHECK_INTERVAL_MS);
    worker.on('message', (message: unknown) => {
      const response = validatePdfWorkerMessage(
        message,
        limits.maxExtractedTextChars,
        limits.maxPages
      );
      finish(response ?? { status: 'failed', message: 'The PDF worker sent an invalid result' });
    });
    worker.on('error', (error: Error & { code?: string }) => {
      finish(
        error.code === 'ERR_WORKER_OUT_OF_MEMORY'
          ? { status: 'limit', message: `PDF parsing exceeded the ${heapMb} MB memory limit` }
          : { status: 'failed', message: 'The PDF worker failed' }
      );
    });
    worker.on('exit', () =>
      finish({ status: 'failed', message: 'The PDF worker stopped before it finished' })
    );
  });
}
