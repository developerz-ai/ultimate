// A database that is away, as an agent reads it: met while the token was looked up, the call never
// began, and the answer says so. Met by a tool, it says when to come back and to look first.

import { describe, expect, test } from 'bun:test';
import { agentActor, UltimateError } from '@ultimat3/core';
import {
  defineHttpConfig,
  httpPipeline,
  httpRouter,
  memoryRateLimitStore,
  type RateLimitStore,
} from '@ultimat3/http';
import { mcpServer } from './server';
import { type McpHttpTransportInput, mcpHttpRoute } from './transport-http';

/** `@ultimat3/db`'s refusal, by what the surfaces read of it. */
const away = () =>
  new UltimateError({
    code: 'X_DB_UNAVAILABLE',
    cause: 'statement failed: select 1: Failed to connect to 10.0.0.7:5432',
    fix: 'DATABASE_URL=postgres://user@host:5432/database',
    retry: 'retryable',
    meta: { unsent: true, retryAfterSeconds: 5 },
  });

const lost = () =>
  new UltimateError({
    code: 'X_DB_UNAVAILABLE',
    cause: 'Connection closed',
    fix: 'x',
    meta: { unsent: false },
  });

const server = mcpServer({
  errorAudience: 'caller',
  tools: [
    {
      name: 'order',
      description: 'writes',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handle: () => Promise.reject(away()),
    },
  ],
});

/** One call over the endpoint as an app mounts it, and the answer on the wire. */
async function called(
  resolveToken: McpHttpTransportInput['resolveToken'],
  rateLimitStore?: RateLimitStore,
) {
  const route = mcpHttpRoute({ server, resolveToken, rateLimitStore });
  const pipeline = httpPipeline({
    table: httpRouter([
      {
        method: 'POST',
        path: '/mcp',
        meta: { name: 'mcp', auth: 'public' },
        handler: (request) => route.handle(request.raw, { address: '203.0.113.9' }),
      },
    ]),
    config: defineHttpConfig({ dev: false, buildId: null, rateLimit: { enabled: false } }),
  });
  const request = new Request('http://localhost/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer t' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'order', arguments: {} },
    }),
  });
  const response = await pipeline.handle(request, { role: 'web', ip: '203.0.113.9' });
  const body: unknown = await response.json();
  return { status: response.status, after: response.headers.get('retry-after'), body };
}

const agent = { actor: agentActor({ id: 'a' }), scopes: new Set<string>() };

describe('a database that is away', () => {
  test.each([
    ['its port is closed', away],
    ['its connection closed under the look', lost],
  ])('while the token is looked up, %s: 503, and nothing ran', async (_, error) => {
    const { status, after, body } = await called(() => Promise.reject(error()));
    expect({ status, after }).toEqual({ status: 503, after: '5' });
    expect(body).toMatchObject({
      status: 503,
      code: 'X_DB_UNAVAILABLE',
      retry: 'retryable',
      fix: 'nothing ran: send the same request again in 5 s',
    });
    expect(JSON.stringify(body)).not.toContain('10.0.0.7');
  });

  // A store of the app's own: the shipped one counts in this process while its database is away.
  test.each(['peek', 'take'] as const)(
    'while a limit is looked at (%s): 503, and nothing ran',
    async (method) => {
      const store = { ...memoryRateLimitStore(), [method]: () => Promise.reject(lost()) };
      const { status, after, body } = await called(() => agent, store);
      expect({ status, after }).toEqual({ status: 503, after: '5' });
      expect(body).toMatchObject({
        code: 'X_DB_UNAVAILABLE',
        retry: 'retryable',
        fix: 'nothing ran: send the same request again in 5 s',
      });
    },
  );

  test('in a tool: when to come back, and no word that nothing ran', async () => {
    const text = JSON.stringify((await called(() => agent)).body);
    expect(text).toContain(
      'send the same request again in 5 s; if it changes something, look first at what it has already done',
    );
    expect(text).not.toContain('nothing ran');
    expect(text).not.toContain('10.0.0.7');
  });
});
