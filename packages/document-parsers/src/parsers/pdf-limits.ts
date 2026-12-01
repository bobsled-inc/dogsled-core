import { constrainedMemory } from 'node:process';
import { totalmem } from 'node:os';

export const MB = 1024 * 1024;

/**
 * Limits for one PDF. The parser stops the child process or worker thread
 * that reads a file when it passes any of them; the file then fails with
 * `file_too_large`, and the next file starts fresh.
 */
export interface PdfParserLimits {
  /** Pages a document may have. */
  readonly maxPages: number;
  /** Characters of text a document may produce. */
  readonly maxExtractedTextChars: number;
  /** Wall-clock time for any document, including the start of its process or thread. */
  readonly timeoutMs: number;
  /** Extra time per MB of input, so the time limit grows with the file size limit. */
  readonly timeoutMsPerMb: number;
  /** Upper bound on the time for one document. */
  readonly maxTimeoutMs: number;
  /**
   * V8 heap for one document: the child's `--max-old-space-size`, or the
   * worker's `resourceLimits.maxOldGenerationSizeMb`. Raised to at least 64 MB,
   * because V8 aborts when a new heap is too small to start; a worker's heap
   * is also kept within the host process's own heap limit.
   */
  readonly maxHeapMb: number;
  /**
   * Memory for one document. A child process may use this much resident
   * memory in total. A worker thread may use this much heap and buffers, and
   * the host process may grow by at most this much per document being parsed.
   */
  readonly maxMemoryMb: number;
  /** PDFs parsed at the same time in this process, across all parsers. */
  readonly maxConcurrentParses: number;
}

export const MIN_HEAP_MB = 64;
const MIN_DEFAULT_MEMORY_MB = 256;
const MAX_DEFAULT_MEMORY_MB = 1_024;

/**
 * A quarter of the memory available to the process (its container limit, or
 * the machine's memory when there is none), between 256 MB and 1,024 MB. It
 * depends only on the host, not on what the process uses when it loads.
 * Ordinary PDFs need about 256 MB; a host with less memory should lower
 * `maxConcurrentParses` rather than this value.
 */
function defaultMemoryMb(): number {
  const available = constrainedMemory() || totalmem();
  return Math.max(
    MIN_DEFAULT_MEMORY_MB,
    Math.min(MAX_DEFAULT_MEMORY_MB, Math.floor((available * 0.25) / MB))
  );
}

const DEFAULT_MEMORY_MB = defaultMemoryMb();

export const PDF_SECURITY_LIMITS: PdfParserLimits = {
  maxPages: 10_000,
  maxExtractedTextChars: 8 * 1024 * 1024,
  timeoutMs: 30_000,
  timeoutMsPerMb: 1_000,
  maxTimeoutMs: 300_000,
  maxHeapMb: DEFAULT_MEMORY_MB,
  maxMemoryMb: DEFAULT_MEMORY_MB,
  maxConcurrentParses: 1,
};

/** The time limit for a file of `byteLength` bytes. */
export function timeLimitMs(limits: PdfParserLimits, byteLength: number): number {
  return Math.min(
    limits.maxTimeoutMs,
    limits.timeoutMs + Math.ceil((byteLength / MB) * limits.timeoutMsPerMb)
  );
}
