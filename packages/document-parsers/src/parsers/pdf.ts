import { constrainedMemory, memoryUsage } from 'node:process';
import { totalmem } from 'node:os';
import { getHeapStatistics } from 'node:v8';
import { Worker } from 'node:worker_threads';

import pdfWorkerSource from 'virtual:pdf-worker-source';

import type { DocumentParser, ParseOptions, ParseResult } from '../types.js';

import type { PdfWorkerRequest, PdfWorkerResponse } from './pdf-worker.js';
import { validatePdfWorkerMessage } from './pdf-worker-message.js';
import {
  acquireParseSlot,
  checkProcessMemory,
  releaseParseSlot,
  runningParses,
} from './pdf-worker-pool.js';
import type { RunningParse } from './pdf-worker-pool.js';
import { normalizeExtractedText } from './xml.js';

export { validatePdfWorkerMessage } from './pdf-worker-message.js';
export { pdfParseConcurrency } from './pdf-worker-pool.js';

const PARSER_VERSION = 'pdf:2.0.0';
const MB = 1024 * 1024;

/**
 * Limits for one PDF. Text is extracted by pdf.js in a worker thread that is
 * stopped when it passes any of them; the file then fails with
 * `file_too_large`, and the next file starts in a fresh worker.
 */
export interface PdfParserLimits {
  /** Pages a document may have. */
  readonly maxPages: number;
  /** Characters of text a document may produce. */
  readonly maxExtractedTextChars: number;
  /** Wall-clock time for any document, including the worker start. */
  readonly timeoutMs: number;
  /** Extra time per MB of input, so the time limit grows with the file size limit. */
  readonly timeoutMsPerMb: number;
  /** Upper bound on the time for one document. */
  readonly maxTimeoutMs: number;
  /**
   * V8 heap of the worker (`resourceLimits.maxOldGenerationSizeMb`). It is
   * raised to at least 64 MB, because V8 aborts the whole process when a new
   * thread's heap is too small to start, and lowered to the process's own heap
   * limit.
   */
  readonly maxWorkerHeapMb: number;
  /**
   * Memory one document may use in its worker: heap plus the buffers that hold
   * the file and its decoded streams. The process's resident memory may also
   * grow by at most this much per document being parsed.
   */
  readonly maxMemoryGrowthMb: number;
  /** PDFs parsed at the same time in this process, across all parsers. */
  readonly maxConcurrentParses: number;
}

const MIN_WORKER_HEAP_MB = 64;
const MAX_DEFAULT_MEMORY_MB = 1_024;
const MEMORY_CHECK_INTERVAL_MS = 50;
/** Text runs dropped as unreadable before a PDF with no readable text is an error. */
const MIN_UNREADABLE_CHARS = 20;

/**
 * About three eighths of the memory left to the process (its container limit
 * or the machine's memory, less what it already uses), between 64 MB and
 * 1,024 MB. A file is held about twice while it is parsed, so the parser
 * refuses files larger than half of this.
 */
function defaultMemoryMb(): number {
  const available = constrainedMemory() || totalmem();
  const free = Math.max(0, available - memoryUsage.rss());
  return Math.max(
    MIN_WORKER_HEAP_MB,
    Math.min(MAX_DEFAULT_MEMORY_MB, Math.floor((free * 0.375) / MB))
  );
}

const DEFAULT_MEMORY_MB = defaultMemoryMb();

export const PDF_SECURITY_LIMITS: PdfParserLimits = {
  maxPages: 10_000,
  maxExtractedTextChars: 8 * 1024 * 1024,
  timeoutMs: 30_000,
  timeoutMsPerMb: 1_000,
  maxTimeoutMs: 300_000,
  maxWorkerHeapMb: DEFAULT_MEMORY_MB,
  maxMemoryGrowthMb: DEFAULT_MEMORY_MB,
  maxConcurrentParses: 1,
};

let workerUrl: URL | undefined;

function pdfWorkerUrl(): URL {
  workerUrl ??= new URL(
    `data:text/javascript;base64,${Buffer.from(pdfWorkerSource).toString('base64')}`
  );
  return workerUrl;
}

export function createPdfParser(limits: PdfParserLimits = PDF_SECURITY_LIMITS): DocumentParser {
  return {
    format: 'pdf',
    version: PARSER_VERSION,
    supportedExtensions: ['pdf'],
    async parse(input: Uint8Array, opts: ParseOptions): Promise<ParseResult> {
      if (opts.maxFileSizeBytes && input.byteLength > opts.maxFileSizeBytes) {
        return pdfError(
          'file_too_large',
          `File ${input.byteLength} bytes exceeds max ${opts.maxFileSizeBytes}`
        );
      }
      if (input.byteLength > (limits.maxMemoryGrowthMb * MB) / 2) {
        return pdfError(
          'file_too_large',
          `File ${input.byteLength} bytes exceeds half of the ${limits.maxMemoryGrowthMb} MB PDF memory limit`
        );
      }
      const head = Buffer.from(input.subarray(0, 1024)).toString('latin1');
      if (!head.includes('%PDF-')) {
        return pdfError('corrupt_input', 'Input does not start with a PDF header');
      }
      await acquireParseSlot(limits.maxConcurrentParses);
      let outcome: WorkerOutcome;
      try {
        outcome = await runPdfWorker(input, limits);
      } finally {
        releaseParseSlot();
      }
      return toParseResult(outcome, input.byteLength, limits);
    },
  };
}

export const pdfParser: DocumentParser = createPdfParser();

type WorkerOutcome =
  | PdfWorkerResponse
  | { readonly status: 'limit'; readonly message: string }
  | { readonly status: 'failed'; readonly message: string };

function toParseResult(
  outcome: WorkerOutcome,
  byteLength: number,
  limits: PdfParserLimits
): ParseResult {
  switch (outcome.status) {
    case 'limit':
      return pdfError('file_too_large', outcome.message);
    case 'failed':
      return pdfError('parser_internal_error', outcome.message);
    case 'error':
      switch (outcome.reason) {
        case 'encrypted':
          return pdfError('encrypted_input', 'Encrypted PDF inputs are not supported');
        case 'pages':
          return pdfError('file_too_large', `PDF contains more than ${limits.maxPages} pages`);
        case 'text':
          return pdfError(
            'file_too_large',
            `PDF extracted text exceeds the ${limits.maxExtractedTextChars}-character limit`
          );
        default:
          return pdfError('corrupt_input', 'Input is not a readable PDF');
      }
    case 'parsed': {
      const text = normalizeExtractedText(outcome.text);
      const readable = /\S/.test(text);
      const missingCMaps = outcome.missingCMaps.slice(0, 5);
      if (!readable && missingCMaps.length > 0) {
        return pdfError(
          'unsupported_format',
          `PDF text uses predefined character maps that are not available: ${missingCMaps.join(', ')}`
        );
      }
      if (!readable && outcome.unreadableChars >= MIN_UNREADABLE_CHARS) {
        return pdfError(
          'unsupported_format',
          `PDF text uses fonts with no Unicode map: ${outcome.unreadableChars} characters are unreadable and none are readable`
        );
      }
      return {
        status: 'parsed',
        format: 'pdf',
        text,
        parserVersion: PARSER_VERSION,
        metadata: {
          byteLength,
          pageCount: outcome.pageCount,
          ...(missingCMaps.length > 0
            ? {
                warnings: [
                  `Text in fonts that need the predefined character maps ${missingCMaps.join(', ')} is missing`,
                ],
              }
            : {}),
        },
      };
    }
  }
}

/** The worker heap after the 64 MB floor and the process's own heap limit. */
function workerHeapMb(limits: PdfParserLimits): number {
  const processLimitMb = Math.floor(getHeapStatistics().heap_size_limit / MB);
  return Math.max(MIN_WORKER_HEAP_MB, Math.min(limits.maxWorkerHeapMb, processLimitMb));
}

/**
 * Runs one document in a new worker and settles exactly once. The worker gets
 * a transferred copy of the bytes, no environment, no arguments and its own
 * stdout and stderr, which are discarded so pdf.js output never reaches the
 * protocol streams. Its memory is read from the worker itself, so other
 * parses and other work in the process do not count against it.
 */
function runPdfWorker(input: Uint8Array, limits: PdfParserLimits): Promise<WorkerOutcome> {
  return new Promise((resolve) => {
    const bytes = new Uint8Array(input);
    const request: PdfWorkerRequest = {
      bytes,
      maxPages: limits.maxPages,
      maxTextChars: limits.maxExtractedTextChars,
    };
    const heapMb = workerHeapMb(limits);
    const memoryLimitBytes = limits.maxMemoryGrowthMb * MB;
    let worker: Worker;
    try {
      worker = new Worker(pdfWorkerUrl(), {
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
    const memoryLimit = (): WorkerOutcome => ({
      status: 'limit',
      message: `PDF parsing exceeded the ${limits.maxMemoryGrowthMb} MB memory limit`,
    });
    const running: RunningParse = {
      memoryBytes: 0,
      budgetBytes: memoryLimitBytes + 2 * input.byteLength,
      stop: () => finish(memoryLimit()),
    };
    const finish = (outcome: WorkerOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(memoryCheck);
      runningParses.delete(running);
      void worker.terminate();
      resolve(outcome);
    };
    const timeoutMs = Math.min(
      limits.maxTimeoutMs,
      limits.timeoutMs + Math.ceil((input.byteLength / MB) * limits.timeoutMsPerMb)
    );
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
      const response = validatePdfWorkerMessage(message, limits.maxExtractedTextChars);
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

function pdfError(
  errorCode: Exclude<ParseResult, { status: 'parsed' }>['errorCode'],
  message: string
): ParseResult {
  return { status: 'error', format: 'pdf', errorCode, message, parserVersion: PARSER_VERSION };
}
