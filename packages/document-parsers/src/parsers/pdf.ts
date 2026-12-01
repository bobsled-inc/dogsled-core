import { Worker } from 'node:worker_threads';

import pdfWorkerSource from 'virtual:pdf-worker-source';

import type { DocumentParser, ParseOptions, ParseResult } from '../types.js';

import type { PdfWorkerRequest, PdfWorkerResponse } from './pdf-worker.js';
import { normalizeExtractedText } from './xml.js';

const PARSER_VERSION = 'pdf:2.0.0';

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
   * V8 heap of the worker (`resourceLimits.maxOldGenerationSizeMb`). Values below
   * 64 MB are raised to 64 MB: V8 aborts the whole process when a new thread's
   * heap is too small to start.
   */
  readonly maxWorkerHeapMb: number;
  /** Growth of the process's resident memory while the document is read. */
  readonly maxMemoryGrowthMb: number;
}

export const PDF_SECURITY_LIMITS: PdfParserLimits = {
  maxPages: 10_000,
  maxExtractedTextChars: 8 * 1024 * 1024,
  timeoutMs: 30_000,
  timeoutMsPerMb: 1_000,
  maxTimeoutMs: 300_000,
  maxWorkerHeapMb: 1_024,
  maxMemoryGrowthMb: 1_024,
};

/** Text runs dropped as unreadable before a PDF with no readable text is an error. */
const MIN_UNREADABLE_CHARS = 20;
const MEMORY_CHECK_INTERVAL_MS = 50;
const MIN_WORKER_HEAP_MB = 64;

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
      const head = Buffer.from(input.subarray(0, 1024)).toString('latin1');
      if (!head.includes('%PDF-')) {
        return pdfError('corrupt_input', 'Input does not start with a PDF header');
      }
      const response = await runPdfWorker(
        { bytes: input, maxPages: limits.maxPages, maxTextChars: limits.maxExtractedTextChars },
        limits
      );
      if (response.status === 'error') return pdfError(response.errorCode, response.message);
      const text = normalizeExtractedText(response.text);
      if (response.unreadableChars >= MIN_UNREADABLE_CHARS && !/\S/.test(text)) {
        return pdfError(
          'unsupported_format',
          `PDF text uses fonts with no Unicode map: ${response.unreadableChars} characters are unreadable and none are readable`
        );
      }
      return {
        status: 'parsed',
        format: 'pdf',
        text,
        parserVersion: PARSER_VERSION,
        metadata: { byteLength: input.byteLength, pageCount: response.pageCount },
      };
    },
  };
}

export const pdfParser: DocumentParser = createPdfParser();

type WorkerOutcome =
  | PdfWorkerResponse
  | {
      readonly status: 'error';
      readonly errorCode: 'parser_internal_error';
      readonly message: string;
    };

/**
 * Runs one document in a new worker and settles exactly once. The worker gets
 * no environment, no arguments and its own stdout and stderr, which are
 * discarded so pdf.js output never reaches the protocol streams.
 */
function runPdfWorker(request: PdfWorkerRequest, limits: PdfParserLimits): Promise<WorkerOutcome> {
  return new Promise((resolve) => {
    let worker: Worker;
    try {
      worker = new Worker(pdfWorkerUrl(), {
        workerData: request,
        env: {},
        argv: [],
        execArgv: [],
        stdout: true,
        stderr: true,
        resourceLimits: {
          maxOldGenerationSizeMb: Math.max(limits.maxWorkerHeapMb, MIN_WORKER_HEAP_MB),
          maxYoungGenerationSizeMb: 64,
          stackSizeMb: 4,
        },
      });
    } catch {
      resolve(internalError('Could not start the PDF worker'));
      return;
    }
    worker.stdout.resume();
    worker.stderr.resume();
    const baseline = process.memoryUsage.rss();
    let settled = false;
    const finish = (outcome: WorkerOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(memoryCheck);
      void worker.terminate();
      resolve(outcome);
    };
    const timeoutMs = Math.min(
      limits.maxTimeoutMs,
      limits.timeoutMs +
        Math.ceil((request.bytes.byteLength / (1024 * 1024)) * limits.timeoutMsPerMb)
    );
    const timer = setTimeout(
      () => finish(limitError(`PDF parsing exceeded the ${timeoutMs} ms time limit`)),
      timeoutMs
    );
    const memoryCheck = setInterval(() => {
      if (process.memoryUsage.rss() - baseline > limits.maxMemoryGrowthMb * 1024 * 1024) {
        finish(limitError(`PDF parsing exceeded the ${limits.maxMemoryGrowthMb} MB memory limit`));
      }
    }, MEMORY_CHECK_INTERVAL_MS);
    worker.on('message', (message: PdfWorkerResponse) => finish(message));
    worker.on('error', (error: Error & { code?: string }) => {
      finish(
        error.code === 'ERR_WORKER_OUT_OF_MEMORY'
          ? limitError(
              `PDF parsing exceeded the ${Math.max(limits.maxWorkerHeapMb, MIN_WORKER_HEAP_MB)} MB memory limit`
            )
          : internalError('The PDF worker failed')
      );
    });
    worker.on('exit', () => finish(internalError('The PDF worker stopped before it finished')));
  });
}

function limitError(message: string): WorkerOutcome {
  return { status: 'error', errorCode: 'file_too_large', message };
}

function internalError(message: string): WorkerOutcome {
  return { status: 'error', errorCode: 'parser_internal_error', message };
}

function pdfError(
  errorCode: Exclude<ParseResult, { status: 'parsed' }>['errorCode'],
  message: string
): ParseResult {
  return { status: 'error', format: 'pdf', errorCode, message, parserVersion: PARSER_VERSION };
}
