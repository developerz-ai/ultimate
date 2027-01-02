// A database that is away, as an agent reads it: met while the token was looked up, the call never
// began, and the answer says so. Met by a tool, it says when to come back and to look first.

import { describe, expect, test } from 'bun:test';
import { agentActor, UltimateError } from '@ultimat3/core';
import { toProblem } from '@ultimat3/http';
import { mcpServer } from './server';
import { mcpHttpRoute } from './transport-http';

/** `@ultimat3/db`'s refusal, by what the surfaces read of it. */
const away = () =>
  new UltimateError({
    code: 'X_DB_UNAVAILABLE',
    cause: 'statement failed: select 1: Failed to connect to 10.0.0.7:5432',
    fix: 'DATABASE_URL=postgres://user@host:5432/database',
    retry: 'retryable',
    meta: { unsent: true, retryAfterSeconds: 5 },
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

const call = () =>
  new Request('http://local/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer t' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'order', arguments: {} },
    }),
  });

describe('a database that is away', () => {
  test('while the token is looked up: 503, and nothing ran', async () => {
    const route = mcpHttpRoute({ server, resolveToken: () => Promise.reject(away()) });
    const thrown = await route.handle(call()).then(
      () => expect.unreachable('the call was let in'),
      (error: unknown) => error,
    );
    expect(toProblem(thrown)).toMatchObject({
      status: 503,
      code: 'X_DB_UNAVAILABLE',
      retry: 'retryable',
      fix: 'nothing ran: send the same request again in 5 s',
    });
  });

  test('in a tool: when to come back, and no word that nothing ran', async () => {
    const route = mcpHttpRoute({
      server,
      resolveToken: () => ({ actor: agentActor({ id: 'a' }), scopes: new Set() }),
    });
    const text = JSON.stringify(await (await route.handle(call())).json());
    expect(text).toContain(
      'send the same request again in 5 s; if it changes something, look first at what it has already done',
    );
    expect(text).not.toContain('nothing ran');
    expect(text).not.toContain('10.0.0.7');
  });
});
