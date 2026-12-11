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
import {
  formatAgenticError,
  AgenticHostError,
  resolveAgenticModel,
  type AgenticProbeContext,
} from '@bobsled-inc/model-spec/agentic';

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

describe('vector columns are left out of agent input', () => {
  const column = (name: string, sqlType: string, type: string) => ({ name, sqlType, type });
  function vectorHost() {
    return createAgenticHost({
      project: {
        sourceEntries: new Map([
          [
            'embeddings_only',
            { kind: 'warehouse_table', columns: [column('e', 'VECTOR', 'string')] },
          ],
          [
            'prepared',
            {
              kind: 'warehouse_table',
              columns: [
                { ...column('note_id', 'STRING', 'string'), primary_key: true },
                column('note_embedding', 'VECTOR', 'string'),
              ],
            },
          ],
          [
            'companies',
            {
              kind: 'warehouse_table',
              columns: [
                { ...column('note_id', 'STRING', 'string'), primary_key: true },
                column('note_text', 'STRING', 'string'),
                column('note_embedding', 'VECTOR', 'string'),
                column('note_embedding_sized', 'vector(1024)', 'string'),
              ],
            },
          ],
        ]),
        models: [
          {
            name: 'vectors_model',
            parsedSpec: {
              model_kind: 'select',
              columns: [{ name: 'v', type: 'vector(3)' }],
            },
          },
          {
            name: 'scored',
            parsedSpec: {
              model_kind: 'select',
              columns: [
                { name: 'note_id', type: 'STRING', not_null: true },
                { name: 'score_embedding', type: 'Vector(3)' },
              ],
            },
          },
        ],
      },
      executeAgent: vi.fn(),
      secretResolver: {},
      platform: {},
    } as unknown as Parameters<typeof createAgenticHost>[0]);
  }
  function stepContext(instance: ReturnType<typeof vectorHost>, ref: string) {
    return context({
      inputRef: ref,
      resolved: { steps: [{ input_columns: instance.inputs[ref] }] } as never,
      maxRows: 5,
      maxBytes: 10_000,
    });
  }
  it('omits vector columns from source and model inputs', () => {
    const instance = vectorHost();
    expect((instance.inputs['companies'] as { name: string }[]).map((c) => c.name)).toEqual([
      'note_id',
      'note_text',
    ]);
    expect((instance.inputs['scored'] as { name: string }[]).map((c) => c.name)).toEqual([
      'note_id',
    ]);
  });
  it.each([
    ['a BigQuery-style list of numbers', [0.1, 0.2, 0.3]],
    ['a Postgres-style text value', '[0.1,0.2,0.3]'],
  ])('does not select or return a vector that arrives as %s', async (_label, vector) => {
    mocks.query.mockResolvedValue([
      { note_id: 'n1', note_text: 'hello', note_embedding: vector, note_embedding_sized: vector },
    ]);
    const instance = vectorHost();
    const rows = await instance.prepare!(stepContext(instance, 'companies'));
    expect(rows).toEqual([{ note_id: 'n1', note_text: 'hello' }]);
    expect(mocks.query.mock.calls[0]![0]).toContain('SELECT "note_id", "note_text" FROM');
    expect(mocks.query.mock.calls[0]![0]).not.toContain('embedding');
  });
  const platformModels = {
    models: { review: { provider: 'openai', model: 'm', api_key: '$K', auth_env_vars: ['K'] } },
  };
  function agenticSpec(overrides: Record<string, unknown> = {}, key = 'note_embedding') {
    return {
      spec_version: '0.2',
      type: 'model',
      model_kind: 'agentic',
      name: 'keyed_by_vector',
      description: 'Assess notes.',
      grain: [key],
      sources: { notes: { ref: 'companies' } },
      llm: { profile: 'review' },
      limits: { tokens: 1000, timeout_seconds: 60 },
      plan: {
        steps: [
          {
            id: 'assess',
            source: { ref: 'notes' },
            map: { over: 'notes', group_by: [key] },
            execution: { mode: 'llm_call' },
            instructions: 'Assess.',
            columns: [{ name: key, type: 'string', nullable: false }],
          },
        ],
      },
      output: { from: 'assess' },
      materialization: { type: 'table', strategy: 'replace_processed_keys', keys: [key] },
      ...overrides,
    };
  }
  const resolveWith = (spec: unknown, inputs: Record<string, unknown>) =>
    resolveAgenticModel(spec, { inputs, platform: platformModels });
  it('refuses a vector named as a group key and says it is not in the input', () => {
    expect(() => resolveWith(agenticSpec(), vectorHost().inputs)).toThrow(
      /Input key "note_embedding" is not in the prepared input "notes".*VECTOR columns/
    );
  });
  it('refuses a vector named as an incremental cursor and says it is not in the input', () => {
    const spec = agenticSpec(
      { sources: { notes: { ref: 'companies', incremental: { cursor_field: 'note_embedding' } } } },
      'note_id'
    );
    expect(() => resolveWith(spec, vectorHost().inputs)).toThrow(
      /Incremental cursor column "note_embedding" is not in the prepared input "notes".*VECTOR columns/
    );
  });
  it('leaves a vector out of the input schemas of a map step and a later reduce step', () => {
    const spec = agenticSpec({}, 'note_id');
    const [first] = spec.plan.steps as unknown as Record<string, unknown>[];
    spec.plan.steps.push({
      ...first,
      id: 'compare',
      source: { ref: 'assess' },
      map: undefined,
      reduce: { over: 'assess', group_by: ['note_id'] },
    } as never);
    delete (spec.plan.steps[1] as { map?: unknown }).map;
    spec.output.from = 'compare';
    const steps = resolveWith(spec, vectorHost().inputs).steps;
    for (const step of steps) {
      for (const columns of [step.input_columns, ...Object.values(step.input_schemas ?? {})]) {
        expect(columns.map((c) => c.name)).not.toContain('note_embedding');
      }
    }
    expect(Object.keys(steps[1]!.input_schemas ?? {})).toEqual(['assess']);
  });
  it('gives no input to a source or model whose columns are all vectors', () => {
    const instance = vectorHost();
    expect(instance.inputs).not.toHaveProperty('embeddings_only');
    expect(instance.inputs).not.toHaveProperty('vectors_model');
    const spec = agenticSpec({ sources: { notes: { ref: 'embeddings_only' } } });
    expect(() => resolveWith(spec, instance.inputs)).toThrow(
      /No prepared input schema for "notes".*VECTOR columns/
    );
  });
  it.each([
    ['VECTOR', true],
    ['vector(1024)', true],
    ['Vector(3)', true],
    ['public.vector(1024)', true],
    ['extensions.vector(1024)', true],
    ['"public"."vector"(3)', true],
    ['"my-schema"."vector"(3)', true],
    ['"a""b".vector(3)', true],
    ['"embedding-types".vector(3)', true],
    ['"db"."my.schema".halfvec(3)', true],
    ['halfvec(3)', true],
    ['sparsevec(3)', true],
    ['VECTOR(FLOAT, 1024)', true],
    ['my$schema.vector(3)', true],
    ['extensions . vector', true],
    ['"extensions" . "vector"', true],
    ['vector (3)', true],
    ['schéma.vector', true],
    ['sche\u0301ma.vector', true],
    ['vector\u0301', false],
    ['vecto\u0155', false],
    ['vector\u00e9', false],
    ['vector$tag', false],
    ['"vector" . "text"', false],
    ['vector . int', false],
    ['vector.int', false],
    ['"vector".text', false],
    ['"my.schema"."vector"', true],
    ['"extensions"."vector"', true],
    ['halfvec(8)', true],
    ['vector_id', false],
    ['vectors', false],
    ['vector2', false],
    ['STRING', false],
    ['ARRAY<FLOAT64>', false],
  ])('declared type %s is left out of input: %s', (sqlType, left) => {
    const instance = createAgenticHost({
      project: {
        sourceEntries: new Map([
          [
            'companies',
            {
              kind: 'warehouse_table',
              columns: [
                { name: 'id', sqlType: 'STRING', type: 'string' },
                { name: 'probe', sqlType, type: 'string' },
              ],
            },
          ],
        ]),
        models: [],
      },
      executeAgent: vi.fn(),
      secretResolver: {},
      platform: {},
    } as unknown as Parameters<typeof createAgenticHost>[0]);
    const names = (instance.inputs['companies'] as { name: string }[]).map((c) => c.name);
    expect(names).toEqual(left ? ['id'] : ['id', 'probe']);
  });
  it.each([
    ['a wrong type', 'string', false, ['secret-value'], '"note" expected string, got array'],
    ['a null', 'string', false, null, '"note" expected string, got null'],
    ['a text in a number', 'number', true, 'secret-value', '"note" expected number, got string'],
    ['a bad timestamp', 'timestamp', true, 'secret-value', '"note" is not a valid datetime'],
    ['a bad date', 'date', true, 'secret-value', '"note" is not a valid date'],
    ['an integer too large', 'integer', true, 2 ** 60, '"note" is above the allowed number range'],
    [
      'an integer too small',
      'integer',
      true,
      -(2 ** 60),
      '"note" is below the allowed number range',
    ],
    [
      'a nested value that is not JSON',
      'object',
      true,
      { 'secret-key': 10n },
      'a value is not bounded JSON data',
    ],
    [
      'an object in a list column',
      'array',
      true,
      { 'secret-key': 'secret-value' },
      '"note" expected array, got object',
    ],
  ])('describes %s without a key or value', async (_label, type, nullable, value, expected) => {
    mocks.query.mockResolvedValue([{ note: value }]);
    const failure = await (
      await host()
    )
      .prepare(
        context({
          resolved: { steps: [{ input_columns: [{ name: 'note', type, nullable }] }] } as never,
          maxBytes: 10_000,
        })
      )
      .catch((error) => error);
    expect(failure.message).toContain(expected);
    expect(failure.message).not.toMatch(/secret|\d{10}/);
  });
  it('does not echo an undeclared key from saved evidence, even one with quotes', async () => {
    mocks.query.mockResolvedValue([
      {
        _dogsled_evidence: [
          {
            source: 'docs',
            reference: 'r1',
            support_excerpt: null,
            retrieved_at: '2026-01-01T00:00:00Z',
            'prefix"SENSITIVE': 'SECRET-VALUE',
          },
        ],
      },
    ]);
    const failure = await (
      await host()
    )
      .prepare(
        context({
          resolved: {
            steps: [
              {
                input_columns: [{ name: '_dogsled_evidence', type: 'array', nullable: true }],
              },
            ],
          } as never,
          maxBytes: 10_000,
        })
      )
      .catch((error) => error);
    const formatted = formatAgenticError(
      new AgenticHostError('Agentic input preparation failed', { cause: failure })
    );
    for (const text of [failure.message, formatted]) {
      expect(text).toContain('"_dogsled_evidence"');
      expect(text).toContain('fields that are not declared');
      expect(text).not.toMatch(/SENSITIVE|SECRET-VALUE|prefix/);
    }
  });
  it('names the input, row, and column of a value that does not fit, without the value', async () => {
    mocks.query.mockResolvedValue([
      { note_id: 'n1', note_text: 'fine' },
      { note_id: 'n2', note_text: ['top-secret-value'] },
    ]);
    const instance = vectorHost();
    const failure = await instance.prepare!(stepContext(instance, 'companies')).catch((e) => e);
    expect(failure).toMatchObject({ exitCode: 2 });
    expect(failure.message).toContain('Agentic input "companies" row 2 of this read');
    expect(failure.message).toContain('"note_text" expected string, got array');
    expect(failure.message).not.toContain('top-secret-value');
    const wrapped = new AgenticHostError('Agentic input preparation failed', { cause: failure });
    const text = formatAgenticError(wrapped);
    expect(text).toContain('row 2');
    expect(text).toContain('note_text');
    expect(text).not.toContain('top-secret-value');
    expect(text).not.toContain('details hidden');
    expect(mocks.close).toHaveBeenCalledOnce();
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
