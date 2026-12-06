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
