import { defineConfig } from 'vitest/config';

import { pdfWorkerVitePlugin } from './scripts/pdf-worker-bundle.mjs';

export default defineConfig({
  plugins: [pdfWorkerVitePlugin()],
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    testTimeout: 20_000,
    coverage: {
      provider: 'v8',
      reporter: ['text-summary'],
      reportsDirectory: './coverage',
    },
  },
});
