import pdfSandboxSource from 'virtual:pdf-worker-source';

/**
 * The bundled module that parses one PDF in isolation (`pdf-worker.ts` with
 * pdf.js), as program text for a child process and as a `data:` URL for a
 * worker thread.
 */
export const PDF_SANDBOX_PROGRAM: string = pdfSandboxSource;

let workerUrl: URL | undefined;

export function pdfSandboxWorkerUrl(): URL {
  workerUrl ??= new URL(
    `data:text/javascript;base64,${Buffer.from(pdfSandboxSource).toString('base64')}`
  );
  return workerUrl;
}
