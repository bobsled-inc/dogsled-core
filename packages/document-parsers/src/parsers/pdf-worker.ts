/**
 * Worker-thread entry that extracts PDF text with pdf.js.
 *
 * The build bundles this file and pdf.js into one self-contained module that
 * `pdf.ts` starts from a `data:` URL, so it needs no file next to the bundle.
 * It reads the document from memory only: network access and Node built-in
 * modules are blocked before pdf.js loads, and pdf.js runs without scripting,
 * XFA, font loading or URLs for external data.
 */

import { parentPort, workerData } from 'node:worker_threads';

export interface PdfWorkerRequest {
  readonly bytes: Uint8Array;
  readonly maxPages: number;
  readonly maxTextChars: number;
}

export type PdfWorkerResponse =
  | {
      readonly status: 'parsed';
      readonly text: string;
      readonly pageCount: number;
      readonly unreadableChars: number;
    }
  | {
      readonly status: 'error';
      readonly errorCode: 'corrupt_input' | 'encrypted_input' | 'file_too_large';
      readonly message: string;
    };

class PdfWorkerLimitError extends Error {}

const ENCRYPT_KEY = Buffer.from('/Encrypt');

function blockOutsideAccess(): void {
  const blocked = (): never => {
    throw new Error('Outside access is disabled while parsing a PDF');
  };
  Object.defineProperty(globalThis, 'fetch', { value: blocked, configurable: false });
  Object.defineProperty(process, 'getBuiltinModule', { value: blocked, configurable: false });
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
 * typed-in FreeText annotations and the values of text form fields.
 */
function annotationText(annotation: Record<string, unknown>): string[] {
  if (annotation['subtype'] === 'FreeText' && Array.isArray(annotation['textContent'])) {
    return annotation['textContent'].filter((part): part is string => typeof part === 'string');
  }
  if (
    annotation['subtype'] === 'Widget' &&
    annotation['fieldType'] === 'Tx' &&
    typeof annotation['fieldValue'] === 'string'
  ) {
    return [annotation['fieldValue']];
  }
  return [];
}

async function extract(request: PdfWorkerRequest): Promise<PdfWorkerResponse> {
  if (hasEncryptKey(request.bytes)) {
    return {
      status: 'error',
      errorCode: 'encrypted_input',
      message: 'Encrypted PDF inputs are not supported',
    };
  }
  blockOutsideAccess();
  const pdfjs = await import('unpdf/pdfjs');
  const task = pdfjs.getDocument({
    data: request.bytes,
    verbosity: pdfjs.VerbosityLevel.ERRORS,
    disableFontFace: true,
    useSystemFonts: false,
    enableXfa: false,
    isOffscreenCanvasSupported: false,
    isImageDecoderSupported: false,
    disableAutoFetch: true,
    disableStream: true,
    stopAtErrors: false,
  });
  try {
    let document;
    try {
      document = await task.promise;
    } catch (error) {
      if (error instanceof pdfjs.PasswordException) {
        return {
          status: 'error',
          errorCode: 'encrypted_input',
          message: 'Encrypted PDF inputs are not supported',
        };
      }
      return {
        status: 'error',
        errorCode: 'corrupt_input',
        message: 'Input is not a readable PDF',
      };
    }
    if (document.numPages > request.maxPages) {
      throw new PdfWorkerLimitError(`PDF contains more than ${request.maxPages} pages`);
    }
    const pages: string[] = [];
    let chars = 0;
    let unreadableChars = 0;
    const addRun = (run: string): string => {
      chars += run.length;
      if (chars > request.maxTextChars) {
        throw new PdfWorkerLimitError(
          `PDF extracted text exceeds the ${request.maxTextChars}-character limit`
        );
      }
      const unreadable = unreadableRunChars(run);
      unreadableChars += unreadable;
      return unreadable > 0 ? '' : run;
    };
    for (let number = 1; number <= document.numPages; number += 1) {
      const page = await document.getPage(number);
      const content = await page.getTextContent({ includeMarkedContent: false });
      let pageText = '';
      for (const item of content.items) {
        if (!('str' in item)) continue;
        pageText += addRun(item.str);
        if (item.hasEOL) pageText += '\n';
      }
      for (const annotation of await page.getAnnotations({ intent: 'display' })) {
        for (const run of annotationText(annotation)) pageText += `\n${addRun(run)}`;
      }
      pages.push(pageText);
      page.cleanup();
    }
    return {
      status: 'parsed',
      text: pages.join('\n\n'),
      pageCount: document.numPages,
      unreadableChars,
    };
  } catch (error) {
    if (error instanceof PdfWorkerLimitError) {
      return { status: 'error', errorCode: 'file_too_large', message: error.message };
    }
    return { status: 'error', errorCode: 'corrupt_input', message: 'Input is not a readable PDF' };
  } finally {
    await task.destroy();
  }
}

if (parentPort && workerData) {
  const port = parentPort;
  void extract(workerData as PdfWorkerRequest).then(
    (response) => port.postMessage(response),
    () =>
      port.postMessage({
        status: 'error',
        errorCode: 'corrupt_input',
        message: 'Input is not a readable PDF',
      } satisfies PdfWorkerResponse)
  );
}
