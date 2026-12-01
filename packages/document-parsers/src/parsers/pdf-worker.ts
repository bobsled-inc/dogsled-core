/**
 * Entry of the module that parses one PDF in isolation. The build bundles it
 * with pdf.js into one self-contained module string, which `pdf.ts` starts
 * either as a child process (the program arrives on stdin, the request and
 * the result travel as length-prefixed frames on a pipe at file descriptor 3)
 * or as a worker thread from a `data:` URL. Neither needs a file next to the
 * bundle.
 */

import { parentPort, workerData } from 'node:worker_threads';

import { frameLength, MAX_REQUEST_HEADER_BYTES, PDF_CHILD_FLAG } from './pdf-child-protocol.js';
import type { ChildRequestHeader } from './pdf-child-protocol.js';
import { extract } from './pdf-extract.js';
import type { PdfWorkerRequest, PdfWorkerResponse } from './pdf-extract.js';

export type { PdfWorkerRequest, PdfWorkerResponse } from './pdf-extract.js';

const failed: PdfWorkerResponse = { status: 'error', reason: 'corrupt' };

/**
 * Child mode. The request is a 4-byte header length, a JSON header and the
 * PDF bytes; the response is a 4-byte length and a V8-serialized result. The
 * pipe is opened before the guards replace the network built-ins, and only
 * written to after.
 */
function runChild(): void {
  const net = process.getBuiltinModule('net');
  const v8 = process.getBuiltinModule('v8');
  const pipe = new net.Socket({ fd: 3, readable: true, writable: true });
  const respond = (response: PdfWorkerResponse): void => {
    const body = v8.serialize(response);
    pipe.end(Buffer.concat([frameLength(body.byteLength), body]));
  };
  let header: ChildRequestHeader | undefined;
  let headerEnd = 0;
  let received = 0;
  const chunks: Buffer[] = [];
  pipe.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
    received += chunk.byteLength;
    if (!header) {
      if (received < 4) return;
      const head = Buffer.concat(chunks);
      const headerLength = head.readUInt32BE(0);
      if (headerLength > MAX_REQUEST_HEADER_BYTES) return respond(failed);
      if (head.byteLength < 4 + headerLength) return;
      header = JSON.parse(
        head.subarray(4, 4 + headerLength).toString('utf8')
      ) as ChildRequestHeader;
      headerEnd = 4 + headerLength;
      chunks.length = 0;
      chunks.push(head);
    }
    if (received < headerEnd + header.byteLength) return;
    pipe.pause();
    pipe.removeAllListeners('data');
    const all = Buffer.concat(chunks);
    chunks.length = 0;
    const bytes = new Uint8Array(all.buffer, all.byteOffset + headerEnd, header.byteLength);
    void extract({ bytes, maxPages: header.maxPages, maxTextChars: header.maxTextChars }).then(
      respond,
      () => respond(failed)
    );
  });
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
