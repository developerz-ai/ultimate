// A network many callers share, an office or a hosted client: what its failures cost a caller whose token
// works (nothing), and what such a caller is charged for instead (everything it sends).

import { describe, expect, test } from 'bun:test';
import { agentActor, frozenClock } from '@ultimat3/core';
import { memoryRateLimitStore } from '@ultimat3/http';
import { mcpDoor } from './transport-http-door';
import { HOME, OFFICE, world as open, type WorldOptions } from './transport-http-world-fixture';

function world(options: WorldOptions = {}) {
  const opened = open(options);
  /** Wrong tokens from `from`, until it is refused before its token is read. */
  const exhaust = async (from: { readonly address: string }) => {
    for (let guess = 0; guess < 3; guess += 1) {
      expect(await opened.status(`guess-${String(guess)}`, from)).toBe(401);
    }
    expect(await opened.status('guess-next', from)).toBe(429);
  };
  return { ...opened, exhaust };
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
    const bucket = { capacity: 1, refillPerSecond: 0.000_1 };
    const door = mcpDoor(
      { scope: 'mcp', store: memoryRateLimitStore(), clock: frozenClock(0), audience: 'caller' },
      bucket,
      { capacity: 9, refillPerSecond: 1 },
    );
    const { address } = OFFICE;
    const come = async (token: string): Promise<boolean> => {
      const place = await door.admit(address, token);
      if ('answer' in place) return false;
      place.worked();
      return true;
    };
    for (let n = 0; n < 10_000; n += 1) await come(`token-${String(n)}`);
    await come('token-0');
    await come('one-more');
    await door.refuse('no-token', address, new Response());
    const answers = [];
    for (const token of ['token-0', 'token-1', 'token-2', 'one-more'])
      answers.push(await come(token));
    expect(answers).toEqual([true, false, true, true]);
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
