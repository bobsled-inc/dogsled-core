import { buildInMemorySourceEntryRegistry, SourceSpecSchema } from '@bobsled-inc/model-spec';
import { VqSpecSchema } from '@bobsled-inc/model-spec/project';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runVqCommand } from '../../../src/commands/vq.js';
import type { ApiResourceEntry } from '../../../src/runtime/source-materializer/load-specs.js';

beforeEach(() => {
  vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('runVqCommand', () => {
  it('passes params and session context through to query execution', async () => {
    const runQueryCommandImpl = vi.fn().mockResolvedValue({
      rows: [],
      receipts: [],
      totalMs: 1,
    });

    await runVqCommand({
      projectRoot: '/tmp/project',
      name: 'open-for-tenant',
      params: { status: 'open' },
      session: { tenant: 'acme', region: 'us-east' },
      loadVqsImpl: async () =>
        new Map([
          [
            'open-for-tenant',
            {
              name: 'open-for-tenant',
              sql: 'SELECT * FROM {github.issues}',
              parameters: [{ name: 'status', type: 'string' }],
            } as never,
          ],
        ]),
      loadApiResourceEntriesImpl: async () =>
        [
          {
            kind: 'api_resource',
            fqRef: 'sources.issues',
            integration: 'github',
            resource: 'issues',
            connection: 'github_prod',
            columns: [{ name: 'id', type: 'integer' }],
          },
        ] as never,
      runQueryCommandImpl,
    });

    expect(runQueryCommandImpl).toHaveBeenCalledWith(
      expect.objectContaining({
        sql: 'SELECT * FROM sources.issues',
        sourceFilterParams: {
          params: { status: 'open' },
          session: { tenant: 'acme', region: 'us-east' },
        },
      })
    );
  });
});

type SourceInput =
  | { name: string; integration: string; connection: string }
  | { name: string; connection: string; table: string };

/** The entries that `loadApiResourceEntries` returns for a project with these sources. */
function apiSources(...sources: SourceInput[]): ApiResourceEntry[] {
  const registry = buildInMemorySourceEntryRegistry(
    sources.map((source) =>
      SourceSpecSchema.parse({
        spec_version: '0.2',
        type: 'source',
        ...('table' in source
          ? { source_type: 'warehouse_table' }
          : { source_type: 'api_resource', resource: source.name }),
        schema: { columns: [{ name: 'id', type: 'INTEGER' }] },
        ...source,
      })
    )
  );
  if (!registry.ok) throw new Error(registry.error);
  return [...registry.entryRegistry.values()].filter(
    (entry): entry is ApiResourceEntry => entry.kind === 'api_resource'
  );
}

async function renderVq(
  sql: string,
  sources: ApiResourceEntry[],
  params: Record<string, string> = {}
): Promise<string> {
  const vq = VqSpecSchema.parse({
    spec_version: '0.2',
    type: 'vq',
    name: 'users_in_city',
    nlq: 'Which users live in a given city?',
    sql,
    parameters: Object.keys(params).map((name) => ({ name, type: 'string' })),
  });
  const result = await runVqCommand({
    projectRoot: '/tmp/project',
    name: vq.name,
    params,
    loadVqsImpl: async () => new Map([[vq.name, vq]]),
    loadApiResourceEntriesImpl: async () => sources,
    runQueryCommandImpl: vi.fn().mockResolvedValue({ rows: [], receipts: [], totalMs: 1 }),
  });
  return result.sql;
}

describe('runVqCommand source tokens', () => {
  const users = apiSources({
    name: 'users',
    integration: 'jsonplaceholder',
    connection: 'warehouse',
  });

  it('resolves {connection.source}, the form that dogsled model validate accepts', async () => {
    await expect(
      renderVq('SELECT id, name FROM {warehouse.users} WHERE city = {city}', users, {
        city: 'Gwenborough',
      })
    ).resolves.toBe("SELECT id, name FROM sources.users WHERE city = 'Gwenborough'");
    expect(process.emitWarning).not.toHaveBeenCalled();
  });

  it('still resolves an {integration.source} token from earlier releases, with a warning', async () => {
    await expect(renderVq('SELECT id FROM {jsonplaceholder.users}', users)).resolves.toBe(
      'SELECT id FROM sources.users'
    );
    expect(process.emitWarning).toHaveBeenCalledWith(
      'VQ "users_in_city" source token {jsonplaceholder.users} names an integration; use {warehouse.users}, as dogsled model validate requires.',
      { code: 'DOGSLED_VQ_INTEGRATION_SOURCE_TOKEN' }
    );
  });

  it('resolves sources that share a name to their runtime aliases', async () => {
    const sources = apiSources(
      { name: 'users', integration: 'jsonplaceholder', connection: 'crm' },
      { name: 'users', integration: 'jsonplaceholder', connection: 'warehouse' }
    );
    const crm = sources.find((entry) => entry.connection === 'crm')!;
    const warehouse = sources.find((entry) => entry.connection === 'warehouse')!;
    expect(crm.fqRef).toMatch(/^sources\.__dogsled_source_/);

    await expect(
      renderVq('SELECT * FROM {crm.users} JOIN {warehouse.users} USING (id)', sources)
    ).resolves.toBe(`SELECT * FROM ${crm.fqRef} JOIN ${warehouse.fqRef} USING (id)`);
  });

  it('rejects an integration token when another source shares the name', async () => {
    const sources = apiSources(
      { name: 'users', integration: 'jsonplaceholder', connection: 'warehouse' },
      { name: 'users', integration: 'jsonplaceholder', connection: 'crm' }
    );

    await expect(renderVq('SELECT id FROM {jsonplaceholder.users}', sources)).rejects.toMatchObject(
      {
        exitCode: 2,
        message:
          'VQ "users_in_city" source token {jsonplaceholder.users} names no API-backed source; did you mean {crm.users} or {warehouse.users}?',
      }
    );
  });

  it('rejects a token that names a warehouse table, even when it matches an integration', async () => {
    const sources = apiSources(
      { name: 'users', connection: 'crm', table: 'PUBLIC.USERS' },
      { name: 'users', integration: 'crm', connection: 'warehouse' }
    );

    await expect(renderVq('SELECT id FROM {crm.users}', sources)).rejects.toMatchObject({
      exitCode: 2,
      message:
        'VQ "users_in_city" source token {crm.users} names no API-backed source; did you mean {warehouse.users}?',
    });
  });

  it('rejects a token that names neither the connection nor the integration', async () => {
    await expect(renderVq('SELECT id FROM {shop.users}', users)).rejects.toMatchObject({
      exitCode: 2,
      message:
        'VQ "users_in_city" source token {shop.users} names no API-backed source; did you mean {warehouse.users}?',
    });
  });

  it('rejects a token for a source that does not exist', async () => {
    await expect(renderVq('SELECT id FROM {warehouse.orders}', users)).rejects.toMatchObject({
      exitCode: 2,
      message:
        'VQ "users_in_city" contains unknown source token {warehouse.orders}; no API-backed source named "orders" exists.',
    });
  });
});
