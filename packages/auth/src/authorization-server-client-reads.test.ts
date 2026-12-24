// One metadata document is read for everybody who names its client, so what happens to the request
// that started the read is that request's alone: a hang-up or a spent bucket refuses nobody else. And
// a host that could not be read says nothing about its client, which keeps the document last read.

import { describe, expect, test } from 'bun:test';
import { ctxOf, isUltimateError, runWithContext } from '@ultimat3/core';
import type { OutboundFetch } from '@ultimat3/core/outbound';
import type { AuthorizationServer } from './authorization-server';
import { authorizeUrl, pkce, post, REDIRECT, serverFixture } from './authorization-server-fixture';

const DOC_ID = 'https://client.example/oauth/client.json';
const publicDns = async () => ['93.184.216.34'];
const document = { client_id: DOC_ID, client_name: 'Doc client', redirect_uris: [REDIRECT] };

const MINUTE = 60_000;
const TTL = 5 * MINUTE;

/** The consent page's read of the client, by the caller at `callerKey`. */
const consent = (server: AuthorizationServer, callerKey: string) =>
  server.readRequest(authorizeUrl(DOC_ID, pkce().challenge, { scope: 'read' }), { callerKey });

/** What a refresh answers: `invalid_grant` for a client that is known, `invalid_client` for none. */
const refresh = async (server: AuthorizationServer): Promise<unknown> =>
  (
    await post(server, '/oauth/token', {
      grant_type: 'refresh_token',
      refresh_token: 'x',
      client_id: DOC_ID,
    })
  ).body['error'];

/** A host whose answer the test changes between reads, counting them. */
type Answer = () => Response | Promise<Response>;
const host = (first: Answer) => {
  const at = { calls: 0, answer: first };
  const fetch: OutboundFetch = async () => {
    at.calls += 1;
    return at.answer();
  };
  return { at, fetch };
};
const good = () => Response.json(document);

describe('a metadata read several callers share', () => {
  test('outlives the request that started it: a closed consent page leaves the client known', async () => {
    const hangup = new AbortController();
    let calls = 0;
    const { server, clock } = await serverFixture({
      resolveHost: publicDns,
      fetch: async (_url, init) => {
        calls += 1;
        hangup.abort();
        await new Promise((resolve) => setImmediate(resolve));
        init.signal?.throwIfAborted();
        return good();
      },
    });
    const closed = runWithContext(ctxOf({ signal: hangup.signal }), () =>
      consent(server, 'visitor').catch(() => undefined),
    );
    const joined = consent(server, 'somebody-else');
    expect((await joined).ok).toBe(true);
    await closed;
    clock.advance(MINUTE);
    expect(await refresh(server)).toBe('invalid_grant');
    expect(calls).toBe(1);
  });

  test('a caller whose own bucket is spent is refused alone', async () => {
    const { at, fetch } = host(good);
    const { server } = await serverFixture({ resolveHost: publicDns, fetch });
    for (let n = 0; n < 10; n += 1) {
      await server.readRequest(authorizeUrl(`https://other.example/${n}`, pkce().challenge), {
        callerKey: 'spent',
      });
    }
    at.calls = 0;
    const leader = consent(server, 'spent').catch((error: unknown) => error);
    const joined = consent(server, 'fresh');
    expect(await leader).toMatchObject({ code: 'X_ACCOUNT_LOCKED' });
    expect((await joined).ok).toBe(true);
    expect(at.calls).toBe(1);
    // Joiners with no budget of their own are refused as they would be alone, and it ends there.
    const spent = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        server.readRequest(authorizeUrl('https://other.example/new', pkce().challenge), {
          callerKey: 'spent',
        }),
      ),
    );
    expect(
      spent.map((one) =>
        one.status === 'rejected' && isUltimateError(one.reason) ? one.reason.code : one.status,
      ),
    ).toEqual(Array.from({ length: 5 }, () => 'X_ACCOUNT_LOCKED'));
  });
});

describe('a metadata document that could not be read', () => {
  const failures: Readonly<Record<string, Answer>> = {
    'the host answers 503': () => new Response('busy', { status: 503 }),
    'the host throttles': () =>
      new Response('slow down', { status: 429, headers: { 'retry-after': '1' } }),
    'nothing answers': () => Promise.reject(new TypeError('fetch failed')),
  };
  for (const [name, failing] of Object.entries(failures)) {
    test(`keeps the client it named while ${name}, for an hour, asked twice a minute`, async () => {
      const { at, fetch } = host(good);
      const { server, clock } = await serverFixture({ resolveHost: publicDns, fetch });
      expect(await refresh(server)).toBe('invalid_grant');
      at.answer = failing;
      clock.advance(TTL);
      expect(await refresh(server)).toBe('invalid_grant');
      expect(await refresh(server)).toBe('invalid_grant');
      expect(at.calls).toBe(2);
      clock.advance(30_000);
      expect(await refresh(server)).toBe('invalid_grant');
      expect(at.calls).toBe(3);
      // The hour runs from the last good read, whatever was tried since.
      clock.advance(60 * MINUTE);
      expect(await refresh(server)).toBe('invalid_client');
      at.answer = good;
      clock.advance(30_000);
      expect(await refresh(server)).toBe('invalid_grant');
    });
  }

  test('and was never read before is an unknown client for seconds, not minutes', async () => {
    const { at, fetch } = host(() => new Response('busy', { status: 503 }));
    const { server, clock } = await serverFixture({ resolveHost: publicDns, fetch });
    expect(await refresh(server)).toBe('invalid_client');
    at.answer = good;
    clock.advance(29_000);
    expect(await refresh(server)).toBe('invalid_client');
    expect(at.calls).toBe(1);
    clock.advance(1_000);
    expect(await refresh(server)).toBe('invalid_grant');
  });

  const withdrawn: Readonly<Record<string, () => Response>> = {
    'the host answers 404': () => new Response('gone', { status: 404 }),
    'the document names another client': () =>
      Response.json({ ...document, client_id: 'https://client.example/other.json' }),
    'the document is not JSON': () => new Response('<html>'),
  };
  for (const [name, answer] of Object.entries(withdrawn)) {
    test(`is not one that was withdrawn: once ${name}, the client is unknown`, async () => {
      const { at, fetch } = host(good);
      const { server, clock } = await serverFixture({ resolveHost: publicDns, fetch });
      expect(await refresh(server)).toBe('invalid_grant');
      at.answer = answer;
      clock.advance(TTL);
      expect(await refresh(server)).toBe('invalid_client');
    });
  }
});
