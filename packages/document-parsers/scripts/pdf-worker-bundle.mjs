// Bundles the PDF worker (src/parsers/pdf-worker.ts) and pdf.js into one
// self-contained ES module and serves it as the `virtual:pdf-worker-source`
// string, for the tsup build and for vitest alike. The parser starts the
// worker from a `data:` URL, so hosts that bundle the engine need no extra file.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

export const PDF_WORKER_MODULE = 'virtual:pdf-worker-source';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export async function bundlePdfWorker({ metafilePath } = {}) {
  const result = await build({
    absWorkingDir: packageDir,
    entryPoints: ['src/parsers/pdf-worker.ts'],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    write: false,
    minify: false,
    legalComments: 'inline',
    metafile: Boolean(metafilePath),
    logLevel: 'silent',
  });
  if (metafilePath) {
    mkdirSync(path.dirname(metafilePath), { recursive: true });
    writeFileSync(metafilePath, `${JSON.stringify(result.metafile)}\n`);
  }
  return result.outputFiles[0].text;
}

function moduleSource(code) {
  return `export default ${JSON.stringify(code)};\n`;
}

/** esbuild plugin for tsup. Writes the worker's metafile for the third-party notices. */
export function pdfWorkerEsbuildPlugin() {
  return {
    name: 'pdf-worker-source',
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^virtual:pdf-worker-source$/ }, (args) => ({
        path: args.path,
        namespace: 'pdf-worker-source',
      }));
      pluginBuild.onLoad({ filter: /.*/, namespace: 'pdf-worker-source' }, async () => ({
        contents: moduleSource(
          await bundlePdfWorker({
            metafilePath: path.join(packageDir, 'dist', 'metafile-pdf-worker.json'),
          })
        ),
        loader: 'js',
      }));
    },
  };
}

/** Vite plugin for vitest, so tests run the same worker as the build. */
export function pdfWorkerVitePlugin() {
  const resolved = `\0${PDF_WORKER_MODULE}`;
  return {
    name: 'pdf-worker-source',
    resolveId: (id) => (id === PDF_WORKER_MODULE ? resolved : undefined),
    load: async (id) => (id === resolved ? moduleSource(await bundlePdfWorker()) : undefined),
  };
}
