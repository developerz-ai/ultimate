// The queue's one promise (`page-outbox.ts`): a write a person made is saved once, or they are told it
// was not, or that it may have been. Each case is a way an answer goes missing, against a server that
// remembers a key for a day: asked again within it, the write is one write; past it, it would be two.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { rescope } from '@ultimat3/core/page';
import { REPLAYED } from './outbox-verdict';
import {
  dropped,
  HOUR_MS,
  MINUTE_MS,
  note,
  outboxWorld,
  problem,
  settle,
  silent,
  type World,
} from './outbox-world-fixture';

let world: World;

beforeEach(() => {
  world = outboxWorld();
});

afterEach(() => {
  world.restore();
  for (const key of ['ultimate.client', 'ultimate.outbox-locks']) {
    Reflect.deleteProperty(globalThis, Symbol.for(key));
  }
});

const IN_DOUBT = { mayHaveLanded: true } as const;
type Answers = World['answer'];
const works: Answers = (_key, commit) => commit();
/** The server saves it, and this is all the page hears. */
const savedAnd =
  (heard: () => Response | Promise<Response>): Answers =>
  (_key, commit) => {
    commit();
    return heard();
  };

describe('a write the server saved, and whose answer never came', () => {
  const LOST: readonly (readonly [string, () => Response | Promise<Response>])[] = [
    ['the connection died', dropped],
    ['the server said 504 after its commit', () => problem(504, 'X_TIMEOUT')],
    ["a gateway's 502", () => new Response('bad gateway', { status: 502 })],
    ['nobody said anything for a minute', silent],
    [
      "a proxy's 503 that names when to come back",
      () => new Response('<h1>back soon</h1>', { status: 503, headers: { 'retry-after': '120' } }),
    ],
    ["a proxy's 408", () => new Response('late', { status: 408 })],
  ];

  for (const [what, lose] of LOST) {
    test(`${what}: asked again the same day, it is one write`, async () => {
      const { outbox } = await world.tab();
      await outbox.enqueue(note('n1'));
      await outbox.enqueue(note('n2'));
      world.answer = (key, commit) => (key === 'n1' ? savedAnd(lose)(key, commit) : commit());
      void outbox.replay().catch(() => undefined);
      await world.idle(2 * MINUTE_MS);
      world.answer = works;
      world.asleep(20 * HOUR_MS);
      await world.idle(HOUR_MS);
      expect(world.saved).toEqual(['n1', 'n2']);
      expect([outbox.size, outbox.refused().length]).toEqual([0, 0]);
    });

    test(`${what}: a day later it is never sent again, and the person is told it may be there`, async () => {
      const { outbox, warned } = await world.tab();
      await outbox.enqueue(note('n1'));
      await outbox.enqueue(note('n2'));
      world.answer = (key, commit) => (key === 'n1' ? savedAnd(lose)(key, commit) : commit());
      void outbox.replay().catch(() => undefined);
      await world.idle(2 * MINUTE_MS);
      world.answer = works;
      const asked = world.posts.filter((one) => one.key === 'n1').length;
      world.asleep(25 * HOUR_MS);
      await world.idle(HOUR_MS);
      expect(world.posts.filter((one) => one.key === 'n1')).toHaveLength(asked);
      expect(world.saved).toEqual(['n1', 'n2']);
      expect(outbox.refused()).toMatchObject([{ ...note('n1'), ...IN_DOUBT }]);
      expect(outbox.size).toBe(0);
      expect(warned.length).toBeGreaterThan(0);
    });
  }

  test("somebody else's page to everything, for good: said once, and it holds the queue for a day", async () => {
    const { outbox, warned } = await world.tab();
    await outbox.enqueue(note('n1'));
    await outbox.enqueue(note('n2'));
    world.answer = savedAnd(() => new Response('<h1>back soon</h1>'));
    await outbox.replay();
    await world.idle(12 * HOUR_MS);
    expect(outbox.size).toBe(2);
    expect(warned).toEqual(['X_CLIENT_TRANSPORT_FAILED']);
    world.answer = works;
    world.asleep(13 * HOUR_MS);
    await outbox.replay();
    expect(world.saved).toEqual(['n1', 'n2']);
    expect(outbox.refused()).toMatchObject([{ key: 'n1', ...IN_DOUBT }]);
    expect(warned).toHaveLength(2);
  });

  test('while it is on the wire another tab reads it as waiting, and as gone once it is saved', async () => {
    const [first, second] = [await world.tab(), await world.tab()];
    await first.outbox.enqueue(note('n1'));
    let answered: () => void = () => undefined;
    world.answer = (_key, commit) =>
      new Promise((resolve) => {
        answered = () => resolve(commit());
      });
    const pass = first.outbox.replay();
    await settle();
    await second.outbox.refresh();
    expect(second.outbox.size).toBe(1);
    answered();
    await pass;
    await second.outbox.refresh();
    expect([first.outbox.size, second.outbox.size]).toEqual([0, 0]);
  });

  test('the person signs out while it is being marked as sent: it never leaves', async () => {
    const { local } = world;
    const { outbox } = await world.tab({
      local: {
        kind: local.kind,
        rows: (scope) => local.rows(scope),
        write: (scope, puts, deletes) => local.write(scope, puts, deletes),
        queue: (scope) => local.queue(scope),
        writeQueue: async (scope, change) => {
          await local.writeQueue(scope, change);
          if (change.puts.some((put) => put.faultedAt !== undefined)) rescope('somebody-else');
        },
        wipe: (scope) => local.wipe(scope),
        wipeOthers: (keep) => local.wipeOthers(keep),
      },
    });
    await outbox.enqueue(note('n1'));
    await outbox.replay().catch(() => undefined);
    expect(world.posts).toEqual([]);
  });

  test('it failed with an error nobody coded: refused, and in doubt, for it had left', async () => {
    const { outbox } = await world.tab();
    await outbox.enqueue(note('n1'));
    // What a browser answers for a request it cut off itself.
    world.answer = savedAnd(() => Promise.reject(new DOMException('cut off', 'AbortError')));
    await outbox.replay();
    expect(outbox.refused()).toMatchObject([{ key: 'n1', ...IN_DOUBT }]);
  });

  test('the bound is met by the page itself, a moment before the server forgets', async () => {
    const { outbox } = await world.tab();
    const start = world.now;
    await outbox.enqueue(note('n1'));
    world.answer = savedAnd(dropped);
    await outbox.replay();
    await world.idle(26 * HOUR_MS);
    const last = (world.posts.at(-1)?.at ?? 0) - start;
    expect(last).toBeGreaterThan(21 * HOUR_MS);
    // Two hours before the server forgets: a clock may be off, and the last ask must find the key.
    expect(last).toBeLessThanOrEqual(22 * HOUR_MS);
    expect(outbox.refused()).toMatchObject([IN_DOUBT]);
    expect(world.saved).toEqual(['n1']);
    expect(world.armed()).toEqual([]);
  });

  test('the tab died with the write on the wire: the disk says it was sent', async () => {
    const first = await world.tab();
    await first.outbox.enqueue(note('n1'));
    world.answer = savedAnd(silent);
    void first.outbox.replay();
    await settle();
    expect(world.saved).toEqual(['n1']);
    first.close();
    // The browser drops a closed tab's lock; this one has none, so the chain that stands in goes too.
    Reflect.deleteProperty(globalThis, Symbol.for('ultimate.outbox-locks'));
    world.answer = works;
    world.asleep(25 * HOUR_MS);
    const { outbox } = await world.tab();
    await outbox.replay();
    expect(world.saved).toEqual(['n1']);
    expect(outbox.refused()).toMatchObject([{ key: 'n1', ...IN_DOUBT }]);
  });

  test('an online write queued after its answer was lost brings along when it was sent', async () => {
    const { outbox } = await world.tab();
    world.saved.push('n1');
    await outbox.enqueue({ ...note('n1'), faultedAt: world.now });
    world.asleep(25 * HOUR_MS);
    await outbox.replay();
    expect(world.posts).toEqual([]);
    expect(outbox.refused()).toMatchObject([{ key: 'n1', ...IN_DOUBT }]);
  });
});

describe('a disk that is full: it still reads, and takes nothing', () => {
  let full: boolean;
  const filling = () => {
    const { local } = world;
    full = false;
    return world.tab({
      local: {
        kind: local.kind,
        rows: (scope) => local.rows(scope),
        write: (scope, puts, deletes) => local.write(scope, puts, deletes),
        queue: (scope) => local.queue(scope),
        writeQueue: (scope, change) =>
          full && change.puts.length > 0
            ? Promise.reject(new DOMException('full', 'QuotaExceededError'))
            : local.writeQueue(scope, change),
        wipe: (scope) => local.wipe(scope),
        wipeOthers: (keep) => local.wipeOthers(keep),
      },
    });
  };

  test('the write is sent all the same: it would sit there for good', async () => {
    const { outbox } = await filling();
    await outbox.enqueue(note('n1'));
    full = true;
    await outbox.replay().catch(() => undefined);
    expect(world.saved).toEqual(['n1']);
    expect(outbox.size).toBe(0);
  });

  for (const how of ['replay', 'refresh'] as const) {
    test(`a lost answer is not forgotten when the disk is read again (${how})`, async () => {
      const { outbox } = await filling();
      await outbox.enqueue(note('n1'));
      full = true;
      world.answer = savedAnd(dropped);
      await outbox.replay().catch(() => undefined);
      await outbox[how]().catch(() => undefined);
      world.asleep(25 * HOUR_MS);
      full = false;
      world.answer = works;
      await outbox.replay();
      expect(world.saved).toEqual(['n1']);
      expect(outbox.refused()).toMatchObject([{ key: 'n1', ...IN_DOUBT }]);
    });
  }

  // The disk takes its time to refuse a write, and a pass sends it meanwhile.
  for (const [what, answer, left] of [
    ['answered', works, 0],
    ['its answer lost', savedAnd(dropped), 1],
  ] as const) {
    test(`one a pass has sent by the time the disk refuses it, ${what}: the caller is told it is taken`, async () => {
      const { local } = world;
      let refuse: () => void = () => undefined;
      const { outbox } = await world.tab({
        local: {
          kind: local.kind,
          rows: (scope) => local.rows(scope),
          write: (scope, puts, deletes) => local.write(scope, puts, deletes),
          queue: (scope) => local.queue(scope),
          writeQueue: (scope, change) =>
            change.puts.some((put) => put.key === 'n2' && put.faultedAt === undefined)
              ? new Promise((_resolve, reject) => {
                  refuse = () => reject(new DOMException('full', 'QuotaExceededError'));
                })
              : local.writeQueue(scope, change),
          wipe: (scope) => local.wipe(scope),
          wipeOthers: (keep) => local.wipeOthers(keep),
        },
      });
      await outbox.enqueue(note('n1'));
      await outbox.replay();
      const told = outbox.enqueue(note('n2')).then(
        () => 'taken',
        () => 'not taken',
      );
      await settle();
      world.answer = answer;
      await outbox.replay();
      expect(world.saved).toEqual(['n1', 'n2']);
      refuse();
      expect(await told).toBe('taken');
      expect(outbox.size).toBe(left);
      world.answer = works;
      await outbox.replay();
      expect([outbox.size, world.saved]).toEqual([0, ['n1', 'n2']]);
    });
  }

  test('a write it would not queue is refused to the caller, and never sent behind their back', async () => {
    const { outbox } = await filling();
    full = true;
    await expect(outbox.enqueue(note('n1'))).rejects.toMatchObject({ name: 'QuotaExceededError' });
    expect(outbox.size).toBe(0);
    full = false;
    await outbox.replay();
    expect(world.posts).toEqual([]);
  });
});

describe('a write the server turned away before it ran leaves no doubt, however long it waits', () => {
  const TURNED_AWAY: readonly (readonly [string, () => Response])[] = [
    ['a rate limit', () => problem(429, 'X_RATE_LIMITED')],
    ['nobody signed in', () => problem(401, 'X_UNAUTHENTICATED')],
    ['another person signed in', () => problem(409, 'X_REPLAY_PRINCIPAL_MISMATCH')],
    ['a page older than the server', () => problem(409, 'X_BUILD_SKEW')],
    ['a server that names its delay', () => problem(503, 'X_OVERLOADED', { 'retry-after': '60' })],
  ];
  for (const [what, answer] of TURNED_AWAY) {
    test(`${what} for a long weekend: it is sent when that ends`, async () => {
      const { outbox } = await world.tab();
      await outbox.enqueue(note('n1'));
      world.answer = answer;
      await outbox.replay().catch(() => undefined);
      world.asleep(70 * HOUR_MS);
      await outbox.replay().catch(() => undefined);
      expect(outbox.refused()).toEqual([]);
      world.answer = works;
      await outbox.replay();
      expect(world.saved).toEqual(['n1']);
      expect(outbox.size).toBe(0);
    });
  }

  test('turned away after a lost answer, the doubt is as old as the lost answer', async () => {
    const { outbox } = await world.tab();
    await outbox.enqueue(note('n1'));
    world.answer = savedAnd(dropped);
    await outbox.replay();
    world.asleep(12 * HOUR_MS);
    world.answer = () => problem(429, 'X_RATE_LIMITED');
    await outbox.replay();
    world.asleep(13 * HOUR_MS);
    world.answer = works;
    await outbox.replay();
    expect(world.saved).toEqual(['n1']);
    expect(outbox.refused()).toMatchObject([IN_DOUBT]);
  });

  // The day is over whatever was said last: read off that answer's code, a 401 was an absent owner, and
  // the write waited for good with everything behind it.
  for (const [what, answer] of TURNED_AWAY) {
    test(`${what}, last of all, a day after a lost answer: the person is told, and the queue goes on`, async () => {
      const { outbox } = await world.tab();
      await outbox.enqueue(note('n1'));
      await outbox.enqueue(note('n2'));
      world.answer = savedAnd(dropped);
      await outbox.replay();
      world.answer = answer;
      await outbox.replay().catch(() => undefined);
      world.asleep(25 * HOUR_MS);
      world.answer = works;
      await outbox.replay();
      expect(world.saved).toEqual(['n1', 'n2']);
      expect(outbox.size).toBe(0);
      const [told] = outbox.refused();
      expect(told).toMatchObject({ key: 'n1', ...IN_DOUBT });
      expect(told?.error.code).toBe('X_CLIENT_TRANSPORT_FAILED');
      expect(told?.error.cause).toContain('the server said X_');
    });
  }

  test('never sent at all: the browser said it was offline', async () => {
    const real = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const navigator = { onLine: true };
    Object.defineProperty(globalThis, 'navigator', { value: navigator, configurable: true });
    try {
      const { outbox } = await world.tab();
      await outbox.enqueue(note('n1'));
      await outbox.enqueue(note('n2'));
      // The connection goes between the two: the second must not count as sent.
      world.answer = (_key, commit) => {
        navigator.onLine = false;
        return commit();
      };
      await outbox.replay().catch(() => undefined);
      expect(world.posts.map((one) => one.key)).toEqual(['n1']);
      world.asleep(70 * HOUR_MS);
      navigator.onLine = true;
      world.answer = works;
      await outbox.replay();
      expect(world.saved).toEqual(['n1', 'n2']);
      expect(outbox.refused()).toEqual([]);
    } finally {
      if (real !== undefined) Object.defineProperty(globalThis, 'navigator', real);
    }
  });
});

describe('a refusal says nothing of an earlier attempt nobody answered', () => {
  // The server asks its policy before it looks the key up, so the write that landed can be what makes
  // its own replay refused: a member who has left the group may not leave it.
  const NOW_NO: readonly (readonly [string, () => Response])[] = [
    ['the policy', () => problem(403, 'X_FORBIDDEN')],
    ['a row that is gone', () => problem(404, 'X_NOT_FOUND')],
    ["an ingress's 404 in a deploy", () => new Response('not found', { status: 404 })],
  ];
  for (const [what, refuse] of NOW_NO) {
    test(`${what}: in doubt after a lost answer, a plain no without one`, async () => {
      const { outbox } = await world.tab();
      await outbox.enqueue(note('n1'));
      await outbox.enqueue(note('n2'));
      world.answer = savedAnd(dropped);
      await outbox.replay();
      world.answer = refuse;
      await outbox.replay();
      const [first, second] = outbox.refused();
      expect(first).toMatchObject({ key: 'n1', ...IN_DOUBT });
      expect(second?.key).toBe('n2');
      expect(second).not.toHaveProperty('mayHaveLanded');
    });
  }

  test('unless it is the outcome the server recorded under the key', async () => {
    const { outbox } = await world.tab();
    await outbox.enqueue(note('n1'));
    world.answer = dropped;
    await outbox.replay();
    world.answer = () => problem(409, 'X_SEAT_TAKEN', { [REPLAYED]: '1' });
    await outbox.replay();
    expect(outbox.refused()).toHaveLength(1);
    expect(outbox.refused()[0]).not.toHaveProperty('mayHaveLanded');
  });
});

describe('a clock that moved', () => {
  test('set back by an hour and a half after a lost answer: still never sent past the day', async () => {
    const { outbox } = await world.tab();
    await outbox.enqueue(note('n1'));
    world.answer = savedAnd(dropped);
    await outbox.replay();
    world.asleep(24.5 * HOUR_MS);
    const wrong = await world.tab({ now: () => world.now - 1.5 * HOUR_MS });
    world.answer = works;
    await wrong.outbox.replay();
    expect(world.saved).toEqual(['n1']);
    expect(wrong.outbox.refused()).toMatchObject([IN_DOUBT]);
  });

  test('a mark from the future is a clock set back: the write is asked about, and its day starts now', async () => {
    const { outbox } = await world.tab();
    await outbox.enqueue(note('n1'));
    world.answer = dropped;
    await outbox.replay();
    world.asleep(-400 * 24 * HOUR_MS);
    await outbox.replay();
    expect(outbox.size).toBe(1);
    world.asleep(25 * HOUR_MS);
    await outbox.replay();
    expect(outbox.refused()).toMatchObject([IN_DOUBT]);
  });
});

describe('a POST given up on', () => {
  test('is aborted: a browser has six connections for the whole site, and each ask would keep one', async () => {
    const { outbox } = await world.tab();
    await outbox.enqueue(note('n1'));
    world.answer = silent;
    void outbox.replay().catch(() => undefined);
    await world.idle(30 * MINUTE_MS);
    expect(world.posts.length).toBeGreaterThan(5);
    const open = world.posts.filter((one) => one.signal?.aborted !== true);
    expect(open.length).toBeLessThanOrEqual(1);
  });

  test('may have landed: still running on the server, it is asked about under its key', async () => {
    const { outbox } = await world.tab();
    await outbox.enqueue(note('n1'));
    let run: (() => Response) | undefined;
    world.answer = (_key, commit) => {
      if (run !== undefined) return problem(409, 'X_IDEMPOTENCY_CONFLICT');
      run = commit;
      return silent();
    };
    void outbox.replay().catch(() => undefined);
    await world.idle(2 * MINUTE_MS);
    run?.();
    world.answer = works;
    await world.idle(5 * MINUTE_MS);
    expect(world.saved).toEqual(['n1']);
    expect([outbox.size, outbox.refused().length]).toEqual([0, 0]);
  });
});
