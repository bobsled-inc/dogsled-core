import { afterEach, describe, expect, it, vi } from 'vitest';

import { resetDnsLookupForTests, setDnsLookupForTests } from '../../src/framework/core/index.js';
import { McpExtractorClient } from '../../src/runtime/mcp-client.js';
import { clearOAuth2TokenCache } from '../../src/runtime/mcp-oauth2.js';
import { DogsledRuntimeError } from '@bobsled-inc/protocol';

import type { IntegrationSpec } from '../../src/types/index.js';

const TOKEN_URL = 'https://auth.example.com/oauth/token';
const MCP_URL = 'https://mcp.example.com/mcp';

const operation = { input: {}, tool: { tool_name: 'list_items' } };

function client(): McpExtractorClient {
  return new McpExtractorClient({
    integration: {
      spec_version: '1',
      type: 'integration',
      name: 'oauth_mcp',
      transport: {
        type: 'mcp_http',
        url: MCP_URL,
        retry: { max_retries: 2 },
        auth: {
          type: 'oauth2',
          token_url: TOKEN_URL,
          client_id: 'client',
          client_secret: 'secret',
        },
      },
    } as IntegrationSpec,
  });
}

function stubServers(tokenResponses: Array<() => Response>) {
  const tokenCalls: number[] = [];
  const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === TOKEN_URL) {
      tokenCalls.push(Date.now());
      const next = tokenResponses.shift();
      if (!next) throw new Error('unexpected token request');
      return next();
    }
    if ((init?.method ?? 'GET') !== 'POST') return new Response(null, { status: 405 });
    const message = JSON.parse(String(init?.body)) as {
      id?: number;
      method: string;
      params?: { protocolVersion?: string };
    };
    if (message.id === undefined) return new Response(null, { status: 202 });
    const result =
      message.method === 'initialize'
        ? {
            protocolVersion: message.params?.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'fixture', version: '1.0.0' },
          }
        : { content: [{ type: 'text', text: JSON.stringify({ items: [1, 2] }) }] };
    return Response.json({ jsonrpc: '2.0', id: message.id, result });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { tokenCalls };
}

function tokenStatus(status: number): () => Response {
  return () => new Response(null, { status, statusText: `status ${status}` });
}

function minted(): Response {
  return Response.json({ access_token: 'fresh-token', expires_in: 3600 });
}

describe('MCP oauth2 token request failures', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    resetDnsLookupForTests();
    clearOAuth2TokenCache();
  });

  it.each([429, 500, 503])(
    'retries a tool call whose token request answered %i',
    async (status) => {
      setDnsLookupForTests(async () => ({ address: '93.184.216.34', family: 4 }));
      const { tokenCalls } = stubServers([tokenStatus(status), minted]);
      const target = client();

      await expect(target.callTool({ operation })).resolves.toEqual({ items: [1, 2] });
      expect(tokenCalls).toHaveLength(2);
      await target.close();
    }
  );

  it('sends the token request again on the next call after a failed connection', async () => {
    setDnsLookupForTests(async () => ({ address: '93.184.216.34', family: 4 }));
    const { tokenCalls } = stubServers([tokenStatus(401), minted]);
    const target = client();

    await expect(target.callTool({ operation })).rejects.toMatchObject({ providerStatus: 401 });
    await expect(target.callTool({ operation })).resolves.toEqual({ items: [1, 2] });
    expect(tokenCalls).toHaveLength(2);
    await target.close();
  });

  it.each([400, 401, 403])(
    'fails a tool call whose token request answered %i without retrying',
    async (status) => {
      setDnsLookupForTests(async () => ({ address: '93.184.216.34', family: 4 }));
      const { tokenCalls } = stubServers([tokenStatus(status)]);

      const error = await client()
        .callTool({ operation })
        .catch((cause: unknown) => cause);

      expect(error).toBeInstanceOf(DogsledRuntimeError);
      expect(error).toMatchObject({ retryable: false, providerStatus: status });
      expect(tokenCalls).toHaveLength(1);
    }
  );
});
