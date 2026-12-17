import type { DocumentParser, ParseOptions, ParseResult } from '../types.js';

import { maxChildInputBytes, pdfChildSupport, runPdfChild } from './pdf-child-runner.js';
import { MB, PDF_SECURITY_LIMITS } from './pdf-limits.js';
import type { PdfParserLimits } from './pdf-limits.js';
import type { PdfRunOutcome } from './pdf-worker-message.js';
import { normalizeWithOffsets } from './pdf-structure.js';
import { acquireParseSlot, releaseParseSlot } from './pdf-worker-pool.js';
import { runPdfWorker } from './pdf-worker-runner.js';

export { MB, PDF_SECURITY_LIMITS, timeLimitMs } from './pdf-limits.js';
export type { PdfParserLimits } from './pdf-limits.js';
export { validatePdfWorkerMessage } from './pdf-worker-message.js';
export { pdfParseConcurrency } from './pdf-worker-pool.js';
export type { PdfOutlineEntry } from './pdf-structure.js';

const PARSER_VERSION = 'pdf:2.0.0';
/** Text runs dropped as unreadable before a PDF with no readable text is an error. */
const MIN_UNREADABLE_CHARS = 20;

/**
 * How a PDF is parsed. `child` runs pdf.js in a child process under Node's
 * permission model; `worker` runs it in a worker thread of this process.
 * `auto`, the default, uses a child when one can be started in this process
 * and a worker otherwise, decided once per process.
 */
export type PdfIsolation = 'auto' | 'child' | 'worker';

export interface PdfParserOptions {
  readonly isolation?: PdfIsolation;
}

export interface PdfIsolationMode {
  readonly mode: 'child' | 'worker';
  /** Whether the child's permission model also blocks network access (Node 25 and later). */
  readonly networkIsolated: boolean;
}

/**
 * What a parsed PDF adds to `metadata`, next to `byteLength`, `pageCount` and
 * `warnings`:
 *
 * - `pageOffsets: number[]`: one entry per page; entry `i` is the UTF-16 index
 *   in `text` where page `i + 1` starts. Pages are separated by a blank line,
 *   so page `i + 1` is `text.slice(pageOffsets[i], pageOffsets[i + 1])` up to
 *   that separator. A page with no text starts where the next one does.
 * - `outline: PdfOutlineEntry[]`: the bookmarks that open a page, in document
 *   order, present only when there are any. At most 500 entries from at most
 *   2,000 nodes and 8 levels; titles are trimmed, at most 200 UTF-16 units
 *   and have no control characters. Titles are untrusted PDF content: use
 *   them as data and clean them for your own output. A bookmark whose
 *   destination does not resolve to a page is skipped.
 *
 * `text` is the same as before these fields existed.
 */
export interface PdfParser extends DocumentParser {
  /** The mode this parser uses in this process. Holds no document content. */
  isolation(): Promise<PdfIsolationMode>;
}

export function createPdfParser(
  limits: PdfParserLimits = PDF_SECURITY_LIMITS,
  options: PdfParserOptions = {}
): PdfParser {
  const requested = options.isolation ?? 'auto';
  const isolation = async (): Promise<PdfIsolationMode> => {
    if (requested === 'worker') return { mode: 'worker', networkIsolated: false };
    const support = await pdfChildSupport();
    if (requested === 'child' || support.available) {
      return { mode: 'child', networkIsolated: support.networkIsolated };
    }
    return { mode: 'worker', networkIsolated: false };
  };
  return {
    format: 'pdf',
    version: PARSER_VERSION,
    supportedExtensions: ['pdf'],
    isolation,
    async parse(input: Uint8Array, opts: ParseOptions): Promise<ParseResult> {
      if (opts.maxFileSizeBytes && input.byteLength > opts.maxFileSizeBytes) {
        return pdfError(
          'file_too_large',
          `File ${input.byteLength} bytes exceeds max ${opts.maxFileSizeBytes}`
        );
      }
      if (input.byteLength > (limits.maxMemoryMb * MB) / 2) {
        return pdfError(
          'file_too_large',
          `File ${input.byteLength} bytes exceeds half of the ${limits.maxMemoryMb} MB PDF memory limit`
        );
      }
      const head = Buffer.from(input.subarray(0, 1024)).toString('latin1');
      if (!head.includes('%PDF-')) {
        return pdfError('corrupt_input', 'Input does not start with a PDF header');
      }
      const { mode } = await isolation();
      if (requested === 'child' && !(await pdfChildSupport()).available) {
        return pdfError('parser_internal_error', 'Could not start the PDF parser process');
      }
      if (mode === 'child' && input.byteLength > maxChildInputBytes(limits)) {
        return pdfError(
          'file_too_large',
          `File ${input.byteLength} bytes is too large to parse within the ${limits.maxMemoryMb} MB PDF memory limit`
        );
      }
      // Worker threads share the host's memory, so they run one at a time whatever the cap.
      await acquireParseSlot(mode === 'worker' ? 1 : limits.maxConcurrentParses);
      let outcome: PdfRunOutcome;
      try {
        outcome =
          mode === 'child' ? await runPdfChild(input, limits) : await runPdfWorker(input, limits);
      } finally {
        releaseParseSlot();
      }
      return toParseResult(outcome, input.byteLength, limits);
    },
  };
}

export const pdfParser: PdfParser = createPdfParser();

function toParseResult(
  outcome: PdfRunOutcome,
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
      const { text, offsets: pageOffsets } = normalizeWithOffsets(
        outcome.text,
        outcome.pageOffsets
      );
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
      const warnings: string[] = [];
      if (missingCMaps.length > 0) {
        warnings.push(
          `Text in fonts that need the predefined character maps ${missingCMaps.join(', ')} is missing`
        );
      }
      if (outcome.unreadableChars > 0) {
        warnings.push(
          `${outcome.unreadableChars} characters in fonts with no Unicode map could not be read and were left out`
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
          pageOffsets,
          ...(outcome.outline.length > 0 ? { outline: outcome.outline } : {}),
          ...(warnings.length > 0 ? { warnings } : {}),
        },
      };
    }
  }
}

function pdfError(
  errorCode: Exclude<ParseResult, { status: 'parsed' }>['errorCode'],
  message: string
): ParseResult {
  return { status: 'error', format: 'pdf', errorCode, message, parserVersion: PARSER_VERSION };
}
