/**
 * Extracts PDF text with pdf.js inside the isolated child process or worker
 * thread. It reads the document from memory only: outward entry points are
 * replaced before pdf.js loads, and pdf.js gets no URL, no font loading, no
 * XFA, no WebAssembly and a data factory that refuses every request.
 */

import { blockOutsideAccess, outsideAccessBlocked } from './pdf-sandbox-guards.js';
import {
  cleanOutlineTitle,
  MAX_OUTLINE_DEPTH,
  MAX_OUTLINE_ENTRIES,
  MAX_OUTLINE_NODES,
} from './pdf-structure.js';
import type { PdfOutlineEntry } from './pdf-structure.js';
import { PageTextBuilder } from './pdf-text-layout.js';

export interface PdfWorkerRequest {
  readonly bytes: Uint8Array;
  readonly maxPages: number;
  readonly maxTextChars: number;
}

/**
 * What the child or worker reports. It carries no free text besides the extracted
 * text: the parent checks the shape and builds every error message itself.
 */
export type PdfWorkerResponse =
  | {
      readonly status: 'parsed';
      readonly text: string;
      readonly pageCount: number;
      /** Where each page starts in `text` (UTF-16 index), one per page. */
      readonly pageOffsets: readonly number[];
      /** Bookmarks that open a page, in document order; empty when there are none. */
      readonly outline: readonly PdfOutlineEntry[];
      readonly unreadableChars: number;
      readonly missingCMaps: readonly string[];
      readonly guarded: boolean;
    }
  | {
      readonly status: 'error';
      readonly reason: 'encrypted' | 'corrupt' | 'pages' | 'text';
    };

class PdfWorkerLimitError extends Error {
  constructor(readonly reason: 'pages' | 'text') {
    super(reason);
  }
}

const PAGE_JOINER = '\n\n';
const ENCRYPT_KEY = Buffer.from('/Encrypt');
/**
 * Replaces pdf.js's loader for CMaps, standard fonts, ICC profiles and
 * WebAssembly. It refuses every request and records the CMaps that were
 * needed, so text in fonts that rely on them can be reported.
 */
function createRefusingDataFactory(missingCMaps: Set<string>) {
  return class RefusingDataFactory {
    async fetch({ kind, filename }: { kind: string; filename: string }): Promise<never> {
      if (kind === 'cMapUrl') missingCMaps.add(filename.replace(/\.bcmap$/, ''));
      throw new Error('External PDF data is not available');
    }
  };
}

/** The same check the parser has always made: any `/Encrypt` name refuses the file. */
function hasEncryptKey(bytes: Uint8Array): boolean {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let at = buffer.indexOf(ENCRYPT_KEY); at >= 0; at = buffer.indexOf(ENCRYPT_KEY, at + 1)) {
    const next = buffer[at + ENCRYPT_KEY.length];
    if (next === undefined || !/[A-Za-z0-9_]/.test(String.fromCharCode(next))) return true;
  }
  return false;
}

/**
 * Characters that are not text: C0 controls other than whitespace, C1
 * controls, private-use code points and the replacement character. Codes of
 * fonts without a Unicode map come out as these.
 */
function isUnreadable(code: number): boolean {
  return (
    (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
    (code >= 0x7f && code <= 0x9f) ||
    (code >= 0xe000 && code <= 0xf8ff) ||
    code === 0xfffd
  );
}

/** Unreadable characters in one text run when they are most of it, else 0. */
export function unreadableRunChars(text: string): number {
  let unreadable = 0;
  let visible = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) continue;
    visible += 1;
    if (isUnreadable(code)) unreadable += 1;
  }
  return unreadable > 0 && unreadable * 2 > visible ? unreadable : 0;
}

/**
 * Text that a page shows through annotations rather than its content stream:
 * typed-in FreeText annotations, sticky-note comments, and the values of text
 * and choice form fields.
 */
function annotationText(annotation: Record<string, unknown>): string[] {
  const strings = (value: unknown): string[] =>
    Array.isArray(value)
      ? value.filter((part): part is string => typeof part === 'string')
      : typeof value === 'string'
        ? [value]
        : [];
  const subtype = annotation['subtype'];
  if (subtype === 'FreeText') {
    const parts = strings(annotation['textContent']);
    if (parts.length > 0) return parts;
  }
  if (subtype === 'FreeText' || subtype === 'Text') {
    const contents = annotation['contentsObj'] as { str?: unknown } | undefined;
    return strings(contents?.str);
  }
  if (
    subtype === 'Widget' &&
    (annotation['fieldType'] === 'Tx' || annotation['fieldType'] === 'Ch')
  ) {
    return strings(annotation['fieldValue']);
  }
  return [];
}

interface OutlineNode {
  readonly title?: unknown;
  readonly dest?: unknown;
  readonly items?: unknown;
}

interface PdfDocumentProxy {
  readonly numPages: number;
  getOutline(): Promise<OutlineNode[] | null>;
  getDestination(id: string): Promise<unknown[] | null>;
  getPageIndex(ref: never): Promise<number>;
}

/**
 * The bookmarks that open a page of this document. Reads only what is in the
 * file: named destinations come from its own name tree. Visits at most
 * `MAX_OUTLINE_NODES` nodes down to `MAX_OUTLINE_DEPTH` levels and keeps at
 * most `MAX_OUTLINE_ENTRIES`; a node whose destination does not resolve is
 * skipped and its children are still read. A broken outline gives no entries
 * and never fails the parse.
 */
async function readOutline(document: PdfDocumentProxy): Promise<PdfOutlineEntry[]> {
  const entries: PdfOutlineEntry[] = [];
  let visited = 0;
  const resolvePage = async (dest: unknown): Promise<number | undefined> => {
    try {
      const target = typeof dest === 'string' ? await document.getDestination(dest) : dest;
      const ref = Array.isArray(target) ? (target[0] as unknown) : undefined;
      if (typeof ref !== 'object' || ref === null) return undefined;
      const index = await document.getPageIndex(ref as never);
      return Number.isSafeInteger(index) && index >= 0 && index < document.numPages
        ? index + 1
        : undefined;
    } catch {
      return undefined;
    }
  };
  const walk = async (nodes: readonly OutlineNode[], depth: number): Promise<void> => {
    for (const node of nodes) {
      if (visited >= MAX_OUTLINE_NODES || entries.length >= MAX_OUTLINE_ENTRIES) return;
      visited += 1;
      const title = typeof node.title === 'string' ? cleanOutlineTitle(node.title) : '';
      const page = title && node.dest != null ? await resolvePage(node.dest) : undefined;
      if (title && page !== undefined) entries.push({ title, page, depth });
      if (Array.isArray(node.items) && depth + 1 < MAX_OUTLINE_DEPTH) {
        await walk(node.items as OutlineNode[], depth + 1);
      }
    }
  };
  try {
    const outline = await document.getOutline();
    if (Array.isArray(outline)) await walk(outline, 0);
  } catch {
    return [];
  }
  return entries;
}

export async function extract(request: PdfWorkerRequest): Promise<PdfWorkerResponse> {
  if (hasEncryptKey(request.bytes)) return { status: 'error', reason: 'encrypted' };
  blockOutsideAccess();
  const missingCMaps = new Set<string>();
  const pdfjs = await import('unpdf/pdfjs');
  const task = pdfjs.getDocument({
    data: request.bytes,
    verbosity: pdfjs.VerbosityLevel.ERRORS,
    BinaryDataFactory: createRefusingDataFactory(missingCMaps),
    useWorkerFetch: false,
    useWasm: false,
    disableFontFace: true,
    useSystemFonts: false,
    enableXfa: false,
    isOffscreenCanvasSupported: false,
    isImageDecoderSupported: false,
    disableAutoFetch: true,
    disableStream: true,
    stopAtErrors: false,
  } as Parameters<typeof pdfjs.getDocument>[0]);
  try {
    let document;
    try {
      document = await task.promise;
    } catch (error) {
      return {
        status: 'error',
        reason: error instanceof pdfjs.PasswordException ? 'encrypted' : 'corrupt',
      };
    }
    if (document.numPages > request.maxPages) throw new PdfWorkerLimitError('pages');
    const pages: string[] = [];
    let chars = 0;
    let unreadableChars = 0;
    const count = (run: string): boolean => {
      chars += run.length;
      if (chars > request.maxTextChars) throw new PdfWorkerLimitError('text');
      const unreadable = unreadableRunChars(run);
      unreadableChars += unreadable;
      return unreadable === 0;
    };
    for (let number = 1; number <= document.numPages; number += 1) {
      const page = await document.getPage(number);
      const content = await page.getTextContent({ includeMarkedContent: false });
      const builder = new PageTextBuilder();
      for (const item of content.items) {
        if ('str' in item) builder.add(item, count(item.str));
      }
      for (const annotation of await page.getAnnotations({ intent: 'display' })) {
        for (const run of annotationText(annotation)) {
          if (count(run)) builder.addBlock(run);
        }
      }
      pages.push(builder.toString());
      page.cleanup();
    }
    const pageOffsets: number[] = [];
    let offset = 0;
    for (const page of pages) {
      pageOffsets.push(offset);
      offset += page.length + PAGE_JOINER.length;
    }
    const outline = await readOutline(document as unknown as PdfDocumentProxy);
    return {
      status: 'parsed',
      text: pages.join(PAGE_JOINER),
      pageCount: document.numPages,
      pageOffsets,
      outline,
      unreadableChars,
      missingCMaps: [...missingCMaps].sort(),
      guarded: outsideAccessBlocked(),
    };
  } catch (error) {
    if (error instanceof PdfWorkerLimitError) return { status: 'error', reason: error.reason };
    return { status: 'error', reason: 'corrupt' };
  } finally {
    await task.destroy();
  }
}
