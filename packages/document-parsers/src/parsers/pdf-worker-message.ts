import type { PdfWorkerResponse } from './pdf-worker.js';
import { validOutline, validPageOffsets } from './pdf-structure.js';

const REASONS = new Set(['encrypted', 'corrupt', 'pages', 'text']);
const CMAP_NAME = /^[A-Za-z0-9-]{1,64}$/;

/**
 * Accepts only the shapes the worker is meant to send, so nothing else from
 * the worker reaches results or logs.
 */
export function validatePdfWorkerMessage(
  message: unknown,
  maxTextChars: number,
  maxPages: number
): PdfWorkerResponse | undefined {
  if (typeof message !== 'object' || message === null) return undefined;
  const value = message as Record<string, unknown>;
  if (value['status'] === 'error') {
    const reason = value['reason'];
    return typeof reason === 'string' && REASONS.has(reason)
      ? { status: 'error', reason: reason as 'encrypted' | 'corrupt' | 'pages' | 'text' }
      : undefined;
  }
  if (value['status'] !== 'parsed') return undefined;
  const { text, pageCount, pageOffsets, outline, unreadableChars, missingCMaps, guarded } = value;
  if (
    typeof text !== 'string' ||
    text.length > maxTextChars * 2 ||
    typeof pageCount !== 'number' ||
    !Number.isSafeInteger(pageCount) ||
    pageCount < 0 ||
    pageCount > maxPages ||
    !validPageOffsets(pageOffsets, pageCount, text.length) ||
    !validOutline(outline, pageCount) ||
    typeof unreadableChars !== 'number' ||
    !Number.isSafeInteger(unreadableChars) ||
    unreadableChars < 0 ||
    !Array.isArray(missingCMaps) ||
    guarded !== true
  ) {
    return undefined;
  }
  return {
    status: 'parsed',
    text,
    pageCount,
    pageOffsets: [...pageOffsets],
    outline: outline.map(({ title, page, depth }) => ({ title, page, depth })),
    unreadableChars,
    missingCMaps: missingCMaps.filter(
      (name): name is string => typeof name === 'string' && CMAP_NAME.test(name)
    ),
    guarded,
  };
}

/** How one isolated parse ended: the validated result, a passed limit, or a failure. */
export type PdfRunOutcome =
  | PdfWorkerResponse
  | { readonly status: 'limit'; readonly message: string }
  | { readonly status: 'failed'; readonly message: string };
