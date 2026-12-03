import { createAgenticHost } from '../../../src/agentic.js';
import { loadProject } from '@bobsled-inc/model-spec/project';
import { CustomRunnerRegistry } from '@bobsled-inc/connections';
import { mkdtemp, rm, writeFile, stat } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ query: vi.fn(), close: vi.fn(), resolveRunner: vi.fn() }));
vi.mock('@bobsled-inc/connections', async (original) => ({
  ...(await original<typeof import('@bobsled-inc/connections')>()),
  interpolateSecrets: vi.fn().mockResolvedValue({}),
  resolveRunner: mocks.resolveRunner,
}));
vi.mock('@bobsled-inc/model-spec/project', () => ({
  loadProject: vi.fn().mockResolvedValue({ sourceEntries: new Map(), models: [] }),
  selectIntegrationContexts: vi.fn().mockReturnValue([
    {
      integration: { handle: 'local', integration: {} },
      dialect: 'duckdb',
      registry: new Map(),
      modelReg: new Map([
        ['prepared', '"main"."prepared"'],
        ['companies', '"main"."companies"'],
      ]),
    },
  ]),
  buildSecretResolver: vi.fn().mockResolvedValue({}),
}));
vi.mock('../../../src/runner/config/loader.js', () => ({
  findDogsledConfig: vi.fn().mockReturnValue(null),
  findDogsledProject: vi.fn().mockReturnValue(null),
}));
import { createCliAgenticHost } from '../../../src/runtime/cli-agentic-host.js';
import { incrementalSelect, retryKeyPredicate } from '../../../src/runtime/agentic-host.js';
import { normalizeAgenticInputValue } from '../../../src/runtime/agentic-input.js';
import type { AgenticProbeContext } from '@bobsled-inc/model-spec/agentic';

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'dogsled-prepare-'));
  await writeFile(path.join(directory, 'executor.mjs'), 'export async function executeAgent() {}');
  mocks.query.mockReset().mockResolvedValue([{ pair_id: 'p1' }]);
  mocks.close.mockReset().mockResolvedValue(undefined);
  mocks.resolveRunner.mockReset().mockResolvedValue({ query: mocks.query, close: mocks.close });
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});
function context(overrides: Partial<AgenticProbeContext> = {}): AgenticProbeContext {
  return {
    resolved: {
      steps: [{ input_columns: [{ name: 'pair_id', type: 'string', nullable: false }] }],
    },
    integration: 'local',
    target: 'out',
    inputRef: 'prepared',
    signal: new AbortController().signal,
    maxRows: 2,
    maxBytes: 100,
    ...overrides,
  } as AgenticProbeContext;
}
async function host() {
  return createCliAgenticHost({
    cwd: directory,
    executorPath: './executor.mjs',
    tokensPerAssignment: 4096,
  });
}
describe('bounded agent input preparation', () => {
  it('uses the supplied project, executor, credentials, and SQL runners without loading files', async () => {
    const project = await loadProject(directory);
    vi.mocked(loadProject).mockClear();
    const customRunners = new CustomRunnerRegistry();
    const secretResolver = { resolve: vi.fn(async () => 'test-only') };
    const executeAgent = vi.fn();
    const tokenProvider = vi.fn();
    const instance = createAgenticHost({
      project,
      executeAgent,
      secretResolver,
      platform: {},
      tokensPerAssignment: 1024,
      concurrency: 3,
      runnerOptions: { customRunners, tokenProvider },
    });
    expect(instance.executeAgent).toBe(executeAgent);
    expect(instance.concurrency).toBe(3);
    expect(await instance.prepare(context())).toEqual([{ pair_id: 'p1' }]);
    expect(loadProject).not.toHaveBeenCalled();
    expect(mocks.resolveRunner).toHaveBeenCalledWith(
      {},
      { customRunners, tokenProvider, secretResolver }
    );
  });
  it('reads only declared columns from the resolved relation and closes the runner', async () => {
    expect(await (await host()).prepare(context())).toEqual([{ pair_id: 'p1' }]);
    expect(mocks.query).toHaveBeenCalledWith(
      'SELECT "pair_id" FROM "main"."prepared" LIMIT 3',
      undefined,
      { signal: expect.any(AbortSignal) }
    );
    expect(mocks.close).toHaveBeenCalledOnce();
  });
  it('uses the current root input columns and ephemeral SQL for later steps', async () => {
    mocks.query.mockResolvedValue([{ company_id: 'c1' }]);
    const input = context({
      inputRef: 'companies',
      inputColumns: [{ name: 'company_id', type: 'string', nullable: false }],
      inputSql: 'SELECT company_id FROM raw.companies',
    });
    expect(await (await host()).prepare(input)).toEqual([{ company_id: 'c1' }]);
    expect(mocks.query).toHaveBeenCalledWith(
      'SELECT "company_id" FROM (SELECT company_id FROM raw.companies) AS "agent_input" LIMIT 3',
      undefined,
      { signal: expect.any(AbortSignal) }
    );
  });
  it('filters incremental input before applying the row limit', async () => {
    await (
      await host()
    ).prepare(context({ incremental: { cursor_field: 'updated_at', after: 42 } }));
    expect(mocks.query).toHaveBeenCalledWith(
      'SELECT "pair_id" FROM "main"."prepared" WHERE "updated_at" > 42 LIMIT 3',
      undefined,
      { signal: expect.any(AbortSignal) }
    );
  });
  it('also reads the rows of keys an earlier run left to retry, in a branch of their own', async () => {
    await (
      await host()
    ).prepare(
      context({
        incremental: {
          cursor_field: 'updated_at',
          after: 42,
          batch: true,
          retry_keys: [{ pair_id: "o'brien" }, { pair_id: 'p7' }],
        },
      })
    );
    expect(mocks.query).toHaveBeenCalledWith(
      `SELECT "pair_id" FROM (SELECT "pair_id" FROM "main"."prepared" WHERE "updated_at" > 42 UNION ALL SELECT "pair_id" FROM "main"."prepared" WHERE "updated_at" <= 42 AND (("pair_id" = 'o''brien') OR ("pair_id" = 'p7'))) AS "agent_retry" ORDER BY "updated_at" LIMIT 3`,
      undefined,
      { signal: expect.any(AbortSignal) }
    );
  });
  it.each([
    [
      'duckdb',
      `("pair_id" = 'o''brien' AND "region" = 7 AND "active" = TRUE) OR ("pair_id" = 'p\\2' AND "region" = 1.5 AND "active" = FALSE)`,
    ],
    [
      'postgres',
      `("pair_id" = E'o''brien' AND "region" = 7 AND "active" = TRUE) OR ("pair_id" = E'p\\\\2' AND "region" = 1.5 AND "active" = FALSE)`,
    ],
    [
      'snowflake',
      `("PAIR_ID" = 'o''brien' AND "REGION" = 7 AND "ACTIVE" = TRUE) OR ("PAIR_ID" = 'p\\\\2' AND "REGION" = 1.5 AND "ACTIVE" = FALSE)`,
    ],
    [
      'bigquery',
      "(`pair_id` = 'o\\'brien' AND `region` = 7 AND `active` = TRUE) OR (`pair_id` = 'p\\\\2' AND `region` = 1.5 AND `active` = FALSE)",
    ],
    [
      'databricks',
      "(`pair_id` = 'o\\'brien' AND `region` = 7 AND `active` = TRUE) OR (`pair_id` = 'p\\\\2' AND `region` = 1.5 AND `active` = FALSE)",
    ],
  ] as const)('quotes retry keys for %s', (dialect, expected) => {
    const keys = [
      { pair_id: "o'brien", region: 7, active: true },
      { pair_id: 'p\\2', region: 1.5, active: false },
    ];
    expect(retryKeyPredicate(keys, dialect)).toBe(expected);
  });
  it('does not carry date keys from Postgres, whose driver shifts them east of UTC', async () => {
    const { selectIntegrationContexts } = await import('@bobsled-inc/model-spec/project');
    const contexts = vi.mocked(selectIntegrationContexts);
    const original = contexts.getMockImplementation();
    contexts.mockReturnValue([
      { integration: { handle: 'pg', integration: {} }, dialect: 'postgres' },
      { integration: { handle: 'local', integration: {} }, dialect: 'duckdb' },
    ] as never);
    const previous = process.env['TZ'];
    process.env['TZ'] = 'Europe/Athens';
    try {
      const created = await host();
      expect(created.incrementalRetryKeyTypes!('pg')).not.toContain('date');
      expect(created.incrementalRetryKeyTypes!('local')).toContain('date');
      // Why: the driver's local-midnight Date for 2026-01-02 reads as the day before in UTC.
      expect(normalizeAgenticInputValue(new Date(2026, 0, 2), 'date')).toBe('2026-01-01');
    } finally {
      if (previous === undefined) delete process.env['TZ'];
      else process.env['TZ'] = previous;
      if (original) contexts.mockImplementation(original);
    }
  });
  it('keeps the statement for 1,000 keys of three columns well under 1 MB', () => {
    const keys = Array.from({ length: 1000 }, (_, index) => ({
      tenant: `tenant-${index % 7}`,
      pair_id: `pair-${String(index).padStart(6, '0')}-${'x'.repeat(40)}`,
      version: index,
    }));
    for (const dialect of ['duckdb', 'postgres', 'snowflake', 'bigquery', 'databricks'] as const) {
      const sql = incrementalSelect({
        columns: ['"tenant"', '"pair_id"', '"version"', '"updated_at"'],
        from: '"main"."prepared"',
        cursor: '"updated_at"',
        after: 42,
        retryKeys: keys,
        ordered: true,
        limit: 10_001,
        dialect,
      });
      expect(Buffer.byteLength(sql)).toBeLessThan(200_000);
    }
  });
  it('reads incremental batches in cursor order and returns one row past the limit', async () => {
    mocks.query.mockResolvedValue([{ pair_id: '1' }, { pair_id: '2' }, { pair_id: '3' }]);
    const rows = await (
      await host()
    ).prepare(context({ incremental: { cursor_field: 'updated_at', after: 42, batch: true } }));
    expect(mocks.query).toHaveBeenCalledWith(
      'SELECT "pair_id" FROM "main"."prepared" WHERE "updated_at" > 42 ORDER BY "updated_at" LIMIT 3',
      undefined,
      { signal: expect.any(AbortSignal) }
    );
    // Dogsled keeps the ordered prefix that fits; the extra row signals more remain.
    expect(rows).toHaveLength(3);
  });
  it('stops a batch one row past the byte limit instead of failing', async () => {
    mocks.query.mockResolvedValue([
      { pair_id: 'a'.repeat(40) },
      { pair_id: 'b'.repeat(40) },
      { pair_id: 'c'.repeat(40) },
    ]);
    const rows = await (
      await host()
    ).prepare(
      context({
        incremental: { cursor_field: 'updated_at', batch: true },
        maxRows: 5,
        maxBytes: 80,
      })
    );
    expect(rows).toHaveLength(2);
    expect(mocks.close).toHaveBeenCalledOnce();
  });
  it('rejects a row overflow without truncating the input', async () => {
    mocks.query.mockResolvedValue([{ pair_id: '1' }, { pair_id: '2' }, { pair_id: '3' }]);
    await expect((await host()).prepare(context())).rejects.toThrow(
      'Agentic input "prepared" has more than 2 rows; use an incremental source to process it in batches'
    );
    expect(mocks.close).toHaveBeenCalledOnce();
  });
  it('rejects a byte overflow and releases the runner', async () => {
    await expect((await host()).prepare(context({ maxBytes: 5 }))).rejects.toThrow(
      'Agentic input "prepared" is larger than 5 bytes; use an incremental source'
    );
    expect(mocks.close).toHaveBeenCalledOnce();
  });
  it('closes the runner when a query fails', async () => {
    mocks.query.mockRejectedValue(new Error('query failed'));
    await expect((await host()).prepare(context())).rejects.toThrow('query failed');
    expect(mocks.close).toHaveBeenCalledOnce();
  });
  it('does not open a runner for an already cancelled request', async () => {
    await expect(
      (await host()).prepare(context({ signal: AbortSignal.abort() }))
    ).rejects.toThrow();
    expect(mocks.resolveRunner).not.toHaveBeenCalled();
  });
});

describe('dry-run executor isolation', () => {
  it('does not import an executor module or run its top-level code', async () => {
    const marker = path.join(directory, 'imported');
    await writeFile(
      path.join(directory, 'executor.mjs'),
      `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'imported'); throw new Error('must not import');`
    );
    await createCliAgenticHost({
      cwd: directory,
      executorPath: './executor.mjs',
      tokensPerAssignment: 8192,
      dryRun: true,
    });
    await expect(stat(marker)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(mocks.resolveRunner).not.toHaveBeenCalled();
  });
});
