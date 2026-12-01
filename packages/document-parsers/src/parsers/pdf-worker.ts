/**
 * Entry of the module that parses one PDF in isolation. The build bundles it
 * with pdf.js into one self-contained module string, which `pdf.ts` starts
 * either as a child process (the program arrives on stdin, the request and
 * result travel over IPC) or as a worker thread from a `data:` URL. Neither
 * needs a file next to the bundle.
 */

import { parentPort, workerData } from 'node:worker_threads';

import { extract } from './pdf-extract.js';
import type { PdfWorkerRequest, PdfWorkerResponse } from './pdf-extract.js';

export type { PdfWorkerRequest, PdfWorkerResponse } from './pdf-extract.js';

const failed: PdfWorkerResponse = { status: 'error', reason: 'corrupt' };

if (parentPort && workerData) {
  const port = parentPort;
  void extract(workerData as PdfWorkerRequest).then(
    (response) => port.postMessage(response),
    () => port.postMessage(failed)
  );
} else if (typeof process.send === 'function') {
  process.once('message', (request: PdfWorkerRequest) => {
    const send = (response: PdfWorkerResponse): void => {
      process.send?.(response, () => process.disconnect?.());
    };
    void extract(request).then(send, () => send(failed));
  });
}
