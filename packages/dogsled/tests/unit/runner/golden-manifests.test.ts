import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { generateProjectManifest } from '../../../src/manifest.js';
import { createValidationCatalog } from '../../../src/validation.js';

/**
 * Golden manifests guard the rollout of resource selectors. A Blueprint that
 * does not use the new syntax must compile to the same manifest bytes, so the
 * same hash, as before. Regenerate a golden only for an intentional change to
 * the manifest contract: `UPDATE_GOLDEN_MANIFESTS=1 pnpm vitest run <this file>`.
 */
const goldenDirectory = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'golden-manifests'
);

function resourceYaml(name: string, integration: string): string {
  return `spec_version: '1'
type: resource
name: ${name}
integration: ${integration}
api:
  endpoint: /${name}
  method: GET
output:
  id: { type: string, path: '$.id' }
extract:
  record_path: '$'
  incremental: { strategy: full_refresh }
`;
}

const catalog = createValidationCatalog([
  {
    name: 'acme_files',
    auth_setup: [],
    transports: ['rest'],
    default_transport: 'rest',
    resources: [],
  },
]);

interface GoldenCase {
  name: string;
  /** Host catalog for the case. Absent means the built-in catalog. */
  catalog?: typeof catalog;
  build(root: string): void;
}

function write(root: string, relativePath: string, content: string): void {
  const target = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

const cases: GoldenCase[] = [
  {
    name: 'bundled-explicit-resources',
    build(root) {
      write(
        root,
        'dogsled.yml',
        [
          'destinations:',
          '  warehouse:',
          '    type: duckdb',
          '    db_path: ./data.duckdb',
          'pipelines:',
          '  stripe_sync:',
          '    schedule: hourly',
          '    runner: managed',
          '    source: stripe',
          '    destination: warehouse',
          '    load_strategy: merge',
          '    table_prefix: raw_stripe__',
          '    resources:',
          '      - resource: charges',
          '        load_strategy: full_refresh',
          '        table: settled_charges',
          '      - customers',
          '  stripe_manual:',
          '    schedule: manual',
          '    runner: managed',
          '    source: stripe',
          '    destination: warehouse',
          '    resources: [plans, subscriptions]',
          '  stripe_disabled:',
          '    schedule: daily',
          '    runner: managed',
          '    source: stripe',
          '    destination: warehouse',
          '    enabled: false',
          '    resources: [invoices]',
          '',
        ].join('\n')
      );
    },
  },
  {
    name: 'project-local-folders',
    catalog,
    build(root) {
      const orders = ['refunds', 'invoices', 'customers', 'payments'];
      const billing = ['plans', 'invoices', 'usage'];
      for (const name of orders) {
        write(root, `resources/acme_files/orders/${name}.yml`, resourceYaml(name, 'acme_files'));
      }
      for (const name of billing) {
        write(
          root,
          `resources/acme_files/billing/${name}.yaml`,
          resourceYaml(`billing_${name}`, 'acme_files')
        );
      }
      write(root, 'resources/acme_files/root_table.yml', resourceYaml('root_table', 'acme_files'));
      write(
        root,
        'dogsled.yml',
        [
          'destinations:',
          '  warehouse:',
          '    type: duckdb',
          '    db_path: ./data.duckdb',
          'pipelines:',
          '  orders:',
          '    schedule: "0 * * * *"',
          '    runner: managed',
          '    source: acme_files',
          '    destination: warehouse',
          '    resources:',
          '      - orders/refunds',
          '      - resource: orders/invoices',
          '        load_strategy: merge',
          '      - orders/customers',
          '      - orders/payments',
          '  billing:',
          '    schedule: "15 * * * *"',
          '    runner: managed',
          '    source: acme_files',
          '    destination: warehouse',
          '    resources: [billing/plans, billing/invoices, billing_usage, root_table]',
          '',
        ].join('\n')
      );
    },
  },
];

describe('golden manifests for Blueprints without resource selectors', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'dogsled-golden-manifest-'));
  });

  afterEach(() => {
    fs.rmSync(root, { force: true, recursive: true });
  });

  it.each(cases)(
    'keeps the $name manifest byte-identical',
    async ({ name, build, catalog: validationCatalog }) => {
      build(root);
      const manifest = await generateProjectManifest({
        projectRoot: root,
        ...(validationCatalog ? { validationCatalog } : {}),
        dogsledVersion: 'golden-version',
      });
      const serialized = `${JSON.stringify(manifest, null, 2)}\n`;
      const goldenPath = path.join(goldenDirectory, `${name}.json`);
      if (process.env['UPDATE_GOLDEN_MANIFESTS'] === '1') {
        fs.writeFileSync(goldenPath, serialized);
      }
      const golden = fs.readFileSync(goldenPath, 'utf-8');
      expect(manifest.version).toBe(7);
      expect(serialized).toBe(golden);
      expect(createHash('sha256').update(serialized).digest('hex')).toBe(
        createHash('sha256').update(golden).digest('hex')
      );
    }
  );
});
