import { describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import {
  exportOssieDocument,
  exportOssieDocuments,
  importOssieDocuments,
} from '../../src/interchange/index.js';

const source = {
  spec_version: '0.2',
  type: 'source',
  source_type: 'warehouse_table',
  name: 'orders',
  connection: 'warehouse',
  table: 'PUBLIC.ORDERS',
  schema: { columns: [{ name: 'id', type: 'INTEGER' }] },
};
const query = {
  spec_version: '0.2',
  type: 'vq',
  name: 'orders_by_id',
  description: 'Find an order',
  nlq: 'Which order has this ID?',
  sql: 'SELECT * FROM {warehouse.orders} WHERE id = :id',
  connection: 'warehouse',
  tags: ['orders'],
  parameters: [
    { name: 'id', type: 'integer', required: true, default: 1, description: 'Order ID' },
  ],
};
function exported(queries: unknown[] = [query], options = {}) {
  return exportOssieDocument({
    project: {
      sources: [source],
      models: [],
      metrics: [],
      relationships: [],
      verifiedQueries: queries,
      addresses: {},
    },
    semanticModelName: 'sales',
    selection: { all: true },
    ...options,
  });
}
function imported(data: unknown, vendor = 'BOBSLED') {
  const baseDoc = exported([]).files[0]!.document as {
    version: string;
    semantic_model: Array<Record<string, unknown>>;
  };
  const extensionEntry =
    vendor === 'BOBSLED'
      ? { vendor_name: 'COMMON', data: JSON.stringify({ BOBSLED: data }) }
      : { vendor_name: vendor, data: typeof data === 'string' ? data : JSON.stringify(data) };
  return importOssieDocuments({
    documents: [
      {
        path: 'queries.yml',
        content: stringify({
          ...baseDoc,
          semantic_model: [
            {
              ...baseDoc.semantic_model[0],
              custom_extensions: [extensionEntry],
            },
          ],
        }),
      },
    ],
  });
}
function queries(result: ReturnType<typeof importOssieDocuments>) {
  return result.files.filter((file) => file.document['type'] === 'vq');
}

describe('OSI verified queries', () => {
  it('exports native query data and restores it as a native file', () => {
    const result = exported();
    expect(result.ok).toBe(true);
    const semanticModelEntry = (
      result.files[0]!.document['semantic_model'] as Array<{
        custom_extensions: Array<{ vendor_name: string; data: string }>;
      }>
    )[0]!;
    const extension = semanticModelEntry.custom_extensions[0]!;
    expect(extension.vendor_name).toBe('COMMON');
    expect(JSON.parse(extension.data)).toEqual({
      BOBSLED: {
        extension_version: '2',
        verified_queries: [query],
      },
    });
    const restored = importOssieDocuments({ documents: result.files });
    expect(restored.ready).toBe(true);
    expect(queries(restored)).toHaveLength(1);
    expect(queries(restored)[0]!.path).toMatch(/^verified_queries\/[a-f0-9]+\.yml$/);
    expect(queries(restored)[0]!.document).toEqual(query);
  });

  it('includes queries through the compatibility export API', () => {
    const result = exportOssieDocuments([
      { path: 'source.yml', document: source },
      { path: 'vq.yml', document: query },
    ]);
    expect(queries(importOssieDocuments({ documents: result.files }))).toHaveLength(1);
  });

  it('omits partly selected queries and reports why', () => {
    const result = exported(
      [{ ...query, sql: 'SELECT * FROM {warehouse.orders} JOIN {customers} USING (id)' }],
      {
        selection: { selectors: [{ kind: 'source', connection: 'warehouse', name: 'orders' }] },
      }
    );
    expect(result.files[0]!.document).not.toHaveProperty('custom_extensions');
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'export_object_partially_selected' })
    );
  });

  it('includes queries without tokens only when exporting all', () => {
    const standalone = { ...query, sql: 'SELECT 1' };
    expect(exported([standalone]).files[0]!.document).toHaveProperty([
      'semantic_model',
      0,
      'custom_extensions',
    ]);
    expect(
      exported([standalone], {
        selection: { selectors: [{ kind: 'source', connection: 'warehouse', name: 'orders' }] },
      }).files[0]!.document
    ).not.toHaveProperty(['semantic_model', 0, 'custom_extensions']);
  });

  describe('parameter tokens', () => {
    const parameterized = {
      ...query,
      name: 'order_by_id',
      sql: 'SELECT * FROM {warehouse.orders} WHERE id = {id}',
    };
    const onlyOrders = {
      selection: { selectors: [{ kind: 'source', connection: 'warehouse', name: 'orders' }] },
    };

    it.each([
      ['all datasets', {}],
      ['the referenced source', onlyOrders],
    ])('exports a query that uses a parameter when exporting %s', (_label, options) => {
      const result = exported([parameterized], options);
      expect(result.files[0]!.document).toHaveProperty(['semantic_model', 0, 'custom_extensions']);
      expect(result.diagnostics).not.toContainEqual(
        expect.objectContaining({ code: 'export_object_partially_selected' })
      );
    });

    it('imports the query as a complete draft', () => {
      const result = imported({ extension_version: '2', verified_queries: [parameterized] });
      expect(result.ready).toBe(true);
      expect(result.diagnostics).not.toContainEqual(
        expect.objectContaining({ code: 'native_incomplete' })
      );
      expect(queries(result)).toHaveLength(1);
      expect(queries(result)[0]!.document).toEqual(parameterized);
    });

    it('restores the query unchanged after a round trip', () => {
      const restored = importOssieDocuments({ documents: exported([parameterized]).files });
      expect(restored.ready).toBe(true);
      expect(queries(restored)).toHaveLength(1);
      expect(queries(restored)[0]!.document).toEqual(parameterized);
    });

    it('keeps a parameter that has the name of a dataset', () => {
      // Without a DOGSLED connection, import knows the `country` dataset by its bare name.
      const dataset = (name: string, connection?: string) => ({
        name,
        source: `PUBLIC.${name.toUpperCase()}`,
        fields: [
          {
            name: 'id',
            expression: { dialects: [{ dialect: 'ANSI_SQL', expression: 'id' }] },
            custom_extensions: [
              {
                vendor_name: 'COMMON',
                data: JSON.stringify({ BOBSLED: { sql_type: 'INTEGER' } }),
              },
            ],
          },
        ],
        custom_extensions: [
          {
            vendor_name: 'COMMON',
            data: JSON.stringify({
              BOBSLED: {
                extension_version: '2',
                kind: 'source',
                source_type: 'warehouse_table',
                ...(connection ? { connection } : {}),
              },
            }),
          },
        ],
      });
      const inCountry = {
        ...parameterized,
        sql: 'SELECT * FROM {warehouse.orders} WHERE country = {country}',
        parameters: [{ name: 'country', type: 'string', required: true }],
      };
      const result = importOssieDocuments({
        documents: [
          {
            path: 'sales.yml',
            content: stringify({
              version: '0.1.1',
              semantic_model: [
                {
                  name: 'sales',
                  datasets: [dataset('orders', 'warehouse'), dataset('country')],
                  custom_extensions: [
                    {
                      vendor_name: 'COMMON',
                      data: JSON.stringify({
                        BOBSLED: { extension_version: '2', verified_queries: [inCountry] },
                      }),
                    },
                  ],
                },
              ],
            }),
          },
        ],
        context: { connections: { defaultConnection: 'warehouse' } },
      });
      expect(result.ready).toBe(true);
      expect(queries(result)).toHaveLength(1);
      expect(queries(result)[0]!.document).toMatchObject({ sql: inCountry.sql });
    });

    it('includes a query whose only tokens are parameters only when exporting all', () => {
      const standalone = { ...parameterized, sql: 'SELECT {id} AS id' };
      expect(exported([standalone]).files[0]!.document).toHaveProperty([
        'semantic_model',
        0,
        'custom_extensions',
      ]);
      expect(exported([standalone], onlyOrders).files[0]!.document).not.toHaveProperty([
        'semantic_model',
        0,
        'custom_extensions',
      ]);
    });
  });

  it('rejects duplicate native queries', () => {
    expect(exported([query, query]).ok).toBe(false);
  });

  it.each([
    'not JSON',
    { extension_version: '99', verified_queries: [query] },
    { extension_version: '2', verified_queries: [{ ...query, sql: 4 }] },
    { extension_version: '2', verified_queries: [{ ...query, name: '../escape' }] },
    { extension_version: '2', verified_queries: [query, query] },
    { extension_version: '2', verified_queries: [query], unknown: true },
  ])('rejects invalid owned extensions without returning partial files: %j', (data) => {
    const result = imported(data);
    expect(result.ok).toBe(false);
    expect(result.files).toEqual([]);
  });

  it('does not interpret foreign query extensions', () => {
    const result = imported({ extension_version: '2', verified_queries: [query] }, 'DBT');
    expect(result.ok).toBe(true);
    expect(queries(result)).toEqual([]);
  });

  it('rejects duplicate query identities across input documents', () => {
    const first = exported().files[0]!;
    const second = exported([{ ...query, sql: 'SELECT 1' }]).files[0]!;
    const secondDoc = second.document as {
      version: string;
      semantic_model: Array<Record<string, unknown>>;
    };
    const document = {
      ...secondDoc,
      semantic_model: [
        {
          ...secondDoc.semantic_model[0],
          datasets: [{ name: 'other', source: 'PUBLIC.OTHER' }],
        },
      ],
    };
    const result = importOssieDocuments({
      documents: [first, { path: 'other.yml', content: stringify(document) }],
    });
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'duplicate_identity',
        message: 'Duplicate verified query orders_by_id.',
      })
    );
  });

  it('rebinds query source references through dataset bindings', () => {
    const result = exported();
    const restored = importOssieDocuments({
      documents: result.files,
      context: {
        connections: {
          datasetBindings: [
            { documentPath: result.files[0]!.path, dataset: 'orders', connection: 'target' },
          ],
        },
      },
    });
    expect(queries(restored)[0]!.document).toMatchObject({
      sql: 'SELECT * FROM {target.orders} WHERE id = :id',
      connection: 'target',
    });
  });

  it('gives dataset bindings priority over connection aliases for the query connection', () => {
    const result = exported();
    const restored = importOssieDocuments({
      documents: result.files,
      context: {
        connections: {
          connectionAliases: { warehouse: 'alias' },
          datasetBindings: [
            { documentPath: result.files[0]!.path, dataset: 'orders', connection: 'bound' },
          ],
        },
      },
    });
    expect(restored.ready).toBe(true);
    expect(queries(restored)[0]!.document).toMatchObject({
      connection: 'bound',
      sql: 'SELECT * FROM {bound.orders} WHERE id = :id',
    });
  });

  it('reports missing query references as an incomplete draft', () => {
    const result = imported({
      extension_version: '2',
      verified_queries: [{ ...query, sql: 'SELECT * FROM {missing}' }],
    });
    expect(result.ok).toBe(true);
    expect(result.ready).toBe(false);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'native_incomplete',
        path: 'queries.yml#verified_queries.orders_by_id',
      })
    );
  });

  it('rebinds source tokens and connection while preserving SQL literals and comments', () => {
    const result = exported([
      {
        ...query,
        sql: "SELECT '{warehouse.orders}' FROM {warehouse.orders} -- {warehouse.orders}",
      },
    ]);
    const restored = importOssieDocuments({
      documents: result.files,
      context: { connections: { connectionAliases: { warehouse: 'target' } } },
    });
    expect(queries(restored)[0]!.document).toMatchObject({
      connection: 'target',
      sql: "SELECT '{warehouse.orders}' FROM {target.orders} -- {warehouse.orders}",
    });
  });
});
