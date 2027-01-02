// A web role whose database takes the connection and never says a word, as its callers read it: 503 and when
// to come back, where a pool that is full says one second and this says five. No server is needed for it,
// only one that is silent. The full pool, on a real one: `pool-full.live.test.ts`.

import { afterAll, describe, expect, test } from 'bun:test';
import { agentActor } from '@ultimat3/core';
import { postgresClient, sql, withTransaction } from '@ultimat3/db';
import { defineHttpConfig, httpPipeline, httpRouter, textResponse } from '@ultimat3/http';
import { mcpHttpRoute, mcpServer } from '@ultimat3/mcp';

describe('unit · a request whose database accepts no connection', () => {
  const silent = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data: () => undefined } });
  const client = postgresClient({
    url: `postgres://u:p@127.0.0.1:${String(silent.port)}/d`,
    role: 'web',
    profile: { max: 2, acquireTimeoutMs: 100 },
  });
  afterAll(async () => {
    // First, so that its connections end: the pool waits for them as it closes.
    silent.stop(true);
    await client.close();
  });
  const read = () => withTransaction((tx) => tx.query(sql`select 1`), { client });
  const mcp = mcpHttpRoute({
    server: mcpServer({ errorAudience: 'caller' }),
    resolveToken: async () => {
      await read();
      return { actor: agentActor({ id: 'a' }), scopes: new Set<string>() };
    },
  });
  const pipeline = httpPipeline({
    table: httpRouter([
      {
        method: 'GET',
        path: '/orders',
        meta: { name: 'orders', auth: 'public' },
        handler: async () => textResponse(JSON.stringify(await read())),
      },
      {
        method: 'POST',
        path: '/mcp',
        meta: { name: 'mcp', auth: 'public', rateLimitedBy: 'handler' },
        handler: (request) => mcp.handle(request.raw, { address: '203.0.113.9' }),
      },
    ]),
    config: defineHttpConfig({ dev: false, buildId: null, rateLimit: { enabled: false } }),
  });
  const ask = (path: string, method: 'GET' | 'POST') =>
    pipeline.handle(
      new Request(`http://localhost${path}`, {
        method,
        headers: { accept: 'application/json', authorization: 'Bearer t' },
        ...(method === 'GET' ? {} : { body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' }),
      }),
      { role: 'web', ip: '203.0.113.9' },
    );

  test.each([
    ['a page', '/orders', 'GET'],
    ['the agent endpoint, looking up who calls', '/mcp', 'POST'],
  ] as const)('%s: 503, and to come back in five seconds', async (_what, path, method) => {
    const answer = await ask(path, method);
    expect([answer.status, answer.headers.get('retry-after')]).toEqual([503, '5']);
    expect(await answer.json()).toMatchObject({ code: 'X_DB_POOL_EXHAUSTED', retry: 'retryable' });
  });
});
