import { expect, it } from 'vitest';
import {
  exportOntologyDocuments,
  importOntologyDocuments,
} from '../../../src/ontology/conversion.js';
const ontology = {
  spec_version: '0.2',
  type: 'ontology',
  name: '../Sales',
  ontology: [{ concept: 'Order', type: 'EntityType', derived_by: ['Order'] }],
};
it('round trips standard definitions with safe output names', () => {
  const exported = exportOntologyDocuments([{ path: 'business.yml', document: ontology }], {
    ossieVersion: '0.2.0.dev0',
  });
  expect(exported.ok).toBe(true);
  expect(exported.files[0]!.path).not.toContain('..');
  expect(exported.files[0]!.document).toMatchObject({ version: '0.2.0.dev0', name: '../Sales' });
  const imported = importOntologyDocuments(exported.files);
  expect(imported.ok).toBe(true);
  expect(imported.files[0]!.document).toEqual(ontology);
});
it.each([false, true])(
  'rejects unsupported versions before producing files (strict=%s)',
  (strict) => {
    const result = exportOntologyDocuments([{ path: 'a.yml', document: ontology }], {
      ossieVersion: '0.1.1',
      strict,
    });
    expect(result.ok).toBe(false);
    expect(result.files).toEqual([]);
  }
);
it('preserves native bindings and unknown vendor extensions in mapping round trips', () => {
  const mapping = {
    spec_version: '0.2',
    type: 'ontology_mapping',
    name: 'orders',
    ontology_ref: { name: '../Sales' },
    semantic_model_ref: { name: 'warehouse', bindings: { datasets: { orders: 'sales.orders' } } },
    concept_mappings: [{ concept: 'Order', object_mappings: [{ expression: 'orders.id' }] }],
    custom_extensions: [{ vendor_name: 'EXAMPLE', data: '{}' }],
  };
  const result = exportOntologyDocuments([{ path: 'm.yml', document: mapping }], {
    ossieVersion: '0.2.0.dev0',
  });
  expect(result.ok).toBe(true);
  expect(importOntologyDocuments(result.files).files[0]!.document).toEqual(mapping);
});
it('rejects invalid version on import', () => {
  expect(
    importOntologyDocuments([
      { path: 'a.yml', document: { version: '0.2.2', name: 'sales', ontology: [] } },
    ]).ok
  ).toBe(false);
});

const boundMapping = {
  spec_version: '0.2',
  type: 'ontology_mapping',
  name: 'orders',
  ontology_ref: { name: '../Sales' },
  semantic_model_ref: { name: 'warehouse', bindings: { datasets: { orders: 'sales.orders' } } },
  concept_mappings: [{ concept: 'Order', object_mappings: [{ expression: 'orders.id' }] }],
};
type MappingExtensions = Array<{ vendor_name: string; data: string }>;
function exportMapping(document: unknown, vendor?: string) {
  return exportOntologyDocuments([{ path: 'm.yml', document }], {
    ossieVersion: '0.2.0.dev0',
    ...(vendor === undefined ? {} : { vendor }),
  });
}
it('writes the mapping extension as DOGSLED by default and under a custom vendor on request', () => {
  const standard = exportMapping(boundMapping);
  const custom = exportMapping(boundMapping, 'ACME_DATA');
  expect(standard.ok && custom.ok).toBe(true);
  const [own] = standard.files[0]!.document['custom_extensions'] as MappingExtensions;
  expect(own!.vendor_name).toBe('DOGSLED');
  // Only the vendor name changes: the payload and the file path stay the same.
  expect(custom.files[0]!.document['custom_extensions']).toEqual([
    { vendor_name: 'ACME_DATA', data: own!.data },
  ]);
  expect(custom.files[0]!.path).toBe(standard.files[0]!.path);
  expect(custom.files[0]!.content).not.toContain('DOGSLED');
});
it.each([
  ['acme', 'invalid_vendor_name'],
  ['dogsled', 'invalid_vendor_name'],
  ['A'.repeat(65), 'invalid_vendor_name'],
  ['', 'invalid_vendor_name'],
  ['TRACK', 'reserved_vendor_name'],
  ['snowflake', 'reserved_vendor_name'],
])('refuses the vendor name %j before producing files', (vendor, code) => {
  for (const document of [ontology, boundMapping]) {
    const result = exportMapping(document, vendor);
    expect(result).toMatchObject({ ok: false, ready: false, files: [] });
    expect(result.diagnostics).toEqual([expect.objectContaining({ code, path: 'vendor' })]);
  }
});
it('fails when a mapping already has an extension with the chosen vendor name', () => {
  const mapping = {
    ...boundMapping,
    custom_extensions: [{ vendor_name: 'ACME_DATA', data: '{}' }],
  };
  const result = exportMapping(mapping, 'ACME_DATA');
  expect(result).toMatchObject({ ok: false, files: [] });
  expect(result.diagnostics[0]!.message).toContain('Mapping orders already has a ACME_DATA');
  // The same mapping exports under any other name, and keeps the foreign entry.
  for (const vendor of [undefined, 'OTHER_NAME']) {
    const kept = exportMapping(mapping, vendor);
    expect(kept.ok).toBe(true);
    expect(
      (kept.files[0]!.document['custom_extensions'] as MappingExtensions).map((e) => e.vendor_name)
    ).toEqual(['ACME_DATA', vendor ?? 'DOGSLED']);
  }
});
it('still refuses a native mapping that carries a DOGSLED extension, whatever the vendor', () => {
  const mapping = { ...boundMapping, custom_extensions: [{ vendor_name: 'DOGSLED', data: '{}' }] };
  expect(exportMapping(mapping).ok).toBe(false);
  expect(exportMapping(mapping, 'ACME_DATA').ok).toBe(false);
});
it('imports a custom-vendor mapping with the extension kept as foreign and no bindings', () => {
  const exported = exportMapping(boundMapping, 'ACME_DATA');
  const imported = importOntologyDocuments(exported.files);
  expect(imported.ok).toBe(true);
  // Without its bindings the mapping is a draft, not a ready mapping.
  expect(imported.ready).toBe(false);
  const document = imported.files[0]!.document;
  expect(document['semantic_model_ref']).toEqual({ name: 'warehouse' });
  expect(document['custom_extensions']).toEqual(exported.files[0]!.document['custom_extensions']);
});
