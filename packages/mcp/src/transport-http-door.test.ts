// Every request to `POST /mcp` is let in by something before it costs anything: a look-up of a token, a
// body, a question to the store, an event. What a flood costs, of each kind of request, and that nobody
// whose token works is refused for it.

import { describe, expect, test } from 'bun:test';
import { agentActor, UltimateError } from '@ultimat3/core';
import { memoryRateLimitStore } from '@ultimat3/http';
import { HOME, OFFICE, PING, tally, world } from './transport-http-world-fixture';

const all = <T>(count: number, one: (n: number) => Promise<T>): Promise<T[]> =>
  Promise.all(Array.from({ length: count }, (_, n) => one(n)));

/** One turn of the event loop: whoever could go on has, and whoever waits for another still does. */
const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** A body that says whether anybody read it. */
function watched(): { readonly body: ReadableStream; readonly isRead: () => boolean } {
  let isRead = false;
  const body = new ReadableStream(
    {
      pull(controller) {
        isRead = true;
        controller.enqueue(new TextEncoder().encode(PING));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  return { body, isRead: () => isRead };
}

describe('tokens nobody has seen, all at once from one address', () => {
  test('wrong ones: no more are looked up than it has failures, and the rest cost nothing', async () => {
    const { asked, looked, charged, heard, status } = world();
    const answers = await all(500, (n) => status(`guess-${String(n)}`));
    expect(tally(answers)).toEqual({ 401: 3, 429: 497 });
    expect(asked).toHaveLength(3);
    // The next flood is told from memory: no token, no question to the store, no event.
    const before = [looked.length, charged.length, heard.length];
    expect(tally(await all(500, (n) => status(`more-${String(n)}`)))).toEqual({ 429: 500 });
    expect([looked.length, charged.length, heard.length]).toEqual(before);
    expect(asked).toHaveLength(3);
    expect(looked.length + charged.length).toBeLessThan(12);
    expect(heard.filter((event) => 'reason' in event && event.reason === 'throttled')).toHaveLength(
      1,
    );
  });

  // The morning of an office, or a hosted client after a deploy: nobody is known yet.
  test('right ones: all are served, and no more than that are looked up at a time', async () => {
    const { live, atOnce, status } = world({ lookup: turn });
    for (let n = 0; n < 150; n += 1)
      live.set(`new-${String(n)}`, agentActor({ id: `p${String(n)}` }));
    expect(tally(await all(150, (n) => status(`new-${String(n)}`)))).toEqual({ 200: 150 });
    expect(atOnce.most).toBe(3);
  });

  test('both: the wrong ones close it, and who was let in until then is served on', async () => {
    const { live, asked, status } = world();
    for (let n = 0; n < 40; n += 1)
      live.set(`new-${String(n)}`, agentActor({ id: `p${String(n)}` }));
    const answers = await all(80, (n) =>
      status(n % 2 === 0 ? `new-${String(n / 2)}` : `guess-${String(n)}`),
    );
    const counts = tally(answers);
    expect(counts[401]).toBe(3);
    expect(asked).toHaveLength(3 + (counts[200] ?? 0));
    for (let n = 0; n < 40; n += 1) {
      if (answers[n * 2] === 200) expect(await status(`new-${String(n)}`)).toBe(200);
    }
  });

  test('past a thousand that wait, the next is told to come back in a second', async () => {
    const go = Promise.withResolvers<void>();
    const { live, asked, send } = world({ lookup: () => go.promise });
    for (let n = 0; n < 1_010; n += 1)
      live.set(`t${String(n)}`, agentActor({ id: `p${String(n)}` }));
    const sent = all(1_010, (n) => send(`t${String(n)}`));
    await turn();
    expect(asked).toHaveLength(3);
    go.resolve();
    const answers = await sent;
    expect(tally(answers.map((answer) => answer.status))).toEqual({ 200: 1_003, 429: 7 });
    expect(answers.find((answer) => answer.status === 429)?.headers.get('retry-after')).toBe('1');
  });
});

describe('an address with no failure left', () => {
  test('reads on each 429 what it was held to, and is open again when that said', async () => {
    const { clock, send, status } = world();
    for (let guess = 0; guess < 3; guess += 1)
      expect(await status(`guess-${String(guess)}`)).toBe(401);
    for (let again = 0; again < 2; again += 1) {
      const { status: refused, headers } = await send(`more-${String(again)}`);
      const said = ['retry-after', 'ratelimit-limit', 'ratelimit-remaining', 'ratelimit-reset'];
      expect([refused, ...said.map((name) => headers.get(name))]).toEqual([
        429,
        '20',
        '3',
        '0',
        '20',
      ]);
    }
    clock.advance(19_000);
    expect(await status('ana')).toBe(429);
    clock.advance(1_000);
    expect(await status('ana')).toBe(200);
  });

  test('is not closed for an hour by a clock that is set back by one', async () => {
    const { clock, status } = world();
    for (let guess = 0; guess < 4; guess += 1) await status(`guess-${String(guess)}`);
    expect(await status('ana')).toBe(429);
    clock.set(clock.now().getTime() - 3_600_000);
    expect(await status('ana')).toBe(200);
  });
});

describe('a token this process knows', () => {
  test('is refused unread past four times its allowance, and that spends nothing of it', async () => {
    // Two reads and one write: twelve requests.
    const { asked, charged, clock, send, status } = world({ read: 2, write: 1 });
    await status('ana');
    const counted = tally(await all(12, () => status('ana')));
    expect(counted).toEqual({ 200: 1, 429: 11 });
    const before = [asked.length, charged.length];
    const { body, isRead } = watched();
    const answer = await send('ana', OFFICE, body);
    expect([answer.status, answer.headers.get('ratelimit-limit')]).toEqual([429, '12']);
    expect(await answer.json()).toMatchObject({
      code: 'X_MCP_RATE_LIMITED',
      cause: expect.stringContaining('this token has sent 12 requests in a minute'),
    });
    expect(isRead()).toBe(false);
    expect([asked.length, charged.length]).toEqual(before);
    // Another's is another's, and a minute later it is served.
    expect(await status('ben')).toBe(200);
    clock.advance(60_000);
    expect(await status('ana')).toBe(200);
  });

  test('a person’s is held the same way, and never spends what an agent of the same id may send', async () => {
    const { asked, status } = world({ read: 2, write: 1 });
    expect(await status('a-person')).toBe(403);
    expect(tally(await all(40, () => status('a-person')))).toEqual({ 403: 1, 429: 39 });
    expect(asked).toHaveLength(13);
    expect([await status('cleos-agent'), await status('cleos-agent')]).toEqual([200, 200]);
    expect(await status('cleos-agent')).toBe(429);
  });
});

describe('a page that is not this app’s', () => {
  const foreign = { origin: 'https://evil.test' };

  test('is held by its address, and its token is never read', async () => {
    const { asked, charged, heard, status } = world();
    const answers = await all(200, () => status('ana', OFFICE, PING, foreign));
    expect(tally(answers)).toEqual({ 403: 3, 429: 197 });
    expect(asked).toEqual([]);
    expect(heard).toHaveLength(4);
    expect(charged.length).toBeLessThan(6);
  });

  // Any page a person opens can send these. They must not close the office to everybody's next token.
  test('does not close its address to the tokens there, nor to those of another', async () => {
    const { status } = world();
    await all(50, () => status(null, OFFICE, PING, foreign));
    expect(await status('ana')).toBe(200);
    expect(await status('ben', HOME)).toBe(200);
  });
});

describe('a caller whose address nobody can tell', () => {
  test('is counted with all such, and the resolver is told that it is not known', async () => {
    const { from, status } = world();
    const answers = [];
    for (let guess = 0; guess < 5; guess += 1) {
      answers.push(await status(`guess-${String(guess)}`, { addressUnknown: true }));
    }
    expect(answers).toEqual([401, 401, 401, 429, 429]);
    expect(from).toEqual([null, null, null]);
    expect(await status('ana')).toBe(200);
  });
});

describe('a look-up that throws', () => {
  test('on a token of its own is a guess like any other', async () => {
    const broken = new RangeError('no such shape of token');
    const { asked, send, status } = world({
      lookup: async (token) => {
        if (token.startsWith('odd')) throw broken;
      },
    });
    const answers = await all(20, (n) =>
      send(`odd-${String(n)}`).then(
        ({ status: answered }) => answered,
        (error: unknown) => (error === broken ? 500 : 0),
      ),
    );
    expect(tally(answers)).toEqual({ 500: 3, 429: 17 });
    expect(asked).toHaveLength(3);
    expect(await status('ana')).toBe(429);
  });

  test('because the database is away is no guess, and who waits is told at once', async () => {
    const away = new UltimateError({
      code: 'X_DB_UNAVAILABLE',
      cause: 'away',
      fix: 'wait',
      meta: { unsent: true, retryAfterSeconds: 5 },
    });
    let isAway = true;
    const { asked, send, status } = world({
      lookup: async () => {
        if (isAway) throw away;
      },
    });
    const answers = await all(50, (n) => send(`t${String(n)}`).catch((error: unknown) => error));
    expect(new Set(answers)).toEqual(new Set([away]));
    expect(asked.length).toBeLessThan(10);
    isAway = false;
    expect(await status('ana')).toBe(200);
  });

  // The store is asked about the address and never about the token: whoever waits would hear the same, one
  // after the other, each after its own time-out.
  test('a store that cannot say: who waits hears it with the first, and is served once it can', async () => {
    const backing = memoryRateLimitStore();
    const down = new RangeError('the store is down');
    let isDown = true;
    const { asked, looked, send, status } = world({
      store: {
        ...backing,
        peek: async (...of) => {
          await turn();
          if (isDown) throw down;
          return backing.peek(...of);
        },
      },
    });
    const answers = await all(300, (n) => send(`t${String(n)}`).catch((error: unknown) => error));
    expect(new Set(answers)).toEqual(new Set([down]));
    // By the three that had a place, at once.
    expect(looked).toHaveLength(3);
    expect(asked).toEqual([]);
    isDown = false;
    expect(await status('ana')).toBe(200);
  });
});

describe('two replicas over one store', () => {
  // Each looks up what it finds left: to hold them to it together, the store would have to take a place
  // back. So a burst costs a replica the allowance at most, and no flood more than that.
  test('look up no more between them than the allowance of an address each', async () => {
    const store = memoryRateLimitStore();
    const replicas = [1, 2].map(() => world({ store, lookup: turn }));
    const flood = async (): Promise<number> => {
      const sent = replicas.map(({ status }) => all(200, (n) => status(`guess-${String(n)}`)));
      await Promise.all(sent);
      return replicas.reduce((sum, { asked }) => sum + asked.length, 0);
    };
    const first = await flood();
    expect(first).toBeGreaterThanOrEqual(3);
    expect(first).toBeLessThanOrEqual(6);
    expect(await flood()).toBe(first);
  });
});

describe('two endpoints over one store', () => {
  test('hold a caller each to its own numbers, and an address too', async () => {
    const store = memoryRateLimitStore();
    const app = world({ store, read: 2 });
    const admin = world({ store, read: 1, path: '/admin/mcp' });
    expect([await app.status('ana'), await app.status('ana')]).toEqual([200, 200]);
    expect([await admin.status('ana'), await admin.status('ana')]).toEqual([200, 429]);
    for (let guess = 0; guess < 4; guess += 1) await app.status(`guess-${String(guess)}`, HOME);
    expect(await admin.status('ben', HOME)).toBe(200);
  });

  test('one endpoint on two replicas is one allowance, of a caller and of an address', async () => {
    const store = memoryRateLimitStore();
    const [one, two] = [world({ store, read: 3 }), world({ store, read: 3 })];
    const answers = [];
    for (let n = 0; n < 2; n += 1) answers.push(await one.status('ana'), await two.status('ana'));
    expect(answers).toEqual([200, 200, 200, 429]);
    const guesses = [];
    for (let n = 0; n < 2; n += 1) {
      guesses.push(
        await one.status(`a-${String(n)}`, HOME),
        await two.status(`b-${String(n)}`, HOME),
      );
    }
    expect(guesses).toEqual([401, 401, 401, 429]);
  });
});
