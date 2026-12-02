import { defineConfig } from 'tsup';

import { pdfWorkerEsbuildPlugin } from './scripts/pdf-worker-bundle.mjs';

export default defineConfig([
  {
    entry: { index: 'src/index.ts' },
    format: ['esm'],
    dts: true,
    clean: true,
    splitting: false,
    esbuildPlugins: [pdfWorkerEsbuildPlugin()],
  },
]);
