import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';

import type { VectorColumnPlan, VectorColumnPlanEntry } from '@bobsled-inc/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { parseEmbedderConfig, runEmbedCommand } from '../../../src/commands/run.js';

const ENV = {
  DOGSLED_HOST_EMBEDDING_URL: 'https://host.example/embed',
  DOGSLED_HOST_EMBEDDING_TOKEN: 'synthetic-host-token',
};
const HOST_DEFAULT = 'acme/embed-1';
const DIMENSIONS: Record<string, number> = { 'acme/embed-1': 2, 'acme/embed-2': 3 };

interface HostRequest {
  inputs: Array<{ id: string; text: string }>;
  purpose: string;
  model?: string;
}

/** A host that embeds with the requested model if it serves it, else answers 409. */
function fakeHost(
  serves: (model: string, call: number) => boolean = () => true,
  limits: Record<string, number> | ((model: string) => Record<string, number>) = { maxInputs: 1 }
) {
  const requests: HostRequest[] = [];
  const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
    const request = JSON.parse(String(init?.body)) as HostRequest;
    requests.push(request);
    const model = request.model ?? HOST_DEFAULT;
    if (!(model in DIMENSIONS) || !serves(model, requests.length)) {
      return Response.json({ error: 'model_unavailable' }, { status: 409 });
    }
    const dimensions = DIMENSIONS[model]!;
    return Response.json({
      model: { provider: 'acme', id: model, dimensions },
      results: request.inputs.map(({ id, text }) => ({
        id,
        embedding: Array.from({ length: dimensions }, () => text.length),
      })),
      usage: { tokens: request.inputs.length },
      limits: typeof limits === 'function' ? limits(model) : limits,
    });
  });
  return { fetch: fetchMock, requests };
}

function buffer(): { text: () => string; stream: Writable } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });
  return { text: () => chunks.join(''), stream };
}

const lines = (text: string) =>
  text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);

const schema = {
  _v: 1,
  type: 'SCHEMA',
  stream: 'docs',
  schema: {
    columns: [
      { name: 'id', type: 'integer', primary_key: true },
      { name: 'body', type: 'string' },
      { name: 'title', type: 'string' },
    ],
  },
  key_properties: ['id'],
  load_strategy: 'append',
};

const record = (id: number, body: string | null, title: string | null = null) => ({
  _v: 1,
  type: 'RECORD',
  stream: 'docs',
  time_extracted: '2026-01-01T00:00:00.000Z',
  record: { id, body, title },
});

function entry(
  column: string,
  overrides: Partial<VectorColumnPlanEntry> = {}
): VectorColumnPlanEntry {
  return {
    stream: 'docs',
    table: 'docs',
    column,
    sourceColumn: column.replace(/_embedding$/, ''),
    model: HOST_DEFAULT,
    dimensions: 2,
    label: 'written',
    foundLabel: null,
    requestedModel: null,
    foreignComment: false,
    columnDimensions: null,
    ...overrides,
  };
}

const planOf = (...columns: VectorColumnPlanEntry[]): VectorColumnPlan => ({
  formatVersion: 1,
  columns,
});

const PROBE = 'Dogsled embedding check.';

const BOTH = [{ field: 'body' }, { field: 'title' }];

interface RunOptions {
  config?: Record<string, unknown>;
  fields?: Array<{ field: string }>;
  host?: ReturnType<typeof fakeHost>;
  env?: Record<string, string>;
}

async function run(
  messages: unknown[],
  plan: VectorColumnPlan,
  { config, fields = [{ field: 'body' }], host = fakeHost(), env = ENV }: RunOptions = {}
) {
  const output = buffer();
  const errorOutput = buffer();
  let error: unknown;
  try {
    await runEmbedCommand(
      parseEmbedderConfig({ provider: 'host', streams: { docs: fields }, ...config }),
      {
        input: Readable.from(messages.map((message) => `${JSON.stringify(message)}\n`)),
        output: output.stream,
        errorOutput: errorOutput.stream,
        env,
        hostEmbedding: { fetch: host.fetch, delay: async () => {} },
        vectorPlan: plan,
      }
    );
  } catch (thrown) {
    error = thrown;
  }
  const logs = lines(errorOutput.text());
  return {
    output: lines(output.text()),
    logs,
    error,
    host,
    reports: logs
      .filter((log) => log['event'] === 'embedding.vector_column')
      .map((log) => ({ level: log['level'], ...(log['attributes'] as Record<string, unknown>) })),
    metrics: logs.find((log) => log['type'] === 'METRIC')?.['metrics'] as Record<string, number>,
  };
}

const rows = (output: Array<Record<string, unknown>>) =>
  output.filter((m) => m['type'] === 'RECORD').map((m) => m['record'] as Record<string, unknown>);

const vectorColumns = (output: Array<Record<string, unknown>>) =>
  (
    output.find((m) => m['type'] === 'SCHEMA')!['schema'] as { columns: Array<{ type: string }> }
  ).columns.filter((column) => column.type === 'vector');

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('vector column instructions in the embed stage', () => {
  it('asks the host for each column its own model and reports every column completely', async () => {
    const plan = planOf(
      entry('body_embedding'),
      entry('title_embedding', { model: 'acme/embed-2', dimensions: 3, label: 'matched' })
    );
    const { output, host, reports, metrics, error } = await run(
      [schema, record(1, 'hello', 'hi')],
      plan,
      { fields: BOTH }
    );
    expect(error).toBeUndefined();
    expect(host.requests.every((request) => request.model !== undefined)).toBe(true);
    expect(host.requests.filter((r) => r.inputs.length > 0)).toEqual([
      { inputs: [{ id: '0', text: 'hello' }], purpose: 'document', model: 'acme/embed-1' },
      { inputs: [{ id: '0', text: 'hi' }], purpose: 'document', model: 'acme/embed-2' },
    ]);
    expect(vectorColumns(output)).toEqual([
      {
        name: 'body_embedding',
        type: 'vector',
        dimension: 2,
        embedded_from: { column: 'body', provider: 'acme', model: 'acme/embed-1' },
      },
      {
        name: 'title_embedding',
        type: 'vector',
        dimension: 3,
        embedded_from: { column: 'title', provider: 'acme', model: 'acme/embed-2' },
      },
    ]);
    expect(rows(output)).toEqual([
      { id: 1, body: 'hello', title: 'hi', body_embedding: [5, 5], title_embedding: [2, 2, 2] },
    ]);
    expect(reports).toEqual([
      {
        level: 'info',
        stream: 'docs',
        table: 'docs',
        column: 'body_embedding',
        sourceColumn: 'body',
        model: 'acme/embed-1',
        dimensions: 2,
        label: 'written',
        foundLabel: null,
        requestedModel: null,
        rowsEmbedded: 1,
        rowsRefused: 0,
        rowsWithoutVector: 0,
        nullReason: null,
        charactersEmbedded: 5,
      },
      expect.objectContaining({
        column: 'title_embedding',
        label: 'matched',
        charactersEmbedded: 2,
      }),
    ]);
    expect(metrics['embedding_characters_sent']).toBe(7);
  });

  it('sends nothing for a column whose label differs or is missing, and embeds the others', async () => {
    const plan = planOf(
      entry('body_embedding', {
        label: 'mismatch',
        foundLabel: { model: 'acme/old', dimensions: 4 },
      }),
      entry('title_embedding', { label: 'missing' })
    );
    const { output, host, reports } = await run(
      [schema, record(1, 'hello', 'hi'), record(2, 'again', 'yo')],
      plan,
      { fields: BOTH }
    );
    expect(host.requests.filter((r) => r.inputs.length > 0)).toEqual([]);
    expect(rows(output).map((row) => [row['body_embedding'], row['title_embedding']])).toEqual([
      [null, null],
      [null, null],
    ]);
    expect(vectorColumns(output)[0]).toMatchObject({
      dimension: 2,
      embedded_from: { model: 'acme/embed-1' },
    });
    expect(reports).toEqual([
      expect.objectContaining({
        level: 'warn',
        label: 'mismatch',
        foundLabel: { model: 'acme/old', dimensions: 4 },
        nullReason: 'model_mismatch',
        rowsWithoutVector: 2,
        rowsEmbedded: 0,
        charactersEmbedded: 0,
      }),
      expect.objectContaining({
        level: 'warn',
        label: 'missing',
        nullReason: 'label_missing',
        rowsWithoutVector: 2,
      }),
    ]);
  });

  it('reports a column whose comment Dogsled did not write, and sends nothing for it', async () => {
    const { output, host, reports, logs } = await run(
      [schema, record(1, 'hello')],
      planOf(entry('body_embedding', { label: 'missing', foreignComment: true }))
    );
    expect(host.requests.filter((r) => r.inputs.length > 0)).toEqual([]);
    expect(rows(output).map((row) => row['body_embedding'])).toEqual([null]);
    expect(reports).toEqual([
      expect.objectContaining({
        level: 'warn',
        label: 'missing',
        nullReason: 'foreign_comment',
        rowsWithoutVector: 1,
      }),
    ]);
    expect(logs.find((log) => log['event'] === 'embedding.vector_column')?.['message']).toContain(
      "has a comment that Dogsled didn't write"
    );
  });

  it('writes nulls for a column whose model the host refuses, and embeds the others', async () => {
    const plan = planOf(
      entry('body_embedding', { model: 'acme/gone', dimensions: 4, label: 'matched' }),
      entry('title_embedding', { label: 'adopted' })
    );
    const { output, reports, metrics, error, logs } = await run(
      [schema, record(1, 'hello', 'hi'), record(2, 'again', 'yo')],
      plan,
      { fields: BOTH }
    );
    expect(error).toBeUndefined();
    expect(rows(output).map((row) => [row['body_embedding'], row['title_embedding']])).toEqual([
      [null, [2, 2]],
      [null, [2, 2]],
    ]);
    expect(vectorColumns(output)[0]).toMatchObject({
      dimension: 4,
      embedded_from: { model: 'acme/gone' },
    });
    expect(reports[0]).toMatchObject({
      level: 'warn',
      nullReason: 'model_unavailable',
      rowsEmbedded: 0,
      rowsWithoutVector: 2,
    });
    expect(reports[1]).toMatchObject({ label: 'adopted', nullReason: null, rowsEmbedded: 2 });
    // Texts of a column skipped from the start are never sent, so none counts as refused.
    expect(metrics['embedding_inputs_rejected']).toBe(0);
    expect(logs.some((log) => log['event'] === 'embedding.inputs_rejected')).toBe(false);
  });

  it('writes nulls when the host model has another length than the instruction', async () => {
    const { output, reports } = await run(
      [schema, record(1, 'hello')],
      planOf(entry('body_embedding', { dimensions: 9 }))
    );
    expect(rows(output)[0]!['body_embedding']).toBeNull();
    expect(reports[0]).toMatchObject({ nullReason: 'dimensions_mismatch', rowsWithoutVector: 1 });
  });

  it('stops embedding a column whose model goes away during the run', async () => {
    // The first call and the four requests of the first flush succeed; then the model is gone.
    const host = fakeHost((_model, call) => call <= 5);
    const { output, reports, error, logs, metrics } = await run(
      [schema, ...[1, 2, 3, 4, 5, 6].map((id) => record(id, 'one'))],
      planOf(entry('body_embedding')),
      { host }
    );
    expect(error).toBeUndefined();
    expect(rows(output).map((row) => row['body_embedding'])).toEqual([
      [3, 3],
      [3, 3],
      [3, 3],
      [3, 3],
      null,
      null,
    ]);
    expect(reports[0]).toMatchObject({
      level: 'warn',
      nullReason: 'model_unavailable',
      rowsEmbedded: 4,
      rowsWithoutVector: 2,
    });
    expect(metrics['embedding_inputs_rejected']).toBe(2);
    // Four requests with vectors and the two refused ones of the last flush.
    expect(metrics['embedding_api_calls']).toBe(6);
    expect(host.requests.filter((request) => request.inputs.length > 0)).toHaveLength(6);
    expect(logs.find((log) => log['event'] === 'embedding.inputs_rejected')).toMatchObject({
      attributes: { counts: { model_unavailable: 2 } },
    });
  });

  it('counts inputs the host refuses one by one', async () => {
    const host = fakeHost();
    const refusing = vi.fn<typeof fetch>(async (url, init) => {
      const request = JSON.parse(String(init?.body)) as HostRequest;
      if (request.inputs.length === 0) return host.fetch(url, init);
      return Response.json({
        model: { provider: 'acme', id: HOST_DEFAULT, dimensions: 2 },
        results: request.inputs.map(({ id }) => ({ id, error: 'too_long' })),
      });
    });
    const { reports } = await run([schema, record(1, 'hello')], planOf(entry('body_embedding')), {
      host: { ...host, fetch: refusing },
    });
    expect(reports[0]).toMatchObject({
      rowsEmbedded: 0,
      rowsRefused: 1,
      rowsWithoutVector: 0,
      nullReason: null,
    });
  });

  it('reports the embed block model when it differs from the instruction', async () => {
    const plan = planOf(
      entry('body_embedding', { label: 'matched', requestedModel: 'acme/embed-2' })
    );
    const { host, reports } = await run([schema, record(1, 'hello')], plan, {
      config: { model: 'acme/embed-2' },
    });
    expect(host.requests.map((request) => request.model)).toEqual(['acme/embed-1', 'acme/embed-1']);
    expect(reports[0]).toMatchObject({ model: 'acme/embed-1', requestedModel: 'acme/embed-2' });
  });

  it('embeds BATCH files per column', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'vector-embed-'));
    tempDirs.push(dir);
    const file = path.join(dir, 'docs-0.jsonl');
    writeFileSync(file, `${JSON.stringify({ id: 1, body: 'one', title: 'x' })}\n`);
    const plan = planOf(
      entry('body_embedding'),
      entry('title_embedding', {
        label: 'mismatch',
        foundLabel: { model: 'acme/old', dimensions: 2 },
      })
    );
    const { output, reports, metrics } = await run(
      [
        schema,
        {
          _v: 1,
          type: 'BATCH',
          stream: 'docs',
          encoding: { format: 'jsonl' },
          manifest: [pathToFileURL(file).href],
        },
      ],
      plan,
      { fields: BOTH, env: { ...ENV, DOGSLED_EMBEDDER_TMP_DIR: dir } }
    );
    const batch = output.find((message) => message['type'] === 'BATCH')!;
    const [written] = batch['manifest'] as string[];
    expect(lines(readFileSync(new URL(written!), 'utf8'))).toEqual([
      { id: 1, body: 'one', title: 'x', body_embedding: [3, 3], title_embedding: null },
    ]);
    expect(reports.map((report) => report['nullReason'])).toEqual([null, 'model_mismatch']);
    expect(metrics['embedding_characters_sent']).toBe(3);
  });

  it('counts a cut text only for a column that takes vectors', async () => {
    const plan = planOf(
      entry('body_embedding'),
      entry('title_embedding', {
        label: 'mismatch',
        foundLabel: { model: 'acme/old', dimensions: 2 },
      })
    );
    const host = fakeHost(undefined, { maxInputs: 1, maxInputCharacters: 4 });
    const kept = await run([schema, record(1, 'one', 'a long title')], plan, {
      fields: BOTH,
      host,
    });
    expect(kept.metrics['embedding_tokens_truncated']).toBe(0);
    const cut = await run([schema, record(1, 'longer', 'a long title')], plan, {
      fields: BOTH,
      host,
    });
    expect(cut.metrics['embedding_tokens_truncated']).toBe(1);
  });

  it('cuts each column to its own model limit, in records and BATCH files', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'vector-embed-'));
    tempDirs.push(dir);
    const file = path.join(dir, 'docs-0.jsonl');
    writeFileSync(file, `${JSON.stringify({ id: 2, body: 'batch body', title: 'batch title' })}\n`);
    // The second model allows 3 characters, which never applies to the first model's column.
    const host = fakeHost(undefined, (model) => ({
      maxInputs: 1,
      maxInputCharacters: model === 'acme/embed-2' ? 3 : 100,
    }));
    const { error } = await run(
      [
        schema,
        record(1, 'record body', 'record title'),
        {
          _v: 1,
          type: 'BATCH',
          stream: 'docs',
          encoding: { format: 'jsonl' },
          manifest: [pathToFileURL(file).href],
        },
      ],
      planOf(
        entry('body_embedding'),
        entry('title_embedding', { model: 'acme/embed-2', dimensions: 3 })
      ),
      { fields: BOTH, host, env: { ...ENV, DOGSLED_EMBEDDER_TMP_DIR: dir } }
    );
    expect(error).toBeUndefined();
    expect(
      host.requests.filter((r) => r.inputs.length > 0).map((r) => [r.model, r.inputs[0]!.text])
    ).toEqual([
      ['acme/embed-1', 'record body'],
      ['acme/embed-2', 'rec'],
      ['acme/embed-1', 'batch body'],
      ['acme/embed-2', 'bat'],
    ]);
  });

  it('counts a cut only when its text is sent, in records and BATCH files', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'vector-embed-'));
    tempDirs.push(dir);
    const file = path.join(dir, 'docs-0.jsonl');
    const batchRows = [1, 2, 3, 4].map((id) => ({ id, body: 'one' }));
    batchRows.push({ id: 5, body: 'a long body' });
    writeFileSync(file, batchRows.map((row) => `${JSON.stringify(row)}\n`).join(''));
    const batch = {
      _v: 1,
      type: 'BATCH',
      stream: 'docs',
      encoding: { format: 'jsonl' },
      manifest: [pathToFileURL(file).href],
    };
    const records = [1, 2, 3, 4].map((id) => record(id, 'one'));
    // Four short texts fill the batch, so the long fifth one waits for their flush.
    const longLast = [...records, record(5, 'a long body')];
    const limits = { maxInputs: 1, maxInputCharacters: 4 };
    const env = { ...ENV, DOGSLED_EMBEDDER_TMP_DIR: dir };
    for (const input of [longLast, [batch]]) {
      // The model goes away at the first flush, so the long text is never sent.
      const refused = await run([schema, ...input], planOf(entry('body_embedding')), {
        host: fakeHost((_model, call) => call === 1, limits),
        env,
      });
      expect(refused.reports[0]).toMatchObject({ nullReason: 'model_unavailable' });
      expect(refused.metrics['embedding_tokens_truncated']).toBe(0);
      // The four texts of the refused batch, and the one already waiting for the next.
      expect(refused.metrics['embedding_inputs_rejected']).toBe(5);
      expect(refused.logs.some((log) => String(log['message']).startsWith('Truncating'))).toBe(
        false
      );
      const served = await run([schema, ...input], planOf(entry('body_embedding')), {
        host: fakeHost(undefined, limits),
        env,
      });
      expect(served.metrics['embedding_tokens_truncated']).toBe(1);
    }
  });

  it('refuses a plan that does not match the embed config', async () => {
    const extra = await run([schema], planOf(entry('body_embedding'), entry('title_embedding')));
    expect(String(extra.error)).toContain('names a column that the embed config does not embed');
    const renamed = await run([schema], planOf(entry('body_embedding', { sourceColumn: 'title' })));
    expect(String(renamed.error)).toContain('names a column that the embed config does not embed');
  });

  it('embeds only the planned streams and refuses an embedded stream the run did not plan', async () => {
    const config = { streams: { docs: [{ field: 'body' }], notes: [{ field: 'text' }] } };
    const planned = await run([schema, record(1, 'one')], planOf(entry('body_embedding')), {
      config,
    });
    expect(planned.error).toBeUndefined();
    expect(rows(planned.output)).toEqual([
      { id: 1, body: 'one', title: null, body_embedding: [3, 3] },
    ]);
    expect(planned.reports.map((report) => report['stream'])).toEqual(['docs']);

    const unplanned = await run([schema, record(1, 'one')], planOf(), { config });
    expect(String(unplanned.error)).toContain(
      'The vector column plan has no entry for column "body_embedding" of stream "docs": the run didn\'t plan to load this stream.'
    );
    expect(rows(unplanned.output)).toEqual([]);
  });

  it('refuses a plan for the stub provider', async () => {
    const { error } = await run([schema], planOf(entry('body_embedding')), {
      env: { ...ENV, DOGSLED_EMBED_STUB: '1' },
    });
    expect(String(error)).toContain('Vector column instructions need embedding provider "host"');
  });
});

describe('a moving vector column in the embed stage', () => {
  const movePlan = (
    phase: 'started' | 'filling' = 'started',
    destinationStrategy: 'merge' | 'full_refresh' | null = null
  ) =>
    planOf(
      entry('body_embedding', {
        label: 'matched',
        move: {
          kind: 'fill',
          currentModel: 'acme/embed-1',
          currentDimensions: 2,
          targetModel: 'acme/embed-2',
          targetDimensions: 3,
          phase,
          reason: null,
          needsFullRefresh: true,
          nextColumn: 'body_embedding__next',
          destinationStrategy,
          actions: [],
        },
        fullRefresh: {
          model: 'acme/embed-2',
          dimensions: 3,
          label: 'written',
          foundLabel: null,
          foreignComment: false,
          requestedModel: null,
          columnDimensions: null,
          move: {
            kind: 'full_refresh',
            currentModel: 'acme/embed-1',
            currentDimensions: 2,
            targetModel: 'acme/embed-2',
            targetDimensions: 3,
            phase: 'ready',
            reason: null,
            needsFullRefresh: false,
            nextColumn: 'body_embedding__next',
            destinationStrategy,
            actions: phase === 'started' ? ['drop_column'] : ['drop_next', 'drop_column'],
          },
        },
      }),
      entry('body_embedding__next', {
        sourceColumn: 'body',
        model: 'acme/embed-2',
        dimensions: 3,
        label: phase === 'started' ? 'written' : 'matched',
        role: 'next',
        baseColumn: 'body_embedding',
        nextLabel: null,
      })
    );

  it('gives new rows null in the column and the target model in its working column', async () => {
    const { output, host, reports, error } = await run(
      [schema, record(1, 'hello'), record(2, null)],
      movePlan()
    );
    expect(error).toBeUndefined();
    expect(vectorColumns(output)).toEqual([
      {
        name: 'body_embedding',
        type: 'vector',
        dimension: 2,
        embedded_from: { column: 'body', provider: 'acme', model: 'acme/embed-1' },
      },
      {
        name: 'body_embedding__next',
        type: 'vector',
        dimension: 3,
        embedded_from: { column: 'body', provider: 'acme', model: 'acme/embed-2' },
      },
    ]);
    expect(host.requests.filter((r) => r.inputs.length > 0)).toEqual([
      { inputs: [{ id: '0', text: 'hello' }], purpose: 'document', model: 'acme/embed-2' },
    ]);
    expect(rows(output)).toEqual([
      { id: 1, body: 'hello', title: null, body_embedding: null, body_embedding__next: [5, 5, 5] },
      { id: 2, body: null, title: null, body_embedding: null, body_embedding__next: null },
    ]);
    expect(reports).toEqual([
      expect.objectContaining({
        level: 'info',
        column: 'body_embedding',
        model: 'acme/embed-1',
        rowsEmbedded: 0,
        rowsWithoutVector: 1,
        nullReason: 'moving',
        charactersEmbedded: 0,
      }),
      expect.objectContaining({
        column: 'body_embedding__next',
        model: 'acme/embed-2',
        rowsEmbedded: 1,
        nullReason: null,
        charactersEmbedded: 5,
      }),
    ]);
  });

  it('embeds a chunks stream, whose chunk_id finds a row again, into the working column', async () => {
    const chunks = {
      ...schema,
      stream: 'docs__chunks',
      key_properties: [],
      schema: {
        columns: [
          { name: 'chunk_id', type: 'string' },
          { name: 'body', type: 'string' },
        ],
      },
    };
    const plan = movePlan();
    const columns = plan.columns.map((column) => ({
      ...column,
      stream: 'docs__chunks',
      table: 'docs__chunks',
    }));
    const { output, error } = await run(
      [
        chunks,
        {
          ...record(1, 'hello'),
          stream: 'docs__chunks',
          record: { chunk_id: 'c1', body: 'hello' },
        },
      ],
      planOf(...columns),
      { config: { streams: { docs__chunks: [{ field: 'body' }] } } }
    );
    expect(error).toBeUndefined();
    expect(vectorColumns(output).map((column) => (column as { name?: string }).name)).toEqual([
      'body_embedding',
      'body_embedding__next',
    ]);
    expect(rows(output)[0]).toMatchObject({
      body_embedding: null,
      body_embedding__next: [5, 5, 5],
    });
  });

  it('embeds the current model and adds no working column for a keyless stream', async () => {
    const keyless = { ...schema, key_properties: [] };
    const { output, host, reports, error } = await run(
      [keyless, record(1, 'hello')],
      movePlan('filling')
    );
    expect(error).toBeUndefined();
    expect(vectorColumns(output)).toEqual([
      expect.objectContaining({ name: 'body_embedding', dimension: 2 }),
    ]);
    expect(host.requests.filter((r) => r.inputs.length > 0)).toEqual([
      { inputs: [{ id: '0', text: 'hello' }], purpose: 'document', model: 'acme/embed-1' },
    ]);
    expect(rows(output)).toEqual([{ id: 1, body: 'hello', title: null, body_embedding: [5, 5] }]);
    expect(reports).toEqual([
      expect.objectContaining({ column: 'body_embedding', rowsEmbedded: 1, nullReason: null }),
    ]);
  });

  it.each([
    ['the source sends no cursor', { ...schema, load_strategy: 'full_refresh' }, null],
    ['the run sets it', schema, 'full_refresh'],
  ] as const)(
    'embeds the target model into the column in a full refresh when %s',
    async (_case, message, destinationStrategy) => {
      const { output, host, reports, error } = await run(
        [message, record(1, 'hello')],
        movePlan('filling', destinationStrategy)
      );
      expect(error).toBeUndefined();
      expect(vectorColumns(output)).toEqual([
        {
          name: 'body_embedding',
          type: 'vector',
          dimension: 3,
          embedded_from: { column: 'body', provider: 'acme', model: 'acme/embed-2' },
        },
      ]);
      // The model is proven with one test text before the load drops the column.
      expect(host.requests.filter((r) => r.inputs.length > 0)).toEqual([
        { inputs: [{ id: '0', text: PROBE }], purpose: 'document', model: 'acme/embed-2' },
        { inputs: [{ id: '0', text: 'hello' }], purpose: 'document', model: 'acme/embed-2' },
      ]);
      expect(rows(output)).toEqual([
        { id: 1, body: 'hello', title: null, body_embedding: [5, 5, 5] },
      ]);
      expect(reports).toEqual([
        expect.objectContaining({
          column: 'body_embedding',
          model: 'acme/embed-2',
          label: 'written',
          rowsEmbedded: 1,
          charactersEmbedded: 5,
          nullReason: null,
        }),
      ]);
    }
  );

  it("keeps the working column when the stream's own strategy beats a full refresh", async () => {
    const { output, error } = await run(
      [{ ...schema, load_strategy: 'full_refresh' }, record(1, 'hello')],
      movePlan('filling', 'merge')
    );
    expect(error).toBeUndefined();
    expect(rows(output)[0]).toMatchObject({
      body_embedding: null,
      body_embedding__next: [5, 5, 5],
    });
  });

  it('finishes the move of a keyless table in a full refresh', async () => {
    const { output, error } = await run(
      [{ ...schema, key_properties: [], load_strategy: 'full_refresh' }, record(1, 'hello')],
      movePlan('filling')
    );
    expect(error).toBeUndefined();
    expect(rows(output)).toEqual([
      { id: 1, body: 'hello', title: null, body_embedding: [5, 5, 5] },
    ]);
  });

  it('stops when the stream changes its load strategy between two SCHEMAs', async () => {
    const { error } = await run(
      [schema, record(1, 'hello'), { ...schema, load_strategy: 'full_refresh' }],
      movePlan()
    );
    expect(error).toMatchObject({ exitCode: 1 });
    expect(String(error)).toContain('changed its load strategy or its key during the run');
  });

  it.each([
    ['its key', { ...schema, key_properties: ['title'] }],
    ['its load strategy', { ...schema, load_strategy: 'merge' }],
  ])('stops when the stream changes %s between two SCHEMAs', async (_case, second) => {
    const { error } = await run([schema, record(1, 'hello'), second], movePlan());
    expect(error).toMatchObject({ exitCode: 1 });
  });

  it('takes the same SCHEMA again', async () => {
    const { error } = await run(
      [schema, record(1, 'hello'), schema, record(2, 'again')],
      movePlan()
    );
    expect(error).toBeUndefined();
  });

  it("sends a working column's text to the target model even when the current model's limit leaves none", async () => {
    // The current model keeps 1 character, a blank; the target keeps all of it.
    const host = fakeHost(undefined, (model) => ({
      maxInputs: 1,
      maxInputCharacters: model === 'acme/embed-1' ? 1 : 100,
    }));
    const { output, error } = await run([schema, record(1, ' hello')], movePlan(), { host });
    expect(error).toBeUndefined();
    expect(host.requests.filter((r) => r.inputs.length > 0)).toEqual([
      { inputs: [{ id: '0', text: ' hello' }], purpose: 'document', model: 'acme/embed-2' },
    ]);
    expect(rows(output)[0]).toMatchObject({
      body_embedding: null,
      body_embedding__next: [6, 6, 6],
    });
  });

  it("sends no more texts to a model that the host refused, also for a column's full refresh", async () => {
    // The host takes the target model's handshake, then refuses its texts.
    const host: ReturnType<typeof fakeHost> = fakeHost(
      (model, call) => model !== 'acme/embed-2' || host.requests[call - 1]!.inputs.length === 0
    );
    const notes = { ...schema, stream: 'notes' };
    const plan = planOf(
      entry('body_embedding', {
        stream: 'notes',
        table: 'notes',
        model: 'acme/embed-2',
        dimensions: 3,
      }),
      ...movePlan('filling').columns
    );
    const { error, output } = await run(
      [
        notes,
        { ...record(1, 'first'), stream: 'notes' },
        // The model went away on the notes text, and the full refresh would drop the column.
        { ...schema, load_strategy: 'full_refresh' },
        record(2, 'second'),
      ],
      plan,
      { host, config: { streams: { notes: [{ field: 'body' }], docs: [{ field: 'body' }] } } }
    );
    expect(error).toMatchObject({ exitCode: 1 });
    expect(String(error)).toContain('Vector column "body_embedding" of table "docs"');
    expect(String(error)).toContain('the host could not embed with that model');
    expect(String(error)).toContain('nothing in table "docs" changed');
    // The stream's SCHEMA is never written, so the load changes nothing.
    expect(output.filter((m) => m['type'] === 'SCHEMA' && m['stream'] === 'docs')).toEqual([]);
    // No more texts go to the model that the host refused.
    expect(
      host.requests.filter((r) => r.inputs.length > 0 && r.model === 'acme/embed-2')
    ).toHaveLength(1);
  });

  it('embeds a BATCH message in a full refresh, where the column takes the target model', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'vector-embed-'));
    tempDirs.push(dir);
    const file = path.join(dir, 'docs-0.jsonl');
    writeFileSync(file, `${JSON.stringify({ id: 1, body: 'hello' })}\n`);
    const { output, error } = await run(
      [
        { ...schema, load_strategy: 'full_refresh' },
        {
          _v: 1,
          type: 'BATCH',
          stream: 'docs',
          encoding: { format: 'jsonl' },
          manifest: [pathToFileURL(file).href],
        },
      ],
      movePlan('filling'),
      { env: { ...ENV, DOGSLED_EMBEDDER_TMP_DIR: dir } }
    );
    expect(error).toBeUndefined();
    const batch = output.find((message) => message['type'] === 'BATCH')!;
    const [written] = batch['manifest'] as string[];
    expect(lines(readFileSync(new URL(written!), 'utf8'))).toEqual([
      { id: 1, body: 'hello', body_embedding: [5, 5, 5] },
    ]);
  });

  it("cuts the working column's texts to the target model's own limit", async () => {
    // The current model cuts at 5 characters, the target at 100.
    const wide = fakeHost(undefined, (model) => ({
      maxInputs: 1,
      maxInputCharacters: model === 'acme/embed-1' ? 5 : 100,
    }));
    const kept = await run([schema, record(1, 'abcdefghij')], movePlan(), { host: wide });
    expect(kept.error).toBeUndefined();
    expect(wide.requests.filter((r) => r.inputs.length > 0)).toEqual([
      { inputs: [{ id: '0', text: 'abcdefghij' }], purpose: 'document', model: 'acme/embed-2' },
    ]);
    expect(kept.metrics['embedding_tokens_truncated']).toBe(0);

    // The current model is gone, and the target cuts at 5 characters.
    const narrow = fakeHost(
      (model) => model !== 'acme/embed-1',
      () => ({ maxInputs: 1, maxInputCharacters: 5 })
    );
    const cut = await run([schema, record(1, 'abcdefghijklmnop')], movePlan(), { host: narrow });
    expect(cut.error).toBeUndefined();
    expect(narrow.requests.filter((r) => r.inputs.length > 0)).toEqual([
      { inputs: [{ id: '0', text: 'abcde' }], purpose: 'document', model: 'acme/embed-2' },
    ]);
    expect(cut.metrics['embedding_tokens_truncated']).toBe(1);
  });

  it('warns when the target model gives the working column no vectors', async () => {
    const host = fakeHost((model) => model !== 'acme/embed-2');
    const { reports, logs, error } = await run([schema, record(1, 'hello')], movePlan(), { host });
    expect(error).toBeUndefined();
    expect(reports).toEqual([
      expect.objectContaining({ level: 'warn', column: 'body_embedding', nullReason: 'moving' }),
      expect.objectContaining({
        column: 'body_embedding__next',
        nullReason: 'model_unavailable',
        rowsWithoutVector: 1,
      }),
    ]);
    const message = logs.find(
      (log) =>
        log['event'] === 'embedding.vector_column' &&
        (log['attributes'] as Record<string, unknown>)['column'] === 'body_embedding'
    )!['message'];
    expect(message).toContain('A full refresh now would stop before it changes the table');
  });

  it('refuses a moving column in a BATCH message', async () => {
    const batch = {
      _v: 1,
      type: 'BATCH',
      stream: 'docs',
      encoding: { format: 'jsonl' },
      manifest: ['file:///nowhere/docs-0.jsonl'],
    };
    const { error } = await run([schema, batch], movePlan());
    expect(error).toMatchObject({ exitCode: 2 });
    expect(String(error)).toContain("which a BATCH message can't carry");
  });

  it('refuses a plan whose working column belongs to another column', async () => {
    const plan = movePlan();
    plan.columns[1] = { ...plan.columns[1]!, baseColumn: 'title_embedding' };
    const { error } = await run([schema], plan);
    expect(error).toMatchObject({ exitCode: 2 });
    expect(String(error)).toContain('names a working column of another column');
  });
});

describe('embed.model without instructions', () => {
  it('fails when the host embeds with another model', async () => {
    const output = buffer();
    const error = await runEmbedCommand(
      parseEmbedderConfig({
        provider: 'host',
        model: 'acme/embed-2',
        streams: { docs: [{ field: 'body' }] },
      }),
      {
        input: Readable.from([`${JSON.stringify(schema)}\n`]),
        output: output.stream,
        errorOutput: buffer().stream,
        env: ENV,
        hostEmbedding: { fetch: fakeHost().fetch, delay: async () => {} },
      }
    ).then(
      () => undefined,
      (thrown: unknown) => thrown
    );
    expect(error).toMatchObject({ exitCode: 2 });
    expect(String(error)).toContain(
      `The embed config sets model "acme/embed-2", but the host's embedding model is "acme/embed-1".`
    );
    expect(output.text()).toBe('');
  });

  it('runs as before when the host model matches, and asks the host for no model', async () => {
    const host = fakeHost();
    const output = buffer();
    await runEmbedCommand(
      parseEmbedderConfig({
        provider: 'host',
        model: HOST_DEFAULT,
        streams: { docs: [{ field: 'body' }] },
      }),
      {
        input: Readable.from([schema, record(1, 'hi')].map((m) => `${JSON.stringify(m)}\n`)),
        output: output.stream,
        errorOutput: buffer().stream,
        env: ENV,
        hostEmbedding: { fetch: host.fetch, delay: async () => {} },
      }
    );
    expect(host.requests.every((request) => !('model' in request))).toBe(true);
    expect(rows(lines(output.text()))[0]!['body_embedding']).toEqual([2, 2]);
  });
});

describe('a full refresh rebuilds a vector column in the embed stage', () => {
  type Rebuilt = 'label_missing' | 'model_mismatch' | 'foreign_comment';
  /** An instructed column of model 2 that has no label of it, with what a full refresh does. */
  const rebuildPlan = (
    rebuilt: Rebuilt | null = 'label_missing',
    overrides: Partial<VectorColumnPlanEntry> = {}
  ) =>
    planOf(
      entry('body_embedding', {
        model: 'acme/embed-2',
        dimensions: 3,
        label: rebuilt === 'model_mismatch' ? 'mismatch' : rebuilt === null ? 'matched' : 'missing',
        destinationStrategy: null,
        fullRefresh: {
          model: 'acme/embed-2',
          dimensions: 3,
          label: rebuilt === null ? 'matched' : 'written',
          foundLabel: null,
          foreignComment: false,
          requestedModel: null,
          columnDimensions: null,
          ...(rebuilt ? { rebuilt } : {}),
        },
        ...overrides,
      })
    );
  const full = { ...schema, load_strategy: 'full_refresh' };

  it.each([
    ['label_missing', /had no Dogsled label, so this full refresh dropped it and built it again/],
    ['model_mismatch', /labelled with another model or length, so this full refresh dropped it/],
    [
      'foreign_comment',
      /comment that Dogsled didn't write, so this full refresh dropped the column/,
    ],
  ] as const)(
    'embeds every row with the instructed model and reports why (%s)',
    async (reason, words) => {
      const { output, reports, logs, host, error } = await run(
        [full, record(1, 'hello'), record(2, 'hi')],
        rebuildPlan(reason)
      );
      expect(error).toBeUndefined();
      expect(rows(output).map((row) => row['body_embedding'])).toEqual([
        [5, 5, 5],
        [2, 2, 2],
      ]);
      expect(reports).toEqual([
        expect.objectContaining({
          column: 'body_embedding',
          label: 'written',
          model: 'acme/embed-2',
          rebuilt: reason,
          rowsEmbedded: 2,
          charactersEmbedded: 7,
          nullReason: null,
          level: 'info',
        }),
      ]);
      const line = logs.find((log) => log['event'] === 'embedding.vector_column')!;
      expect(String(line['message'])).toMatch(words);
      // One test text, once, which no count includes.
      expect(
        host.requests.filter((r) => r.inputs.some((input) => input.text === PROBE))
      ).toHaveLength(1);
    }
  );

  it('is the same run as before when the load is no full refresh', async () => {
    const { output, reports, host, error } = await run(
      [schema, record(1, 'hello')],
      rebuildPlan('label_missing')
    );
    expect(error).toBeUndefined();
    expect(rows(output)[0]!['body_embedding']).toBeNull();
    expect(reports).toEqual([
      expect.objectContaining({ label: 'missing', nullReason: 'label_missing', level: 'warn' }),
    ]);
    expect(reports[0]!['rebuilt']).toBeUndefined();
    // The host heard nothing, as it didn't before.
    expect(host.requests).toEqual([]);
  });

  it('decides a full refresh as a moving column does: the run sets it, or the source sends no cursor', async () => {
    const run1 = await run(
      [schema, record(1, 'hello')],
      rebuildPlan('label_missing', { destinationStrategy: 'full_refresh' })
    );
    expect(rows(run1.output)[0]!['body_embedding']).toEqual([5, 5, 5]);
    // The stream's own strategy beats the run's.
    const run2 = await run(
      [{ ...schema, load_strategy: 'merge' }, record(1, 'hello')],
      rebuildPlan('label_missing')
    );
    expect(rows(run2.output)[0]!['body_embedding']).toBeNull();
  });

  it('stops before the SCHEMA when the host cannot embed with the model, and changes nothing', async () => {
    const host = fakeHost((model) => model !== 'acme/embed-2');
    const { output, error, reports } = await run([full, record(1, 'hello')], rebuildPlan(), {
      host,
    });
    expect(error).toMatchObject({ exitCode: 1 });
    expect(String(error)).toContain('Vector column "body_embedding" of table "docs"');
    expect(String(error)).toContain('"acme/embed-2"');
    expect(String(error)).toContain('nothing in table "docs" changed');
    expect(output).toEqual([]);
    expect(reports).toEqual([]);
  });

  it('stops when the host gives the model another length', async () => {
    const { output, error } = await run(
      [full, record(1, 'hello')],
      rebuildPlan('label_missing', {
        dimensions: 4,
        fullRefresh: {
          model: 'acme/embed-2',
          dimensions: 4,
          label: 'written',
          foundLabel: null,
          foreignComment: false,
          requestedModel: null,
          columnDimensions: null,
          rebuilt: 'label_missing',
        },
      })
    );
    expect(error).toMatchObject({ exitCode: 1 });
    expect(String(error)).toContain('another length');
    expect(output).toEqual([]);
  });

  it('stops for a column whose label matches too, which a full refresh would empty', async () => {
    const host = fakeHost((model) => model !== 'acme/embed-2');
    const { output, error } = await run([full, record(1, 'hello')], rebuildPlan(null), { host });
    expect(error).toMatchObject({ exitCode: 1 });
    expect(output).toEqual([]);
    // A load that is no full refresh keeps writing null vectors, as before.
    const same = await run([schema, record(1, 'hello')], rebuildPlan(null), { host });
    expect(same.error).toBeUndefined();
    expect(rows(same.output)[0]!['body_embedding']).toBeNull();
  });

  it('does not test the model of a column that is not dropped', async () => {
    const { host, error } = await run([full, record(1, 'hello')], rebuildPlan(null));
    expect(error).toBeUndefined();
    expect(host.requests.filter((r) => r.inputs.length > 0)).toEqual([
      { inputs: [{ id: '0', text: 'hello' }], purpose: 'document', model: 'acme/embed-2' },
    ]);
  });

  it("keeps today's behaviour for a new column, which has nothing to lose", async () => {
    const host = fakeHost((model) => model !== 'acme/embed-2');
    const { error, reports } = await run(
      [full, record(1, 'hello')],
      planOf(entry('body_embedding', { model: 'acme/embed-2', dimensions: 3 })),
      { host }
    );
    expect(error).toBeUndefined();
    expect(reports).toEqual([expect.objectContaining({ nullReason: 'model_unavailable' })]);
  });

  it('stops when the test text fails after the handshake, and tests each model once', async () => {
    const failing: ReturnType<typeof fakeHost> = fakeHost(
      (_model, call) => failing.requests[call - 1]!.inputs.length === 0
    );
    const plan = planOf(
      ...rebuildPlan().columns,
      ...rebuildPlan('model_mismatch').columns.map((column) => ({
        ...column,
        column: 'title_embedding',
        sourceColumn: 'title',
      }))
    );
    const { error, output } = await run([full, record(1, 'hello', 'hi')], plan, {
      host: failing,
      fields: BOTH,
    });
    expect(error).toMatchObject({ exitCode: 1 });
    expect(String(error)).toContain('a test text could not be embedded');
    expect(output).toEqual([]);
    expect(failing.requests.filter((r) => r.inputs.length > 0)).toHaveLength(1);
  });

  it('names the full refresh as the way out in a load that is no full refresh, when the column can be rebuilt', async () => {
    const messages = async (plan: VectorColumnPlan) =>
      (await run([schema, record(1, 'hello')], plan)).logs
        .filter((log) => log['event'] === 'embedding.vector_column')
        .map((log) => String(log['message']));
    for (const reason of ['label_missing', 'model_mismatch', 'foreign_comment'] as const) {
      expect((await messages(rebuildPlan(reason)))[0]).toContain(
        'A full refresh would build the column again with the instructed model'
      );
    }
    // A table with an ownership marker has no rebuild to name.
    const owned = rebuildPlan();
    delete owned.columns[0]!.fullRefresh;
    expect((await messages(owned))[0]).not.toContain('A full refresh would build');
  });

  it('puts no error text of the test request into the message', async () => {
    const host = fakeHost();
    const inner = host.fetch.getMockImplementation()!;
    host.fetch.mockImplementation(async (url, init) => {
      const body = JSON.parse(String(init?.body)) as { inputs: unknown[] };
      if (body.inputs.length > 0) throw new Error('connect ECONNREFUSED internal-host.example:443');
      return inner(url, init);
    });
    const { error } = await run([full, record(1, 'hello')], rebuildPlan(), { host });
    expect(error).toMatchObject({ exitCode: 1 });
    expect(String(error)).toContain('a test text could not be embedded');
    expect(String(error)).not.toContain('internal-host');
    expect(String(error)).not.toContain('ECONNREFUSED');
  });

  it('stops a move that keeps a column with the target label when the host refuses the target', async () => {
    const base = rebuildPlan().columns[0]!;
    const moveBase = {
      currentModel: 'acme/embed-1',
      currentDimensions: 2,
      targetModel: 'acme/embed-2',
      targetDimensions: 3,
      nextColumn: 'body_embedding__next',
      destinationStrategy: null,
    };
    const plan = planOf({
      ...base,
      model: 'acme/embed-1',
      dimensions: 2,
      label: 'matched',
      move: {
        ...moveBase,
        kind: 'fill',
        phase: 'conflict',
        reason: 'label_missing',
        needsFullRefresh: true,
        actions: [],
      },
      fullRefresh: {
        ...base.fullRefresh!,
        label: 'matched',
        move: {
          ...moveBase,
          kind: 'full_refresh',
          phase: 'ready',
          reason: null,
          needsFullRefresh: false,
          actions: [],
        },
      },
    });
    delete (plan.columns[0]!.fullRefresh as { rebuilt?: string }).rebuilt;
    const { error, output } = await run([full, record(1, 'hello')], plan, {
      host: fakeHost((model) => model !== 'acme/embed-2'),
    });
    expect(error).toMatchObject({ exitCode: 1 });
    expect(String(error)).toContain('nothing in table');
    expect(output).toEqual([]);
  });

  describe('a move that only drops the next column', () => {
    // The target's column is absent, the working column holds vectors, and the plan drops only
    // the leftover next column. The load then replaces the working column's vectors.
    const dropNextPlan = () => {
      const base = rebuildPlan().columns[0]!;
      const moveBase = {
        currentModel: 'acme/embed-1',
        currentDimensions: 2,
        targetModel: 'acme/embed-2',
        targetDimensions: 3,
        nextColumn: 'body_embedding__next',
        destinationStrategy: null,
      };
      const plan = planOf({
        ...base,
        model: 'acme/embed-1',
        dimensions: 2,
        label: 'written',
        move: {
          ...moveBase,
          kind: 'fill',
          phase: 'conflict',
          reason: 'label_missing',
          needsFullRefresh: true,
          actions: ['drop_next'],
        },
        fullRefresh: {
          ...base.fullRefresh!,
          label: 'written',
          move: {
            ...moveBase,
            kind: 'full_refresh',
            phase: 'ready',
            reason: null,
            needsFullRefresh: false,
            actions: ['drop_next'],
          },
        },
      });
      delete (plan.columns[0]!.fullRefresh as { rebuilt?: string }).rebuilt;
      return plan;
    };

    it('stops when the host refuses the target, before the table changes', async () => {
      const { error, output } = await run([full, record(1, 'hello')], dropNextPlan(), {
        host: fakeHost((model) => model !== 'acme/embed-2'),
      });
      expect(error).toMatchObject({ exitCode: 1 });
      expect(String(error)).toContain('nothing in table');
      expect(output).toEqual([]);
    });

    it('stops when the test text fails, before the table changes', async () => {
      const failing: ReturnType<typeof fakeHost> = fakeHost(
        (_model, call) => failing.requests[call - 1]!.inputs.length === 0
      );
      const { error, output } = await run([full, record(1, 'hello')], dropNextPlan(), {
        host: failing,
      });
      expect(error).toMatchObject({ exitCode: 1 });
      expect(String(error)).toContain('a test text could not be embedded');
      expect(output).toEqual([]);
    });
  });

  it('sends as many texts per request when it rebuilds an unlabelled column as in a normal load', async () => {
    const many = Array.from({ length: 7 }, (_, index) => record(index + 1, `text ${index}`));
    const sent = (host: ReturnType<typeof fakeHost>) =>
      host.requests.filter(
        (request) => request.inputs.length > 0 && request.inputs[0]!.text !== PROBE
      ).length;
    const normal = await run(
      [schema, ...many],
      planOf(entry('body_embedding', { model: 'acme/embed-2', dimensions: 3, label: 'matched' })),
      { host: fakeHost(() => true, { maxInputs: 100 }) }
    );
    const rebuilt = await run([full, ...many], rebuildPlan(), {
      host: fakeHost(() => true, { maxInputs: 100 }),
    });
    expect(normal.error).toBeUndefined();
    expect(rebuilt.error).toBeUndefined();
    expect(sent(normal.host)).toBe(1);
    expect(sent(rebuilt.host)).toBe(1);
  });

  it('stops before the second table when the host refused the model while the first loaded', async () => {
    // The handshake and the test text pass; the first rows are refused.
    const host = fakeHost((_model, call) => call <= 2, { maxInputs: 100 });
    const second = (message: Record<string, unknown>) => ({
      ...message,
      stream: 'docs2',
    });
    const base = rebuildPlan().columns[0]!;
    const plan = planOf(base, { ...base, stream: 'docs2', table: 'docs2' });
    const { error, output } = await run(
      [full, record(1, 'hello'), second(full), second(record(2, 'hello'))],
      plan,
      { host, config: { streams: { docs: [{ field: 'body' }], docs2: [{ field: 'body' }] } } }
    );
    expect(error).toMatchObject({ exitCode: 1 });
    expect(String(error)).toContain('nothing in table "docs2" changed');
    expect(output.filter((m) => m['type'] === 'SCHEMA').map((m) => m['stream'])).toEqual(['docs']);
  });

  it('cuts the test text to the host character limit', async () => {
    const host = fakeHost(() => true, { maxInputs: 1, maxInputCharacters: 8 });
    const { error } = await run([full, record(1, 'hello')], rebuildPlan(), { host });
    expect(error).toBeUndefined();
    const probes = host.requests.filter((request) => request.inputs[0]?.text.startsWith('Dogsled'));
    expect(probes.map((request) => request.inputs[0]!.text)).toEqual([PROBE.slice(0, 8)]);
  });

  it('proves a model once for several columns, and counts none of it', async () => {
    const plan = planOf(
      ...rebuildPlan().columns,
      ...rebuildPlan('model_mismatch').columns.map((column) => ({
        ...column,
        column: 'title_embedding',
        sourceColumn: 'title',
      }))
    );
    const { host, reports, error } = await run([full, record(1, 'hello', 'hi')], plan, {
      fields: BOTH,
    });
    expect(error).toBeUndefined();
    expect(
      host.requests.filter((r) => r.inputs.some((input) => input.text === PROBE))
    ).toHaveLength(1);
    expect(reports.map((report) => report['charactersEmbedded'])).toEqual([5, 2]);
  });

  it('finishes a move whose column was unlabelled, and says it rebuilt it', async () => {
    const base = rebuildPlan().columns[0]!;
    const plan = planOf({
      ...base,
      model: 'acme/embed-1',
      dimensions: 2,
      move: {
        kind: 'fill',
        currentModel: 'acme/embed-1',
        currentDimensions: 2,
        targetModel: 'acme/embed-2',
        targetDimensions: 3,
        phase: 'conflict',
        reason: 'label_missing',
        needsFullRefresh: false,
        nextColumn: 'body_embedding__next',
        destinationStrategy: null,
        actions: [],
      },
      fullRefresh: {
        ...base.fullRefresh!,
        move: {
          kind: 'full_refresh',
          currentModel: 'acme/embed-1',
          currentDimensions: 2,
          targetModel: 'acme/embed-2',
          targetDimensions: 3,
          phase: 'ready',
          reason: null,
          needsFullRefresh: false,
          nextColumn: 'body_embedding__next',
          destinationStrategy: null,
          actions: ['drop_column'],
        },
      },
    });
    const { reports, host, error } = await run([full, record(1, 'hello')], plan);
    expect(error).toBeUndefined();
    expect(reports).toEqual([
      expect.objectContaining({ label: 'written', rebuilt: 'label_missing', rowsEmbedded: 1 }),
    ]);
    expect(
      host.requests.filter((r) => r.inputs.some((input) => input.text === PROBE))
    ).toHaveLength(1);
  });
});
