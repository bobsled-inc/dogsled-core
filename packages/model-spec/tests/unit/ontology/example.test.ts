import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { scanProject } from '@bobsled-inc/project-index';
import { loadOntologyCatalog } from '../../../src/ontology/index.js';

it('loads the customer-ontology fixture with 2 entries and no diagnostics', () => {
  const index = scanProject(
    fileURLToPath(new URL('../../fixtures/customer-ontology', import.meta.url))
  );
  const catalog = loadOntologyCatalog(index);
  expect(catalog.entries).toHaveLength(2);
  expect(catalog.diagnostics).toEqual([]);
});
