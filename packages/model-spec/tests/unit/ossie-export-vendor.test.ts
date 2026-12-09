import { describe, expect, it } from 'vitest';

import {
  exportOssieDocument,
  exportOssieDocuments,
  importOssieDocuments,
  OSSIE_RESERVED_VENDOR_NAMES,
  OSSIE_VENDOR_NAME_MAX_LENGTH,
  validateOssieVendorName,
  type ExportOssieDocumentRequest,
} from '../../src/interchange/index.js';

type Extension = { vendor_name: string; data: string };
type Owner = { name: string; custom_extensions?: Extension[]; fields?: Owner[] };
type Document = Owner & { datasets: Owner[]; metrics: Owner[]; relationships: Owner[] };

const source = {
  spec_version: '0.2',
  type: 'source',
  source_type: 'warehouse_table',
  name: 'raw_orders',
  connection: 'warehouse',
  table: 'ANALYTICS.RAW.RAW_ORDERS',
  schema: {
    columns: [
      { name: 'order_id', type: 'BIGINT', primary_key: true },
      { name: 'amount', type: 'DECIMAL(18,2)' },
    ],
  },
};
const model = {
  spec_version: '0.2',
  type: 'model',
  name: 'completed_orders',
  description: 'Completed orders',
  grain: ['order_id'],
  source: { ref: 'warehouse.raw_orders' },
  materialization: { type: 'table' },
  columns: [
    { name: 'order_id', type: 'BIGINT', expr: 'raw_orders.order_id', primary_key: true },
    { name: 'amount', type: 'DECIMAL(18,2)', expr: 'raw_orders.amount' },
  ],
};
const metric = {
  spec_version: '0.2',
  type: 'metric',
  name: 'completed_revenue',
  model: 'completed_orders',
  expression: 'SUM({completed_orders.amount})',
};
const relationship = {
  spec_version: '0.2',
  type: 'relationship',
  name: 'completed_to_raw',
  left_model: 'completed_orders',
  right_model: 'warehouse.raw_orders',
  join_columns: [{ left: 'order_id', right: 'order_id' }],
  join_type: 'left',
  relationship_type: 'many_to_one',
};
const query = {
  spec_version: '0.2',
  type: 'vq',
  name: 'all_orders',
  nlq: 'Show all orders',
  sql: 'SELECT * FROM {warehouse.raw_orders}',
};
const preserved = (vendor: string) => ({
  ossie: { custom_extensions: [{ vendor_name: vendor, data: 'kept as it is' }] },
});

function request(overrides: Partial<ExportOssieDocumentRequest> = {}): ExportOssieDocumentRequest {
  return {
    project: {
      sources: [source],
      models: [model],
      metrics: [metric],
      relationships: [relationship],
      verifiedQueries: [query],
      addresses: { completed_orders: 'ANALYTICS.MART.COMPLETED_ORDERS' },
    },
    semanticModelName: 'sales',
    selection: { all: true },
    ossieVersion: '0.2.0.dev0',
    ...overrides,
  };
}

/** Every object that the export writes a Dogsled extension on, with a label for failures. */
function owners(document: Document): Array<[string, Owner]> {
  return [
    ['semantic model', document],
    ...document.datasets.flatMap((dataset): Array<[string, Owner]> => [
      [`dataset ${dataset.name}`, dataset],
      ...(dataset.fields ?? []).map((field): [string, Owner] => [
        `field ${dataset.name}.${field.name}`,
        field,
      ]),
    ]),
    ...document.metrics.map((entry): [string, Owner] => [`metric ${entry.name}`, entry]),
    ...document.relationships.map((entry): [string, Owner] => [
      `relationship ${entry.name}`,
      entry,
    ]),
  ];
}

function vendorsByOwner(document: Document): Record<string, string[]> {
  return Object.fromEntries(
    owners(document).map(([label, owner]) => [
      label,
      (owner.custom_extensions ?? []).map((entry) => entry.vendor_name),
    ])
  );
}

function exported(overrides: Partial<ExportOssieDocumentRequest> = {}) {
  const result = exportOssieDocument(request(overrides));
  expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
  return result.files[0]!;
}

const expectedOwners = [
  'semantic model',
  'dataset completed_orders',
  'field completed_orders.order_id',
  'field completed_orders.amount',
  'dataset raw_orders',
  'field raw_orders.order_id',
  'field raw_orders.amount',
  'metric completed_revenue',
  'relationship completed_to_raw',
];

describe('Ossie export vendor name', () => {
  it('writes DOGSLED on every Dogsled extension by default', () => {
    const vendors = vendorsByOwner(exported().document as unknown as Document);
    expect(Object.keys(vendors).sort()).toEqual([...expectedOwners].sort());
    for (const label of expectedOwners) expect(vendors[label], label).toEqual(['DOGSLED']);
    expect(exported({ vendor: 'DOGSLED' }).content).toBe(exported().content);
  });

  it('writes a custom vendor on every dataset, field, metric, relationship and query extension', () => {
    const custom = exported({ vendor: 'ACME_DATA' });
    const vendors = vendorsByOwner(custom.document as unknown as Document);
    for (const label of expectedOwners) expect(vendors[label], label).toEqual(['ACME_DATA']);
    expect(custom.content).not.toContain('DOGSLED');
  });

  it('changes only the vendor name, not the payload or the file path', () => {
    const standard = exported();
    const custom = exported({ vendor: 'ACME_DATA' });
    expect(custom.path).toBe(standard.path);
    expect(custom.content).toBe(
      standard.content.replaceAll('vendor_name: DOGSLED', 'vendor_name: ACME_DATA')
    );
  });

  it('passes the vendor through the compatibility export API', () => {
    const result = exportOssieDocuments(
      [source, model, metric, relationship, query].map((document, index) => ({
        path: `${index}.yml`,
        document,
      })),
      { vendor: 'ACME_DATA', addresses: { completed_orders: 'ANALYTICS.MART.COMPLETED_ORDERS' } }
    );
    expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
    const vendors = vendorsByOwner(result.files[0]!.document as unknown as Document);
    for (const label of expectedOwners) expect(vendors[label], label).toEqual(['ACME_DATA']);
  });

  it.each(['DOGSLED', 'A', 'ACME', 'ACME_DATA_2', 'A'.repeat(OSSIE_VENDOR_NAME_MAX_LENGTH)])(
    'accepts %s',
    (vendor) => {
      expect(validateOssieVendorName(vendor)).toBeUndefined();
      expect(exportOssieDocument(request({ vendor })).ok).toBe(true);
    }
  );

  it.each([
    ['lowercase', 'acme'],
    ['mixed case', 'Acme'],
    ['another casing of DOGSLED', 'dogsled'],
    ['a leading digit', '1ACME'],
    ['a leading underscore', '_ACME'],
    ['a hyphen', 'ACME-DATA'],
    ['a space', 'ACME DATA'],
    ['a trailing line break', 'ACME\n'],
    ['a letter outside A to Z', 'ACMÉ'],
    ['an empty name', ''],
    ['a name that is too long', 'A'.repeat(OSSIE_VENDOR_NAME_MAX_LENGTH + 1)],
  ])('refuses %s', (_label, vendor) => {
    expect(validateOssieVendorName(vendor)?.code).toBe('invalid_vendor_name');
    for (const ossieVersion of ['0.1.1', '0.2.0.dev0'] as const) {
      const result = exportOssieDocument(request({ vendor, ossieVersion }));
      expect(result).toMatchObject({ ok: false, ready: false, files: [] });
      expect(result.diagnostics).toEqual([
        expect.objectContaining({ code: 'invalid_vendor_name', severity: 'error', path: 'vendor' }),
      ]);
    }
  });

  it('refuses a value that is not a string', () => {
    expect(validateOssieVendorName(7)?.code).toBe('invalid_vendor_name');
    expect(validateOssieVendorName(null)?.code).toBe('invalid_vendor_name');
    expect(validateOssieVendorName(undefined)?.code).toBe('invalid_vendor_name');
  });

  it('does not repeat a refused name in the message', () => {
    const vendor = 'x'.repeat(10_000);
    expect(validateOssieVendorName(vendor)?.message).not.toContain('xxxx');
  });

  it.each(
    OSSIE_RESERVED_VENDOR_NAMES.flatMap((name) => [
      name,
      name.toLowerCase(),
      name[0] + name.slice(1).toLowerCase(),
    ])
  )('refuses the reserved name %s', (vendor) => {
    expect(validateOssieVendorName(vendor)).toMatchObject({
      code: 'reserved_vendor_name',
      message: `Vendor name ${vendor.toUpperCase()} is reserved.`,
    });
    for (const ossieVersion of ['0.1.1', '0.2.0.dev0'] as const) {
      const result = exportOssieDocument(request({ vendor, ossieVersion }));
      expect(result).toMatchObject({ ok: false, files: [] });
      expect(result.diagnostics).toEqual([
        expect.objectContaining({ code: 'reserved_vendor_name', path: 'vendor' }),
      ]);
    }
  });

  it('lists the reserved names', () => {
    expect([...OSSIE_RESERVED_VENDOR_NAMES].sort()).toEqual(
      ['COMMON', 'DATABRICKS', 'DBT', 'GOODDATA', 'SALESFORCE', 'SNOWFLAKE', 'TRACK'].sort()
    );
  });

  describe('a preserved extension with the chosen vendor name', () => {
    const cases: Array<[string, ExportOssieDocumentRequest['project'], string, string]> = [
      [
        'dataset',
        { ...request().project, sources: [{ ...source, interchange: preserved('ACME_DATA') }] },
        'dataset raw_orders',
        'project#datasets.raw_orders.custom_extensions',
      ],
      [
        'field',
        {
          ...request().project,
          sources: [
            {
              ...source,
              interchange: {
                ossie: {
                  fields: [
                    {
                      origin_id: 'raw-amount',
                      field: 'amount',
                      custom_extensions: [{ vendor_name: 'ACME_DATA', data: 'kept as it is' }],
                    },
                  ],
                },
              },
            },
          ],
        },
        'field raw_orders.amount',
        'project#datasets.raw_orders.fields.amount.custom_extensions',
      ],
      [
        'metric',
        { ...request().project, metrics: [{ ...metric, interchange: preserved('ACME_DATA') }] },
        'metric completed_revenue',
        'project#metrics.completed_revenue.custom_extensions',
      ],
      [
        'relationship',
        {
          ...request().project,
          relationships: [{ ...relationship, interchange: preserved('ACME_DATA') }],
        },
        'relationship completed_to_raw',
        'project#relationships.completed_to_raw.custom_extensions',
      ],
    ];

    it.each(cases)('fails and names the %s', (_kind, project, owner, path) => {
      const result = exportOssieDocument(request({ project, vendor: 'ACME_DATA' }));
      expect(result).toMatchObject({ ok: false, ready: false, files: [] });
      expect(result.diagnostics.filter((entry) => entry.severity === 'error')).toEqual([
        expect.objectContaining({ code: 'vendor_name_collision', path }),
      ]);
      expect(result.diagnostics.at(-1)!.message).toContain(`The ${owner} already has`);
    });

    it.each(cases)('keeps the %s extension under any other vendor name', (_kind, project) => {
      for (const vendor of [undefined, 'OTHER_NAME']) {
        const result = exportOssieDocument(request({ project, vendor }));
        expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
        expect(result.files[0]!.content).toContain('vendor_name: ACME_DATA');
      }
    });
  });

  describe('OSI 0.1.1', () => {
    const project = {
      ...request().project,
      sources: [{ ...source, interchange: preserved('DBT') }],
      metrics: [{ ...metric, interchange: preserved('ACME_DATA') }],
    };

    it.each(['ACME_DATA', 'DOGSLED', 'OTHER_NAME'])(
      'writes the same bytes and diagnostics with vendor %s',
      (vendor) => {
        const standard = exportOssieDocument(request({ project, ossieVersion: '0.1.1' }));
        const custom = exportOssieDocument(request({ project, ossieVersion: '0.1.1', vendor }));
        expect(standard.ok, JSON.stringify(standard.diagnostics)).toBe(true);
        expect(custom).toEqual(standard);
        expect(custom.files[0]!.content).toBe(standard.files[0]!.content);
        expect(custom.files[0]!.content).toContain('vendor_name: DBT');
        expect(custom.files[0]!.content).not.toContain('ACME_DATA');
        expect(custom.files[0]!.content).not.toContain('DOGSLED');
      }
    );
  });

  describe('import of a custom-vendor export', () => {
    const custom = () => exported({ vendor: 'ACME_DATA' });

    it('keeps the extensions as foreign and does not read them as Dogsled metadata', () => {
      const imported = importOssieDocuments({
        documents: [{ path: 'sales.yml', content: custom().content }],
        context: { connections: { defaultConnection: 'warehouse' } },
      });
      expect(imported.ok, JSON.stringify(imported.diagnostics)).toBe(true);
      const byName = (name: string) =>
        imported.files.find((file) => file.document['name'] === name)!.document;

      // The model's build is inside the ACME_DATA payload, so it comes back as a plain source.
      expect(imported.files.some((file) => file.document['type'] === 'model')).toBe(false);
      expect(imported.files.some((file) => file.document['type'] === 'vq')).toBe(false);
      const dataset = byName('completed_orders');
      expect(dataset['type']).toBe('source');
      expect(dataset).not.toHaveProperty('grain');
      expect(dataset).not.toHaveProperty('source');

      const stored = dataset['interchange'] as {
        ossie: {
          custom_extensions: Extension[];
          fields: Array<{ custom_extensions: Extension[] }>;
        };
      };
      const original = (custom().document as unknown as Document).datasets.find(
        (entry) => entry.name === 'completed_orders'
      )!;
      expect(stored.ossie.custom_extensions).toEqual(original.custom_extensions);
      expect(stored.ossie.fields.flatMap((field) => field.custom_extensions)).toEqual(
        original.fields!.flatMap((field) => field.custom_extensions)
      );
      expect(JSON.stringify(imported.files)).not.toContain('DOGSLED');
    });

    it('imports the same document with its metadata when the vendor is DOGSLED', () => {
      const imported = importOssieDocuments({
        documents: [{ path: 'sales.yml', content: exported().content }],
      });
      expect(imported.ok, JSON.stringify(imported.diagnostics)).toBe(true);
      expect(imported.files.some((file) => file.document['type'] === 'model')).toBe(true);
      expect(imported.files.some((file) => file.document['type'] === 'vq')).toBe(true);
    });
  });
});
