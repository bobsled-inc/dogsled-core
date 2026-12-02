/**
 * Entry of the module that parses one PDF in isolation. The build bundles it
 * with pdf.js into one self-contained module string, which `pdf.ts` starts
 * either as a child process (the program arrives on stdin, the request and
 * the result travel as length-prefixed frames on a pipe at file descriptor 3)
 * or as a worker thread from a `data:` URL. Neither needs a file next to the
 * bundle.
 */

import { parentPort, workerData } from 'node:worker_threads';

import {
  encodeResponse,
  frameLength,
  MAX_REQUEST_HEADER_BYTES,
  PDF_CHILD_FLAG,
} from './pdf-child-protocol.js';
import type { ChildRequestHeader } from './pdf-child-protocol.js';
import { extract } from './pdf-extract.js';
import { blockSignalListeners } from './pdf-sandbox-guards.js';
import type { PdfWorkerRequest, PdfWorkerResponse } from './pdf-extract.js';

export type { PdfWorkerRequest, PdfWorkerResponse } from './pdf-extract.js';

const failed: PdfWorkerResponse = { status: 'error', reason: 'corrupt' };

/**
 * Child mode. The request is a 4-byte header length, a JSON header and the
 * PDF bytes, read into buffers sized up front; the response is a 4-byte
 * length and the fixed binary result. The pipe is opened before the guards
 * replace the network built-ins, and only written to after. Signal listeners
 * are switched off first, so nothing that runs later can catch the kernel's
 * CPU-time signal.
 */
function runChild(): void {
  blockSignalListeners();
  const net = process.getBuiltinModule('net');
  const pipe = new net.Socket({ fd: 3, readable: true, writable: true });
  const respond = (response: PdfWorkerResponse): void => {
    const body = encodeResponse(response);
    pipe.end(Buffer.concat([frameLength(body.length), body]));
  };
  const fail = (): void => {
    pipe.removeAllListeners('data');
    respond(failed);
  };
  const prefix = Buffer.alloc(4);
  let prefixRead = 0;
  let headerBytes: Buffer | undefined;
  let headerRead = 0;
  let header: ChildRequestHeader | undefined;
  let bytes: Buffer | undefined;
  let bytesRead = 0;
  pipe.on('data', (chunk: Buffer) => {
    let at = 0;
    if (!headerBytes) {
      const take = Math.min(4 - prefixRead, chunk.length);
      chunk.copy(prefix, prefixRead, 0, take);
      prefixRead += take;
      at = take;
      if (prefixRead < 4) return;
      const length = prefix.readUInt32BE(0);
      if (length > MAX_REQUEST_HEADER_BYTES) return fail();
      headerBytes = Buffer.alloc(length);
    }
    if (!header) {
      const take = Math.min(headerBytes.length - headerRead, chunk.length - at);
      chunk.copy(headerBytes, headerRead, at, at + take);
      headerRead += take;
      at += take;
      if (headerRead < headerBytes.length) return;
      header = parseHeader(headerBytes);
      if (!header) return fail();
      bytes = Buffer.allocUnsafe(header.byteLength);
    }
    const target = bytes!;
    const remaining = chunk.length - at;
    if (bytesRead + remaining > target.length) return fail();
    chunk.copy(target, bytesRead, at);
    bytesRead += remaining;
    if (bytesRead < target.length) return;
    pipe.pause();
    pipe.removeAllListeners('data');
    const request = header;
    // pdf.js refuses a Node Buffer, so it gets a plain view of the same memory.
    const view = new Uint8Array(target.buffer, target.byteOffset, target.length);
    void extract({
      bytes: view,
      maxPages: request.maxPages,
      maxTextChars: request.maxTextChars,
    }).then(respond, () => respond(failed));
  });
}

function parseHeader(bytes: Buffer): ChildRequestHeader | undefined {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    return undefined;
  }
  const { byteLength, maxPages, maxTextChars } = (value ?? {}) as Record<string, unknown>;
  const count = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
  return count(byteLength) && count(maxPages) && count(maxTextChars)
    ? { byteLength, maxPages, maxTextChars }
    : undefined;
}

if (parentPort && workerData) {
  const port = parentPort;
  void extract(workerData as PdfWorkerRequest).then(
    (response) => port.postMessage(response),
    () => port.postMessage(failed)
  );
} else if (process.argv.includes(PDF_CHILD_FLAG)) {
  runChild();
}
