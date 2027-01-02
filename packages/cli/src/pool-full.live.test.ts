// A web role whose database has no connection to give, as its callers read it, over HTTP and over `/mcp`:
// the server is full and not broken, so 503 and when to come back. On a real pool of one.
//
// Skips unless `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { agentActor } from '@ultimat3/core';
import { postgresClient, sql } from '@ultimat3/db';
import { defineHttpConfig, httpPipeline, httpRouter, textResponse } from '@ultimat3/http';
import { mcpHttpRoute, mcpServer, textResult } from '@ultimat3/mcp';

const url = Bun.env['TEST_DATABASE_URL'] ?? '';

describe.skipIf(url === '')('live · a request that finds no connection', () => {
  const client = postgresClient({
    url,
    role: 'web',
    profile: { max: 1, acquireTimeoutMs: 100 },
  });
  const read = () => client.query(sql`select 1`);
  // The one connection, opened before anybody is timed: on a busy machine that alone takes longer than
  // the 100 ms a caller waits here.
  beforeAll(read);
  afterAll(() => client.close());

  const mcp = mcpHttpRoute({
    server: mcpServer({
      errorAudience: 'caller',
      tools: [
        {
          name: 'read',
          description: 'reads',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          handle: async () => textResult(JSON.stringify(await read())),
        },
      ],
    }),
    // A token is a row, as an app's are: `stored` is looked up there, `held` in this process.
    resolveToken: async (token) => {
      if (token === 'stored') await read();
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
        handler: (request) => mcp.handle(request.raw),
      },
    ]),
    config: defineHttpConfig({ dev: false, buildId: null, rateLimit: { enabled: false } }),
  });
  const ask = (path: string, token?: string) =>
    pipeline.handle(
      new Request(`http://localhost${path}`, {
        headers: { accept: 'application/json', authorization: `Bearer ${token ?? ''}` },
        ...(token === undefined
          ? {}
          : {
              method: 'POST',
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/call',
                params: { name: 'read', arguments: {} },
              }),
            }),
      }),
      { role: 'web', ip: '203.0.113.9' },
    );

  test('is told 503 and when to come back, and is served once one is free', async () => {
    const busy = await client.reserve();
    try {
      const page = await ask('/orders');
      expect([page.status, page.headers.get('retry-after')]).toEqual([503, '1']);
      expect(await page.json()).toMatchObject({ code: 'X_DB_POOL_EXHAUSTED', retry: 'retryable' });

      const call = await ask('/mcp', 'stored');
      expect([call.status, call.headers.get('retry-after')]).toEqual([503, '1']);
      expect(await call.json()).toMatchObject({
        fix: 'nothing ran: send the same request again in 1 s',
      });

      // Met inside a tool, an answer of the protocol: its text says the same.
      const ran = await ask('/mcp', 'held');
      expect(ran.status).toBe(200);
      expect(await ran.text()).toContain('send the same request again in 1 s');
    } finally {
      busy.release();
    }
    expect((await ask('/orders')).status).toBe(200);
  });
});
