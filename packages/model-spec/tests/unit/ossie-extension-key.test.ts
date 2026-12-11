import { describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';

import {
  exportOssieDocument,
  importOssieDocuments,
  validateOssieExtensionKey,
  type ConversionResult,
} from '../../src/interchange/index.js';

const source = {
  spec_version: '0.2',
  type: 'source',
  source_type: 'warehouse_table',
  name: 'raw_orders',
  description: 'Raw orders',
  connection: 'warehouse',
  table: 'ANALYTICS.RAW.RAW_ORDERS',
  schema: {
    columns: [
      { name: 'order_id', type: 'BIGINT', primary_key: true },
      { name: 'amount', type: 'DECIMAL(18,2)' },
      { name: 'status', type: 'VARCHAR' },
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
  where: "raw_orders.status = 'complete'",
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
  description: 'Completed revenue',
  model: 'completed_orders',
  expression: 'SUM({completed_orders.amount})',
  datatype: 'Decimal',
  tags: ['finance'],
  semantic_expression: {
    dialects: [
      { dialect: 'ANSI_SQL', expression: 'SUM(completed_orders.amount)' },
      { dialect: 'BIGQUERY', expression: 'SUM(completed_orders.amount)' },
    ],
  },
};
const relationship = {
  spec_version: '0.2',
  type: 'relationship',
  name: 'completed_to_raw',
  description: 'Completed order to raw order',
  left_model: 'completed_orders',
  right_model: 'warehouse.raw_orders',
  join_columns: [{ left: 'order_id', right: 'order_id' }],
  join_type: 'left',
  relationship_type: 'one_to_one',
  tags: ['sales'],
};
const verifiedQuery = {
  spec_version: '0.2',
  type: 'vq',
  name: 'completed_revenue_total',
  nlq: 'What is the completed revenue?',
  sql: 'SELECT SUM(amount) FROM {completed_orders}',
};
const addresses = {
  'warehouse.raw_orders': 'ANALYTICS.RAW.RAW_ORDERS',
  completed_orders: 'ANALYTICS.MART.COMPLETED_ORDERS',
};

interface NativeProject {
  sources: unknown[];
  models: unknown[];
  metrics: unknown[];
  relationships: unknown[];
  verifiedQueries: unknown[];
}
const project: NativeProject = {
  sources: [source],
  models: [model],
  metrics: [metric],
  relationships: [relationship],
  verifiedQueries: [verifiedQuery],
};

function exported(native: NativeProject, extensionKey?: string): ConversionResult {
  return exportOssieDocument({
    project: { ...native, addresses },
    semanticModelName: 'sales',
    selection: { all: true },
    ...(extensionKey === undefined ? {} : { extensionKey }),
  });
}

function imported(content: string, extensionKey?: string): ConversionResult {
  return importOssieDocuments({
    documents: [{ path: 'sales.yml', content }],
    ...(extensionKey === undefined ? {} : { options: { extensionKey } }),
  });
}

function nativeFiles(result: ConversionResult): NativeProject {
  const of = (type: string) =>
    result.files.map((file) => file.document).filter((document) => document['type'] === type);
  return {
    sources: of('source'),
    models: of('model'),
    metrics: of('metric'),
    relationships: of('relationship'),
    verifiedQueries: of('vq'),
  };
}

function named(documents: unknown[], name: string): Record<string, unknown> {
  const found = documents.find((document) => (document as { name?: string }).name === name);
  if (!found) throw new Error(`No native file named ${name}`);
  return found as Record<string, unknown>;
}

function errorCodes(result: ConversionResult): string[] {
  return result.diagnostics
    .filter((entry) => entry.severity === 'error')
    .map((entry) => entry.code);
}

/** One 0.1.1 document with a single source dataset whose first field carries `extensions`. */
function documentWithFieldExtensions(
  extensions: Array<{ vendor_name: string; data: string }>,
  datasetExtensions: Array<{ vendor_name: string; data: string }> = [
    {
      vendor_name: 'COMMON',
      data: JSON.stringify({
        BOBSLED: {
          extension_version: '2',
          kind: 'source',
          source_type: 'warehouse_table',
          connection: 'warehouse',
        },
      }),
    },
  ]
): string {
  return stringify({
    version: '0.1.1',
    semantic_model: [
      {
        name: 'sales',
        datasets: [
          {
            name: 'raw_orders',
            source: 'ANALYTICS.RAW.RAW_ORDERS',
            fields: [
              {
                name: 'order_id',
                expression: { dialects: [{ dialect: 'ANSI_SQL', expression: 'order_id' }] },
                custom_extensions: extensions,
              },
            ],
            custom_extensions: datasetExtensions,
          },
        ],
      },
    ],
  });
}

function firstColumn(result: ConversionResult): Record<string, unknown> {
  const schema = named(nativeFiles(result).sources, 'raw_orders')['schema'] as {
    columns: Record<string, unknown>[];
  };
  return schema.columns[0]!;
}

function fieldForeignExtensions(result: ConversionResult): unknown {
  const interchange = named(nativeFiles(result).sources, 'raw_orders')['interchange'] as
    { ossie?: { fields?: Array<{ field: string; custom_extensions: unknown }> } } | undefined;
  return interchange?.ossie?.fields?.find((entry) => entry.field === 'order_id')?.custom_extensions;
}

describe('Ossie 0.1.1 round trip', () => {
  it.each([
    ['the default key', undefined],
    ['a custom key', 'ACME_DATA'],
  ])('restores the native project with %s', (_label, extensionKey) => {
    const first = exported(project, extensionKey);
    expect(errorCodes(first)).toEqual([]);

    const back = imported(first.files[0]!.content, extensionKey);
    expect(errorCodes(back)).toEqual([]);
    expect(back.ready).toBe(true);
    const native = nativeFiles(back);

    expect(named(native.sources, 'raw_orders')).toMatchObject({
      source_type: 'warehouse_table',
      connection: 'warehouse',
      table: 'ANALYTICS.RAW.RAW_ORDERS',
      schema: {
        columns: [
          { name: 'order_id', type: 'BIGINT', primary_key: true },
          { name: 'amount', type: 'DECIMAL(18,2)' },
          { name: 'status', type: 'VARCHAR' },
        ],
      },
    });
    expect(named(native.models, 'completed_orders')).toMatchObject({
      grain: ['order_id'],
      source: { ref: 'warehouse.raw_orders' },
      where: "raw_orders.status = 'complete'",
      materialization: { type: 'table' },
      columns: [
        { name: 'order_id', type: 'BIGINT', expr: 'raw_orders.order_id', primary_key: true },
        { name: 'amount', type: 'DECIMAL(18,2)', expr: 'raw_orders.amount' },
      ],
    });
    expect(named(native.metrics, 'completed_revenue')).toMatchObject({
      model: 'completed_orders',
      expression: 'SUM({completed_orders.amount})',
      datatype: 'Decimal',
      tags: ['finance'],
      semantic_expression: metric.semantic_expression,
    });
    expect(named(native.relationships, 'completed_to_raw')).toMatchObject({
      left_model: 'completed_orders',
      right_model: 'warehouse.raw_orders',
      join_type: 'left',
      relationship_type: 'one_to_one',
      description: 'Completed order to raw order',
      tags: ['sales'],
    });
    expect(named(native.verifiedQueries, 'completed_revenue_total')).toEqual(verifiedQuery);

    // A second export of the imported files gives the same document, so nothing drifts.
    const second = exported(native, extensionKey);
    expect(errorCodes(second)).toEqual([]);
    expect(parse(second.files[0]!.content)).toEqual(parse(first.files[0]!.content));
  });

  it('writes no vendor name other than COMMON for Dogsled metadata', () => {
    const document = exported(project, 'ACME_DATA').files[0]!.content;
    expect(document).not.toMatch(/DOGSLED|BOBSLED/);
    const vendors = [...document.matchAll(/vendor_name: (\S+)/g)].map((match) => match[1]);
    expect(new Set(vendors)).toEqual(new Set(['COMMON']));
  });
});

describe('which COMMON entries an import reads', () => {
  it('reads a BOBSLED file into a project that has its own key', () => {
    const back = imported(exported(project).files[0]!.content, 'ACME_DATA');
    expect(back.ready).toBe(true);
    expect(named(nativeFiles(back).models, 'completed_orders')).toMatchObject({
      where: "raw_orders.status = 'complete'",
    });
  });

  it.each([
    ['no key of its own', undefined],
    ['another key', 'OTHER_KEY'],
  ])(
    'imports a file written under ACME_DATA as a plain model for a caller with %s',
    (_label, extensionKey) => {
      const first = exported(project, 'ACME_DATA');
      const back = imported(first.files[0]!.content, extensionKey);
      expect(back.ok).toBe(true);
      const native = nativeFiles(back);

      // Without the build settings a derived model is only a table, and types are unknown.
      expect(native.models).toEqual([]);
      const plain = named(native.sources, 'completed_orders');
      expect(plain['where']).toBeUndefined();
      expect(errorCodes(back)).toContain('physical_type_required');
      expect(back.ready).toBe(false);
      expect(native.verifiedQueries).toEqual([]);

      // The other caller's entry is kept as it was, for a later export.
      const exportedDataset = (
        parse(first.files[0]!.content) as {
          semantic_model: Array<{
            datasets: Array<{ name: string; custom_extensions: unknown[] }>;
          }>;
        }
      ).semantic_model[0]!.datasets.find((dataset) => dataset.name === 'completed_orders')!;
      expect(
        (plain['interchange'] as { ossie: { custom_extensions: unknown[] } }).ossie
          .custom_extensions
      ).toEqual(exportedDataset.custom_extensions);
    }
  );

  it('reads the caller key and keeps the BOBSLED entry when one object has both', () => {
    const bobsled = { vendor_name: 'COMMON', data: '{"BOBSLED":{"sql_type":"VARCHAR"}}' };
    const back = imported(
      documentWithFieldExtensions([
        bobsled,
        { vendor_name: 'COMMON', data: '{"ACME_DATA":{"sql_type":"BIGINT"}}' },
      ]),
      'ACME_DATA'
    );
    expect(errorCodes(back)).toEqual([]);
    expect(firstColumn(back)['type']).toBe('BIGINT');
    expect(fieldForeignExtensions(back)).toEqual([bobsled]);
    expect(
      back.diagnostics.filter((entry) => entry.code === 'extension_key_not_read')
    ).toMatchObject([
      { severity: 'warning', path: 'sales.yml#datasets.raw_orders.fields.order_id' },
    ]);
  });

  it.each([
    ['two keys', '{"BOBSLED":{"sql_type":"BIGINT"},"OTHER":{}}'],
    ['an array', '[{"BOBSLED":{"sql_type":"BIGINT"}}]'],
    ['text that is not JSON', 'BOBSLED sql_type BIGINT'],
    ['a JSON string', '"BOBSLED"'],
    ['an empty object', '{}'],
  ])('keeps a COMMON entry whose data is %s as foreign data', (_label, data) => {
    const entry = { vendor_name: 'COMMON', data };
    const back = imported(documentWithFieldExtensions([entry]));
    expect(back.ok).toBe(true);
    expect(firstColumn(back)['type']).toBeUndefined();
    expect(fieldForeignExtensions(back)).toEqual([entry]);
  });

  it('keeps an entry of another allowed vendor even when its data looks like ours', () => {
    const entry = { vendor_name: 'SNOWFLAKE', data: '{"BOBSLED":{"sql_type":"BIGINT"}}' };
    const back = imported(documentWithFieldExtensions([entry]));
    expect(firstColumn(back)['type']).toBeUndefined();
    expect(fieldForeignExtensions(back)).toEqual([entry]);
  });

  it.each([
    ['a value that is not an object', '{"BOBSLED":5}'],
    ['a property Dogsled does not know', '{"BOBSLED":{"sql_type":"BIGINT","surprise":true}}'],
  ])('fails the import when a readable key holds %s', (_label, data) => {
    const back = imported(documentWithFieldExtensions([{ vendor_name: 'COMMON', data }]));
    expect(back.ok).toBe(false);
    expect(back.files).toEqual([]);
    expect(back.diagnostics.filter((entry) => entry.severity === 'error')).toMatchObject([
      {
        code: 'invalid_dogsled_extension',
        objectReference: { dataset: 'raw_orders', field: 'order_id' },
      },
    ]);
  });

  it('fails the import when one object has two entries under the same readable key', () => {
    const back = imported(
      documentWithFieldExtensions([
        { vendor_name: 'COMMON', data: '{"BOBSLED":{"sql_type":"BIGINT"}}' },
        { vendor_name: 'COMMON', data: '{"BOBSLED":{"sql_type":"VARCHAR"}}' },
      ])
    );
    expect(back.ok).toBe(false);
    expect(back.files).toEqual([]);
    expect(errorCodes(back)).toEqual(['invalid_dogsled_extension']);
  });

  it('fails the import when the entries the caller does not read are duplicates', () => {
    const back = imported(
      documentWithFieldExtensions([
        { vendor_name: 'COMMON', data: '{"ACME_DATA":{"sql_type":"BIGINT"}}' },
        { vendor_name: 'COMMON', data: '{"BOBSLED":{"sql_type":"BIGINT"}}' },
        { vendor_name: 'COMMON', data: '{"BOBSLED":{"sql_type":"VARCHAR"}}' },
      ]),
      'ACME_DATA'
    );
    expect(back.ok).toBe(false);
    expect(back.files).toEqual([]);
    expect(errorCodes(back)).toEqual(['invalid_ossie_document']);
    expect(back.diagnostics[0]?.message).toContain('2 Dogsled extensions under BOBSLED');
  });

  it('keeps a foreign COMMON entry next to ours across import and export', () => {
    const foreign = { vendor_name: 'COMMON', data: '{"OTHER_TOOL":{"owner":"finance"}}' };
    const back = imported(
      documentWithFieldExtensions([
        foreign,
        { vendor_name: 'COMMON', data: '{"BOBSLED":{"sql_type":"BIGINT"}}' },
      ])
    );
    expect(errorCodes(back)).toEqual([]);
    expect(firstColumn(back)['type']).toBe('BIGINT');

    const again = exportOssieDocument({
      project: {
        ...nativeFiles(back),
        addresses: { 'warehouse.raw_orders': 'ANALYTICS.RAW.RAW_ORDERS' },
      },
      semanticModelName: 'sales',
      selection: { all: true },
    });
    expect(errorCodes(again)).toEqual([]);
    const field = (
      parse(again.files[0]!.content) as {
        semantic_model: Array<{
          datasets: Array<{ fields: Array<{ custom_extensions: unknown[] }> }>;
        }>;
      }
    ).semantic_model[0]!.datasets[0]!.fields[0]!;
    expect(field.custom_extensions).toEqual([
      foreign,
      { vendor_name: 'COMMON', data: '{"BOBSLED":{"sql_type":"BIGINT"}}' },
    ]);
  });
});

describe('extension key rules', () => {
  it.each([
    ['lowercase', 'acme_data'],
    ['a leading digit', '1ACME'],
    ['a hyphen', 'ACME-DATA'],
    ['65 characters', 'A'.repeat(65)],
    ['an empty string', ''],
    ['a value that is not a string', 7],
  ])('refuses %s', (_label, value) => {
    expect(validateOssieExtensionKey(value)?.code).toBe('invalid_extension_key');
  });

  it.each([
    ['a short key', 'A'],
    ['letters, digits and underscores', 'ACME_DATA_2'],
    ['64 characters', 'A'.repeat(64)],
    ['a name that Ossie lists as a vendor', 'SNOWFLAKE'],
  ])('allows %s', (_label, value) => {
    expect(validateOssieExtensionKey(value)).toBeUndefined();
  });

  it('refuses an import with an invalid key and returns no files', () => {
    const back = imported(exported(project).files[0]!.content, 'acme');
    expect(back.ok).toBe(false);
    expect(back.files).toEqual([]);
    expect(errorCodes(back)).toEqual(['invalid_extension_key']);
  });
});
