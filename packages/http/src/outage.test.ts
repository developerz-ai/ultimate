// A database that is away, as a caller over HTTP reads it: 503 and when to come back, "nothing ran"
// only where the handler had not begun, and no promise at all for a statement that may have run.

import { describe, expect, test } from 'bun:test';
import { type Actor, UltimateError } from '@ultimat3/core';
import { defineHttpConfig } from './config';
import { httpPipeline } from './pipeline';
import { textResponse } from './response';
import { httpRouter } from './router';

/** `@ultimat3/db`'s refusals, by what this package reads of them. */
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
/** No outage: a deployment without its url, which no second request mends. */
const unset = () =>
  new UltimateError({ code: 'X_DB_UNAVAILABLE', cause: 'DATABASE_URL is not set', fix: 'x' });

async function answer(at: 'the session' | 'the policy' | 'the handler', error: unknown) {
  const pipeline = httpPipeline({
    table: httpRouter([
      {
        method: 'POST',
        path: '/orders',
        meta: { name: 'orders', auth: 'public', policy: 'order.create' },
        handler: () => {
          if (at === 'the handler') throw error;
          return textResponse('ok');
        },
      },
    ]),
    config: defineHttpConfig({ dev: false, buildId: null, rateLimit: { enabled: false } }),
    hooks: {
      authenticate: (): Actor | null => {
        if (at === 'the session') throw error;
        return null;
      },
      authorize: () => {
        if (at === 'the policy') throw error;
        return { allowed: true };
      },
    },
  });
  const response = await pipeline.handle(
    new Request('http://localhost/orders', {
      method: 'POST',
      headers: { accept: 'application/json' },
    }),
    { role: 'web', ip: '203.0.113.9' },
  );
  const body = (await response.json()) as Record<string, unknown>;
  return { status: response.status, after: response.headers.get('retry-after'), body };
}

describe('a database that is away', () => {
  test.each([
    ['its port is closed', away],
    ['its connection closed under the look at the session', lost],
  ])('before the handler, %s: 503, when to come back, and that nothing ran', async (_, error) => {
    const { status, after, body } = await answer('the session', error());
    expect({ status, after }).toEqual({ status: 503, after: '5' });
    expect(body).toMatchObject({
      code: 'X_DB_UNAVAILABLE',
      status: 503,
      retry: 'retryable',
      fix: 'nothing ran: send the same request again in 5 s',
    });
    expect(body['title']).not.toBe('unhandled server error');
    // Where the database is stays this process's business.
    expect(JSON.stringify(body)).not.toContain('10.0.0.7');
  });

  // A policy is the app's own code: it may have recorded who asked before the connection went.
  test.each(['the policy', 'the handler'] as const)(
    'in %s: 503 as well, and no word that nothing ran',
    async (at) => {
      const { status, after, body } = await answer(at, away());
      expect({ status, after }).toEqual({ status: 503, after: '5' });
      expect(body).toMatchObject({
        retry: 'retryable',
        fix: 'send the same request again in 5 s; if it changes something, look first at what it has already done',
      });
    },
  );

  test('one error object met by two requests tells each of them what is true of it', async () => {
    const shared = lost();
    expect((await answer('the session', shared)).status).toBe(503);
    const { status, after, body } = await answer('the handler', shared);
    expect({ status, after, retry: body['retry'] }).toEqual({
      status: 500,
      after: null,
      retry: 'terminal',
    });
  });

  test.each([
    ['a statement that may have run', 'the handler', lost],
    ['one of a policy', 'the policy', lost],
    ['a url that is not set', 'the session', unset],
  ] as const)('%s promises nothing, as before', async (_, at, error) => {
    const { status, after, body } = await answer(at, error());
    expect({ status, after }).toEqual({ status: 500, after: null });
    expect(body['retry']).toBe('terminal');
  });
});
