import { afterEach, describe, expect, it, vi } from 'vitest';

import { clearRuntimeAuthCaches } from '../../src/framework/runtime/index.js';
import { ExtractorClient } from '../../src/runtime/client.js';
import { DogsledRuntimeError } from '@bobsled-inc/protocol';

import { makeProvider, makeResource } from '../helpers/fixtures.js';

const TOKEN_URL = 'https://auth.example.com/oauth/token';

const oauth2Auth = {
  type: 'oauth2' as const,
  grant_type: 'client_credentials' as const,
  token_url: TOKEN_URL,
  client_id: 'my-id',
  client_secret: 'my-secret',
};

const resource = makeResource({ api: { endpoint: '/shares', method: 'GET' } });

function tokenStatus(status: number, retryAfter = '0'): Response {
  return new Response('', {
    status,
    statusText: `status ${status}`,
    headers: { 'retry-after': retryAfter },
  });
}

function stubTokenEndpoint(tokenResponses: Array<() => Response>) {
  const tokenCalls: number[] = [];
  const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
    if (String(input) === TOKEN_URL) {
      tokenCalls.push(Date.now());
      const next = tokenResponses.shift();
      if (!next) throw new Error('unexpected token request');
      return next();
    }
    const authorization = new Headers(init?.headers).get('authorization');
    return new Response(JSON.stringify({ authorization }), { status: 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, tokenCalls };
}

function minted(token: string): () => Response {
  return () =>
    new Response(JSON.stringify({ access_token: token, expires_in: 3600 }), { status: 200 });
}

function client(retry?: Record<string, unknown>): ExtractorClient {
  return new ExtractorClient({
    integration: makeProvider('https://api.example.com', {
      auth: oauth2Auth,
      ...(retry ? { retry } : {}),
    }),
  });
}

async function requestError(target: ExtractorClient): Promise<DogsledRuntimeError> {
  const error = await target.request({ operation: resource }).catch((value: unknown) => value);
  expect(error).toBeInstanceOf(DogsledRuntimeError);
  return error as DogsledRuntimeError;
}

describe('oauth2 token request failures', () => {
  afterEach(() => {
    clearRuntimeAuthCaches();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('retries a throttled token request and completes the read', async () => {
    const { tokenCalls } = stubTokenEndpoint([
      () => tokenStatus(429),
      () => tokenStatus(429),
      minted('fresh-token'),
    ]);

    const response = await client().request({ operation: resource });

    expect(response.data).toEqual({ authorization: 'Bearer fresh-token' });
    expect(tokenCalls).toHaveLength(3);
  });

  it.each([500, 502, 503, 504])('retries a token request that answers %i', async (status) => {
    const { tokenCalls } = stubTokenEndpoint([() => tokenStatus(status), minted('fresh-token')]);

    const response = await client().request({ operation: resource });

    expect(response.data).toEqual({ authorization: 'Bearer fresh-token' });
    expect(tokenCalls).toHaveLength(2);
  });

  it('reports an exhausted failing token endpoint as a retryable provider failure with its status', async () => {
    const { tokenCalls } = stubTokenEndpoint([() => tokenStatus(500), () => tokenStatus(500)]);

    const error = await requestError(client({ max_retries: 1 }));

    expect(tokenCalls).toHaveLength(2);
    expect(error).toMatchObject({
      kind: 'provider',
      code: 'EXTRACTOR_HTTP_AUTH_PROVIDER_FAILURE',
      retryable: true,
      providerStatus: 500,
    });
    expect(error.cause?.message).toBe('OAuth2 token request failed: 500 status 500');
  });

  it.each([400, 401, 403])(
    'reports a token endpoint that answers %i as an authentication failure without retrying',
    async (status) => {
      const { tokenCalls } = stubTokenEndpoint([() => tokenStatus(status)]);

      const error = await requestError(client());

      expect(tokenCalls).toHaveLength(1);
      expect(error).toMatchObject({
        kind: 'auth',
        code: 'EXTRACTOR_HTTP_AUTH_FAILURE',
        retryable: false,
      });
      expect(error.providerStatus).toBeUndefined();
      expect((error.cause as Error & { status?: number }).status).toBe(status);
    }
  );

  it('reports another token endpoint status as a non-retryable provider failure', async () => {
    const { tokenCalls } = stubTokenEndpoint([() => tokenStatus(404)]);

    const error = await requestError(client());

    expect(tokenCalls).toHaveLength(1);
    expect(error).toMatchObject({
      kind: 'provider',
      code: 'EXTRACTOR_HTTP_AUTH_PROVIDER_FAILURE',
      retryable: false,
      providerStatus: 404,
    });
  });

  it('stops retrying when Retry-After would pass the token deadline', async () => {
    const { tokenCalls } = stubTokenEndpoint([() => tokenStatus(503, '120')]);

    const error = await requestError(client());

    expect(tokenCalls).toHaveLength(1);
    expect(error).toMatchObject({ kind: 'provider', retryable: true, providerStatus: 503 });
  });

  it('backs off exponentially when the token endpoint sends no Retry-After', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const failure = () => new Response('', { status: 502, statusText: 'Bad Gateway' });
    const { tokenCalls } = stubTokenEndpoint([failure, failure, minted('fresh-token')]);

    const pending = client().request({ operation: resource });
    await vi.advanceTimersByTimeAsync(999);
    expect(tokenCalls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(tokenCalls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1999);
    expect(tokenCalls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);

    await expect(pending).resolves.toMatchObject({
      data: { authorization: 'Bearer fresh-token' },
    });
    expect(tokenCalls).toHaveLength(3);
  });

  it('reports an unreachable token endpoint as a retryable network failure', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')));

    const error = await requestError(client());

    expect(error).toMatchObject({
      kind: 'provider',
      code: 'EXTRACTOR_HTTP_NETWORK_FAILURE',
      retryable: true,
    });
  });

  describe('refresh grant', () => {
    function refreshClient(): ExtractorClient {
      return new ExtractorClient({
        integration: makeProvider('https://api.example.com', {
          auth: {
            type: 'oauth2' as const,
            grant_type: 'authorization_code' as const,
            token_url: TOKEN_URL,
            client_id: 'my-id',
            client_secret: 'my-secret',
            refresh_token: 'my-refresh',
          },
        }),
      });
    }

    function sentRefreshTokens(fetchMock: ReturnType<typeof vi.fn>): Array<string | null> {
      return fetchMock.mock.calls
        .filter(([input]) => String(input) === TOKEN_URL)
        .map(([, init]) =>
          new URLSearchParams((init as RequestInit).body as string).get('refresh_token')
        );
    }

    it.each([429, 503])(
      'sends the same refresh token again after the endpoint answers %i',
      async (status) => {
        const { fetchMock, tokenCalls } = stubTokenEndpoint([
          () => tokenStatus(status),
          minted('fresh-token'),
        ]);

        const response = await refreshClient().request({ operation: resource });

        expect(response.data).toEqual({ authorization: 'Bearer fresh-token' });
        expect(tokenCalls).toHaveLength(2);
        expect(sentRefreshTokens(fetchMock)).toEqual(['my-refresh', 'my-refresh']);
      }
    );

    it.each([500, 502, 504])(
      'does not send a refresh token again after the endpoint answers %i',
      async (status) => {
        const { tokenCalls } = stubTokenEndpoint([() => tokenStatus(status)]);

        const error = await requestError(refreshClient());

        expect(tokenCalls).toHaveLength(1);
        expect(error).toMatchObject({
          kind: 'provider',
          code: 'EXTRACTOR_HTTP_AUTH_PROVIDER_FAILURE',
          retryable: true,
          providerStatus: status,
        });
      }
    );
  });

  it('reports a token request that times out as a retryable timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_input: unknown, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          })
      )
    );

    const pending = requestError(client());
    await vi.advanceTimersByTimeAsync(30_000);
    const error = await pending;

    expect(error).toMatchObject({ kind: 'timeout', retryable: true });
  });
});
