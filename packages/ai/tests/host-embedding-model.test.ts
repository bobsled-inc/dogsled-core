import { describe, expect, it, vi } from 'vitest';

import { connectHostEmbedding, HostEmbeddingError } from '../src/index.js';

const URL = 'https://host.example/embed';
const TOKEN = 'synthetic-host-token';

interface Sent {
  inputs: Array<{ id: string; text: string }>;
  purpose: string;
  model?: string;
}

/** A host that embeds with `served` and answers 409 for any other requested model. */
function host(
  served: string | ((call: number) => string),
  refuse?: (call: number) => Response | undefined
) {
  const bodies: Sent[] = [];
  const fetchMock = vi.fn<typeof fetch>(async (_input, init = {}) => {
    const body = JSON.parse(String(init.body)) as Sent;
    bodies.push(body);
    const call = bodies.length;
    const refusal = refuse?.(call);
    if (refusal) return refusal;
    const id = typeof served === 'function' ? served(call) : served;
    return Response.json({
      model: { provider: 'acme', id, dimensions: 2 },
      results: body.inputs.map((input) => ({ id: input.id, embedding: [input.text.length, 1] })),
    });
  });
  return { fetch: fetchMock, bodies };
}

const connect = (fetchImplementation: typeof fetch, model?: string) =>
  connectHostEmbedding({
    url: URL,
    token: TOKEN,
    fetch: fetchImplementation,
    delay: async () => {},
    startTimeout: () => () => {},
    random: () => 0,
    ...(model === undefined ? {} : { model }),
  });

async function failure(promise: Promise<unknown>): Promise<HostEmbeddingError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason
  );
  expect(error).toBeInstanceOf(HostEmbeddingError);
  return error as HostEmbeddingError;
}

const unavailable = () => Response.json({ error: 'model_unavailable' }, { status: 409 });

describe('a requested model', () => {
  it('sends requests without a model key when none is requested', async () => {
    const fake = host('acme/embed-1');
    const connection = await connect(fake.fetch);
    await connection.embed(['a']);
    expect(fake.bodies.map((body) => JSON.stringify(body))).toEqual([
      '{"inputs":[],"purpose":"document"}',
      '{"inputs":[{"id":"0","text":"a"}],"purpose":"document"}',
    ]);
  });

  it('names the model in every request, the first one too', async () => {
    const fake = host('acme/embed-2');
    const connection = await connect(fake.fetch, 'acme/embed-2');
    expect(connection.model.id).toBe('acme/embed-2');
    await connection.embed(['a', 'b']);
    expect(fake.bodies).toEqual([
      { inputs: [], purpose: 'document', model: 'acme/embed-2' },
      {
        inputs: [
          { id: '0', text: 'a' },
          { id: '1', text: 'b' },
        ],
        purpose: 'document',
        model: 'acme/embed-2',
      },
    ]);
  });

  it('fails the first call when the host answers with another model', async () => {
    const error = await failure(connect(host('acme/embed-1').fetch, 'acme/embed-2'));
    expect(error.code).toBe('model_mismatch');
    expect(error.message).not.toContain('acme');
  });

  it('reports a 409 model_unavailable answer without a retry', async () => {
    const fake = host('acme/embed-1', unavailable);
    const error = await failure(connect(fake.fetch, 'acme/embed-2'));
    expect(error).toMatchObject({ code: 'model_unavailable', exitCode: 1 });
    expect(fake.bodies).toHaveLength(1);
  });

  it('reports a later 409 model_unavailable answer the same way', async () => {
    const fake = host('acme/embed-2', (call) => (call > 1 ? unavailable() : undefined));
    const connection = await connect(fake.fetch, 'acme/embed-2');
    expect((await failure(connection.embed(['a']))).code).toBe('model_unavailable');
  });

  it('treats any other 409 as an HTTP status and never echoes the body', async () => {
    const fake = host('acme/embed-1', () =>
      Response.json({ error: 'busy', detail: 'synthetic-secret' }, { status: 409 })
    );
    const error = await failure(connect(fake.fetch, 'acme/embed-2'));
    expect(error.code).toBe('http_status');
    expect(error.message).toBe('The host embedding request failed with HTTP status 409.');
    expect(error.message).not.toContain('synthetic-secret');
  });

  it('keeps a 409 without a requested model an HTTP status', async () => {
    const fake = host('acme/embed-1', unavailable);
    expect((await failure(connect(fake.fetch))).code).toBe('http_status');
  });

  it('reports a model change after the first call as model_changed', async () => {
    const fake = host((call) => (call === 1 ? 'acme/embed-2' : 'acme/embed-3'));
    const connection = await connect(fake.fetch, 'acme/embed-2');
    expect((await failure(connection.embed(['a']))).code).toBe('model_changed');
  });

  it.each(['', 'x'.repeat(201), 'modelé', 'line\nbreak'])(
    'refuses the model name %j before any request',
    async (model) => {
      const fake = host('acme/embed-1');
      const error = await failure(connect(fake.fetch, model));
      expect(error.code).toBe('invalid_config');
      expect(fake.bodies).toHaveLength(0);
    }
  );
});
