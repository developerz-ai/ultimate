// A network many callers share, an office or a hosted client: what its failures cost a caller whose token
// works (nothing), and what such a caller is charged for instead (everything it sends).

import { describe, expect, test } from 'bun:test';
import { type Actor, agentActor, frozenClock, userActor } from '@ultimat3/core';
import { memoryRateLimitStore, type RateLimitStore } from '@ultimat3/http';
import { mcpServer } from './server';
import { mcpHttpRoute } from './transport-http';
import { failureMeter } from './transport-http-meters';

const OFFICE = { address: '203.0.113.7' };
const HOME = { address: '198.51.100.4' };

/** A route three failures close an address to, and who may come in: taken out of `live`, a token is revoked. */
function world(options: { readonly read?: number } = {}) {
  const live = new Map<string, Actor>([
    ['ana', agentActor({ id: 'ana' })],
    ['ben', agentActor({ id: 'ben' })],
    ['a-person', userActor({ id: 'cleo' })],
  ]);
  const asked: string[] = [];
  const looked: string[] = [];
  const backing = memoryRateLimitStore();
  const store: RateLimitStore = {
    ...backing,
    peek: (key, ...rest) => {
      looked.push(key);
      return backing.peek(key, ...rest);
    },
  };
  const route = mcpHttpRoute({
    server: mcpServer(),
    clock: frozenClock(1_700_000_000_000),
    rateLimitStore: store,
    rateLimits: { read: options.read ?? 120, write: 20, unauthenticated: 3 },
    bodyLimitBytes: 256,
    resolveToken: (token) => {
      asked.push(token);
      const actor = live.get(token);
      return actor === undefined ? null : { actor, scopes: new Set<string>() };
    },
  });
  const send = (
    token: string,
    from: { readonly address: string },
    body: string = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    headers: Record<string, string> = {},
  ) =>
    route.handle(
      new Request('http://local/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
          ...headers,
        },
        body,
      }),
      from,
    );
  const status = async (...sent: Parameters<typeof send>) => (await send(...sent)).status;
  /** Wrong tokens from `from`, until it is refused before its token is read. */
  const exhaust = async (from: { readonly address: string }) => {
    for (let guess = 0; guess < 3; guess += 1) {
      expect(await status(`guess-${String(guess)}`, from)).toBe(401);
    }
    expect(await status('guess-next', from)).toBe(429);
  };
  return { live, asked, looked, send, status, exhaust };
}

describe('the failures of a network', () => {
  test('do not refuse a caller whose token has worked there', async () => {
    const { asked, status, exhaust } = world();
    expect(await status('ana', OFFICE)).toBe(200);
    await exhaust(OFFICE);
    asked.length = 0;
    expect(await status('ana', OFFICE)).toBe(200);
    // Known is not signed in: the token is asked about on every call.
    expect(asked).toEqual(['ana']);
  });

  test('refuse one that is right and has not, there or only elsewhere: the 429 says nothing of a guess', async () => {
    const { asked, status, exhaust } = world();
    expect(await status('ana', HOME)).toBe(200);
    await exhaust(OFFICE);
    asked.length = 0;
    expect(await status('ana', OFFICE)).toBe(429);
    expect(await status('ben', OFFICE)).toBe(429);
    expect(asked).toEqual([]);
  });

  test('refuse one that worked and is over, after the one call that tells it so', async () => {
    const { live, asked, status, exhaust } = world();
    expect(await status('ana', OFFICE)).toBe(200);
    await exhaust(OFFICE);
    live.delete('ana');
    asked.length = 0;
    // A 401 and not a 429: the one sends a client for a new token, the other has it wait.
    expect(await status('ana', OFFICE)).toBe(401);
    expect(await status('ana', OFFICE)).toBe(429);
    expect(asked).toEqual(['ana']);
  });

  // Every hour, for each caller of a hosted client: the old token once, then a new one nobody has seen.
  test('do not count a token that ran out: the next one is let in', async () => {
    const { live, status } = world();
    for (let hour = 0; hour < 6; hour += 1) {
      const token = `ana-${String(hour)}`;
      live.set(token, agentActor({ id: 'ana' }));
      expect(await status(token, OFFICE)).toBe(200);
      live.delete(token);
      expect(await status(token, OFFICE)).toBe(401);
    }
    // And sent again it is a wrong token like any other.
    const again = [0, 1, 2, 3].map((hour) => status(`ana-${String(hour)}`, OFFICE));
    expect(await Promise.all(again)).toEqual([401, 401, 401, 429]);
  });

  test('are not looked up for a caller that is known there', async () => {
    const { looked, status } = world();
    for (let call = 0; call < 4; call += 1) expect(await status('ana', OFFICE)).toBe(200);
    expect(looked).toHaveLength(1);
  });
});

describe('the tokens known to an address', () => {
  test('are bounded, and the one unused the longest is the first to go', async () => {
    const meter = failureMeter(
      { store: memoryRateLimitStore(), clock: frozenClock(0), audience: 'caller' },
      { capacity: 1, refillPerSecond: 0.000_1 },
    );
    const { address } = OFFICE;
    for (let n = 0; n < 10_000; n += 1) meter.worked(address, `token-${String(n)}`);
    meter.worked(address, 'token-0');
    meter.worked(address, 'one-more');
    await meter.spend(address, null);
    const open = async (token: string) => (await meter.refusing(address, token)) === undefined;
    expect(await Promise.all(['token-0', 'token-1', 'token-2', 'one-more'].map(open))).toEqual([
      true,
      false,
      true,
      true,
    ]);
  });
});

describe('a caller with a token pays for what it sends, whatever that is', () => {
  const modern = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/list',
    params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } },
  });
  test.each([
    ['no JSON', 'ana', '{not json', 400],
    ['more than the cap', 'ana', 'x'.repeat(300), 413],
    ['a body its headers do not name', 'ana', modern, 400],
    ['a token of a person and no agent', 'a-person', '{}', 403],
  ] as const)('%s', async (_what, token, body, refused) => {
    const { status } = world({ read: 2 });
    const answers = [
      await status(token, OFFICE, body),
      await status(token, OFFICE, body),
      await status(token, OFFICE, body),
    ];
    expect(answers).toEqual([refused, refused, 429]);
    // Its own allowance and nobody else's.
    expect(await status('ben', OFFICE)).toBe(200);
  });

  test('and reads on each answer what is left of it', async () => {
    const { send } = world({ read: 2 });
    const left: (string | null)[] = [];
    for (let call = 0; call < 3; call += 1) {
      const { headers } = await send('ana', OFFICE);
      expect(headers.get('ratelimit-limit')).toBe('2');
      left.push(headers.get('ratelimit-remaining'));
    }
    expect(left).toEqual(['1', '0', '0']);
    // A stranger is told what is left of the failures of its address.
    expect((await send('guess', OFFICE)).headers.get('ratelimit-remaining')).toBe('2');
  });
});
