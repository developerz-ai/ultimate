// Two replicas, one Redis, and a bust the second replica never hears about. The fence in
// `fence.ts` is module state, so replica A's in-flight `load()` cannot see replica B's bust until
// the broadcast arrives — and when it is lost, A republishes the pre-write value into the SHARED
// tier, where every replica promotes it for the full TTL. The generations are plain values, which the
// recording fake holds as state like any other.

import { describe, expect, test } from 'bun:test';
import { lruTier } from './lru';
import type { RedisLike } from './redis';
import { REDIS_TAG_LEASE_SCRIPT } from './redis-buckets';
import type { FakeRedis } from './redis-fake-fixture';
import { fakeRedis, keysOf, roundTrips, tierFor } from './redis-fake-fixture';
import { REDIS_BEGIN_SCRIPT, since } from './redis-fence';
import type { CacheTag } from './tags';
import { parseTag, tag } from './tags';
import { cacheStack } from './tiers';
import { decodeCacheValue } from './value-codec';

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/**
 * Replica B, as replica A experiences it when the broadcast is lost: the shared tier is busted
 * and NOTHING reaches A's process — no `invalidateTags()`, so no mark in A's `fence.ts`. Calling
 * B's tier directly is that, exactly; a second copy of the module graph would add nothing to it.
 */
const bustFromAnotherReplica = async (client: FakeRedis, tags: readonly CacheTag[]) => {
  await tierFor(client).invalidateTags(tags);
};

/** Replica A: its own LRU, the shared Redis, and a `load()` the test holds open. */
const replicaA = (client: FakeRedis) => {
  const lru = lruTier({ rng: () => 0 });
  return { lru, stack: cacheStack([lru, tierFor(client)]) };
};

const raceABust = async (
  owned: readonly CacheTag[],
  bust: readonly CacheTag[],
): Promise<{ shared: string | null; local: unknown }> => {
  const client = fakeRedis();
  const { lru, stack } = replicaA(client);
  const started = deferred<void>();
  const gate = deferred<string>();
  const read = stack.read(
    'feed',
    () => {
      started.resolve();
      return gate.promise;
    },
    { ttlMs: 60_000, tags: owned },
  );
  await started.promise;
  await bustFromAnotherReplica(client, bust);
  gate.resolve('pre-write rows');
  // The reader is still answered: a fence declines to publish, it never fails a business read.
  expect(await read).toBe('pre-write rows');
  return { shared: await client.get('x:c:feed'), local: lru.cache.get('feed') };
};

describe('a bust on another replica fences a fill on this one, through the shared tier', () => {
  test('a ROW bust during the load of that row: nothing is published', async () => {
    const after = await raceABust([tag('post', '1')], [tag('post', '1')]);
    expect(after.shared).toBeNull();
    // The near tier goes too: this replica now KNOWS the value is stale, and nothing else will
    // ever tell it — the broadcast that would have cleared its LRU is the one that was lost.
    expect(after.local).toBeUndefined();
  });

  test('a COLLECTION bust during the load of one of its rows', async () => {
    expect((await raceABust([tag('post', '1')], [tag('post')])).shared).toBeNull();
  });

  test('a ROW bust during the load of the list that contains it', async () => {
    expect((await raceABust([tag('post')], [tag('post', '1')])).shared).toBeNull();
  });

  test('a COLLECTION bust during the load of the list', async () => {
    expect((await raceABust([tag('post')], [tag('post')])).shared).toBeNull();
  });

  test('a bust of ANOTHER row leaves this fill alone — the fence is `tagMatches`, not "post"', async () => {
    const after = await raceABust([tag('post', '1')], [tag('post', '2')]);
    expect(after.shared).not.toBeNull();
    expect(after.local).toBeDefined();
  });

  test('a bust of another entity leaves this fill alone', async () => {
    expect((await raceABust([tag('post', '1')], [tag('user')])).shared).not.toBeNull();
  });

  test('an untagged fill has nothing to fence and is published', async () => {
    expect((await raceABust([], [tag('post')])).shared).not.toBeNull();
  });

  test('a bust that finished BEFORE the load began does not fence it', async () => {
    const client = fakeRedis();
    const { stack } = replicaA(client);
    await bustFromAnotherReplica(client, [tag('post', '1')]);

    await stack.read('feed', () => Promise.resolve('fresh'), {
      ttlMs: 60_000,
      tags: [tag('post', '1')],
    });

    expect(await client.get('x:c:feed')).not.toBeNull();
  });
});

describe('a generation is a lease, so a fence it can no longer vouch for declines', () => {
  test('a load that outlived its generation is not published to the shared tier', async () => {
    const client = fakeRedis();
    const { lru, stack } = replicaA(client);

    await stack.read(
      'feed',
      async () => {
        await loseGenerations(client);
        return 'slow';
      },
      { ttlMs: 60_000, tags: [tag('post', '1')] },
    );

    expect(await client.get('x:c:feed')).toBeNull();
    // Unprovable is not busted: nothing says the value is stale, so the near tier keeps it. A
    // shared store that cannot vouch for a value must not empty a process-local cache.
    expect(lru.cache.get('feed')?.value).toBe('slow');
  });

  test('nor is one no generation could be kept for, which nobody could read', async () => {
    const client = fakeRedis();
    const full: FakeRedis = {
      ...client,
      send: (command, args) =>
        command === 'EVAL' && args[0] === REDIS_BEGIN_SCRIPT
          ? Promise.resolve([null])
          : client.send(command, args),
    };
    const { lru, stack } = replicaA(full);
    await stack.read('feed', async () => 'rows', { ttlMs: 60_000, tags: [tag('post')] });
    expect(await client.get('x:c:feed')).toBeNull();
    expect(lru.cache.get('feed')?.value).toBe('rows');
  });

  test('a shared tier that could not be SAMPLED is skipped, and the near tier still fills', async () => {
    const client = fakeRedis();
    const down: FakeRedis = {
      ...client,
      send: (command, args) =>
        command === 'MGET'
          ? Promise.reject(new Error('redis is down'))
          : client.send(command, args),
    };
    const { lru, stack } = replicaA(down);

    const value = await stack.read('feed', () => Promise.resolve('rows'), {
      ttlMs: 60_000,
      tags: [tag('post', '1')],
    });

    expect(value).toBe('rows');
    expect(await client.get('x:c:feed')).toBeNull();
    expect(lru.cache.get('feed')?.value).toBe('rows');
  });

  test.each([tag('user', '9'), tag('post', '2')])(
    'a joiner tag the fence never sampled is unprovable, not waved through: %o',
    async (joined) => {
      const client = fakeRedis();
      const { stack } = replicaA(client);
      const started = deferred<void>();
      const gate = deferred<string>();
      const leader = stack.read(
        'feed',
        () => {
          started.resolve();
          return gate.promise;
        },
        { ttlMs: 60_000, tags: [tag('post', '1')] },
      );
      await started.promise;
      const joiner = stack.read('feed', () => Promise.resolve('never runs'), {
        ttlMs: 60_000,
        tags: [joined],
      });
      // The joiner's first `get`s have to land before the leader's load resolves, or it never joins.
      await new Promise<void>((resolve) => setImmediate(resolve));
      gate.resolve('rows');

      expect(await leader).toBe('rows');
      expect(await joiner).toBe('rows');
      expect(await client.get('x:c:feed')).toBeNull();
    },
  );
});

describe('what the fence costs on the wire', () => {
  test('a bust writes its generations BEFORE it reads the buckets', async () => {
    // The order is the proof. Generation first: a fill that re-checks after its SET either sees
    // the new generation, or wrote early enough that the bucket read below finds and deletes it.
    const client = fakeRedis();
    await bustFromAnotherReplica(client, [tag('post', '1')]);
    expect(client.sent.slice(0, 2).map(([command]) => command)).toEqual(['EVAL', 'ZSCAN']);
  });

  test('the generations of an entity move in one step, each with a lease', async () => {
    const client = fakeRedis();
    await bustFromAnotherReplica(client, [tag('post', '1'), tag('post', '2'), tag('user')]);

    const busts = client.sent.filter(([command]) => command === 'EVAL');
    const round = [
      ['x:g:{post}:r:1', 'x:g:{post}:a', 'x:g:{post}:r:2'],
      ['x:g:{user}:c', 'x:g:{user}:a'],
    ];
    expect(busts.map(keysOf)).toEqual([...round, ...round]);
    for (const bust of busts) expect(bust.at(-1)).toBe('120000');
  });

  test('two busts are two generations', async () => {
    // A token that repeated would read to a fence as "nothing happened in between".
    const client = fakeRedis();
    await bustFromAnotherReplica(client, [tag('post')]);
    await bustFromAnotherReplica(client, [tag('post')]);

    const tokens = client.sent.flatMap((entry) => (entry[0] === 'EVAL' ? [entry.at(-2)] : []));
    expect(tokens).toHaveLength(2);
    expect(new Set(tokens).size).toBe(2);
  });
});

/** Holds every command `held` picks until `release()`, and says when the first one got there. */
const holding = (client: FakeRedis, held: (command: string, key: string) => boolean) => {
  const reached = deferred<void>();
  const gate = deferred<void>();
  const wait = async (command: string, key: string): Promise<void> => {
    if (!held(command, key)) return;
    reached.resolve();
    await gate.promise;
  };
  const slow: RedisLike = {
    get: async (key) => {
      await wait('GET', key);
      return client.get(key);
    },
    set: (key, value) => client.set(key, value),
    send: async (command, args) => {
      await wait(command, String(args[0]));
      return client.send(command, args);
    },
  };
  return { slow, reached: reached.promise, release: () => gate.resolve() };
};

const FEED = { ttlMs: 60_000, tags: [tag('post')] };
/** What the server holds under `key`, whoever would be answered with it. */
const stored = async (client: FakeRedis, key: string): Promise<unknown> => {
  const raw = await client.get(`x:c:${key}`);
  return raw === null ? undefined : (decodeCacheValue(raw) as { readonly v: unknown }).v;
};

describe('an entry a bust has overtaken is no answer, though it is still there to be read', () => {
  // The fill writes first and asks its fence after, so a value it is about to withdraw can be read.
  test('nor is a value whose fill is about to withdraw it kept by another replica', async () => {
    const client = fakeRedis();
    let sampled = false;
    const { slow, reached, release } = holding(client, (command) => command === 'MGET' && sampled);
    const late = cacheStack([tierFor(slow)]).read(
      'feed',
      async () => {
        sampled = true;
        await bustFromAnotherReplica(client, FEED.tags);
        return 'pre-write rows';
      },
      FEED,
    );
    await reached;
    expect(await stored(client, 'feed')).toBe('pre-write rows');

    const { lru, stack } = replicaA(client);
    expect(await stack.read('feed', async () => 'new rows', FEED)).toBe('new rows');
    release();
    await late;
    expect(lru.cache.get('feed')?.value).toBe('new rows');
    // It withdraws by key, the new value with it: a load more, and never the old one.
    expect(await stored(client, 'feed')).toBeUndefined();
    const third = replicaA(client).stack;
    expect(await third.read('feed', async () => 'newer rows', FEED)).toBe('newer rows');
  });

  // The entry says what it was read from; a reader that names less has not made it less.
  test.each([
    ['one of its tags', [tag('post')]],
    ['none of them', []],
  ])('nor for a reader that names %s, by a bust of the other', async (_name, tags) => {
    const client = fakeRedis();
    const both = { ttlMs: 60_000, tags: [tag('post'), tag('user')] };
    await cacheStack([tierFor(client)]).read('feed', async () => 'old rows', both);
    const { lru, stack } = replicaA(client);
    const { slow, reached, release } = holding(client, (command) => command === 'UNLINK');
    const bust = tierFor(slow).invalidateTags([tag('user')]);
    await reached;

    expect(await stored(client, 'feed')).toBe('old rows');
    expect(await stack.read('feed', async () => 'new rows', { ttlMs: 60_000, tags })).toBe(
      'new rows',
    );
    release();
    await bust;
    expect(lru.cache.get('feed')?.value).toBe('new rows');
  });

  // Between two of its commands a fill could sample what the bust has moved already, and read an entry
  // that still stands by what it has not. The bust is over by the time the fill writes, and clears nothing.
  test.each([
    ['a list built from the list', 'post', 'post', []],
    ['a list built from a row', 'post', 'post:1', []],
    ['a row built from the list', 'post:1', 'post', []],
    ['a row built from itself, as another is busted', 'post:1', 'post:1', [tag('post', '2')]],
    ['a list built from another entity', 'post', 'user', []],
    ['a list built from the entity before it', 'user', 'post', []],
  ])('at whichever command a bust is, %s keeps no old rows', async (_what, outer, inner, other) => {
    const [OUTER, INNER] = [outer, inner].map((of) => ({ ttlMs: 60_000, tags: [parseTag(of)] }));
    let commands = 1;
    for (let nth = 0; nth < commands; nth += 1) {
      const client = fakeRedis();
      const read = (key: string, load: () => Promise<string>, options = INNER) =>
        cacheStack([tierFor(client)]).read(key, load, options);
      await read('inner', async () => 'old rows');
      let sent = 0;
      const { slow, reached, release } = holding(client, () => sent++ === nth);
      const bust = tierFor(slow).invalidateTags([tag('post', '1'), tag('user')]);
      await reached;
      await bustFromAnotherReplica(client, other);
      const fill = async (): Promise<string> => {
        const rows = await read('inner', async () => 'new rows');
        release();
        await bust;
        return rows;
      };
      await read('card', fill, OUTER);
      const later = await read('card', async () => 'new rows', OUTER);
      expect(later, `at command ${String(nth)}`).toBe('new rows');
      commands = sent;
    }
    expect(commands).toBeGreaterThan(3);
  });

  test('a row entry is overtaken by its own row and its collection, never by another row', async () => {
    const row = { ttlMs: 60_000, tags: [tag('post', '1')] };
    const answer = async (bust: CacheTag): Promise<string> => {
      const client = fakeRedis();
      const stack = cacheStack([tierFor(client)]);
      await stack.read('row', async () => 'old', row);
      // The generation alone, as the bust writes it: the value is still there to be read.
      const { slow, reached, release } = holding(client, (command) => command === 'ZSCAN');
      const running = tierFor(slow).invalidateTags([bust]);
      await reached;
      const read = await stack.read('row', async () => 'new', row);
      release();
      await running;
      return read;
    };
    expect(await answer(tag('post', '1'))).toBe('new');
    expect(await answer(tag('post'))).toBe('new');
    expect(await answer(tag('post', '2'))).toBe('old');
    expect(await answer(tag('user'))).toBe('old');
  });
});

/** Every generation the server holds, gone: its lease ran out, or the server needed the room. */
const loseGenerations = async (client: FakeRedis): Promise<void> => {
  const keys = new Set(client.sent.flatMap(keysOf));
  for (const key of keys) if (key.includes(':g:')) await client.send('UNLINK', [key]);
};

describe('a bust that died on its way still counts', () => {
  // Out of its buckets and not deleted: no later bust finds the value, and it has an hour to live.
  test('between its sweep and its deletes: the value is never an answer again', async () => {
    const client = fakeRedis();
    const HOUR = { ttlMs: 3_600_000, tags: [tag('post')] };
    await cacheStack([tierFor(client)]).read('feed', async () => 'old rows', HOUR);
    const { slow, reached, release } = holding(client, (command) => command === 'UNLINK');
    // Held where it died. Its own deadline may end it first on a slow machine.
    const died = tierFor(slow)
      .invalidateTags(HOUR.tags)
      .catch(() => undefined);
    await reached;
    expect(client.members('x:t2:{post}')).toEqual([]);

    await loseGenerations(client);
    // Another key of the tag is filled first, so there is a generation again.
    await cacheStack([tierFor(client)]).read('other', async () => 'rows', HOUR);
    expect(await stored(client, 'feed')).toBe('old rows');
    const { lru, stack } = replicaA(client);
    expect(await stack.read('feed', async () => 'new rows', HOUR)).toBe('new rows');
    expect(lru.cache.get('feed')?.value).toBe('new rows');
    release();
    await died;
  });

  test('a generation outlives every entry built under it, by more than a load takes', async () => {
    const client = fakeRedis();
    await cacheStack([tierFor(client)]).read('feed', async () => 'rows', FEED);
    const leases = client.sent.filter((entry) => entry[1] === REDIS_TAG_LEASE_SCRIPT);
    const kept = leases.map((entry) => entry.slice(3)).filter(([key]) => key?.includes(':g:'));
    expect(kept).toEqual([['x:g:{post}:a', '180']]);
  });
});

// Both halves have to be there and the same: neither one missing is ever read as agreement.
test.each([
  ['the same stamp', 'x', 'x', 'stands'],
  ['another', 'x', 'y', 'moved'],
  ['none on the server any more', 'x', null, 'lost'],
  ['none that the entry could record', null, null, 'lost'],
])('an entry stands by its generation: %s', async (_what, was, is, answer) => {
  const client = fakeRedis();
  if (is !== null) await client.set('g:{post}:c', is);
  expect<string>(await since(client, new Map([['g:{post}:c', was]]))).toBe(answer);
});

describe('what was built after the last bust stays a hit', () => {
  const twice = async (client: FakeRedis, write: () => Promise<unknown>): Promise<string> => {
    await bustFromAnotherReplica(client, FEED.tags);
    await write();
    return cacheStack([tierFor(client)]).read('feed', async () => 'read again', FEED);
  };

  test('through a stack, by a read or a write', async () => {
    const read = fakeRedis();
    const fill = () => cacheStack([tierFor(read)]).read('feed', async () => 'filled', FEED);
    expect(await twice(read, fill)).toBe('filled');

    const write = fakeRedis();
    const put = () => cacheStack([tierFor(write)]).write('feed', 'filled', FEED);
    expect(await twice(write, put)).toBe('filled');
  });

  test('and by a tier written to directly, which has no fence to go by', async () => {
    const client = fakeRedis();
    expect(await twice(client, () => tierFor(client).set('feed', 'filled', FEED))).toBe('filled');
  });

  test('though another fill was beginning the same generation', async () => {
    const client = fakeRedis();
    const { slow, reached, release } = holding(
      client,
      (command, script) => command === 'EVAL' && script === REDIS_BEGIN_SCRIPT,
    );
    const late = cacheStack([tierFor(slow)]).read('late', async () => 'late rows', FEED);
    await reached;
    await cacheStack([tierFor(client)]).read('feed', async () => 'rows', FEED);
    release();
    await late;
    const stack = cacheStack([tierFor(client)]);
    expect(await stack.read('feed', async () => 'read again', FEED)).toBe('rows');
    expect(await stack.read('late', async () => 'read again', FEED)).toBe('late rows');
  });

  // The entry was written under one row's tag, and read by who names another's too.
  test('whatever is busted that only its reader names', async () => {
    const client = fakeRedis();
    const stack = cacheStack([tierFor(client)]);
    await stack.read('feed', async () => 'filled', { ttlMs: 60_000, tags: [tag('post', '1')] });
    await bustFromAnotherReplica(client, [tag('post', '2')]);
    const named = { ttlMs: 60_000, tags: [tag('post', '2')] };
    expect(await stack.read('feed', async () => 'read again', named)).toBe('filled');
  });

  test('beside an entry with no tag, which no bust can mean', async () => {
    const client = fakeRedis();
    const stack = cacheStack([tierFor(client)]);
    await stack.read('plain', async () => 'filled', { ttlMs: 60_000 });
    await loseGenerations(client);
    expect(await stack.read('plain', async () => 'read again', FEED)).toBe('filled');
  });

  test('an entry of a release that recorded nothing is read once more, and is then a hit', async () => {
    const client = fakeRedis();
    await client.set('x:c:feed', 'x1:{"v":"theirs","t":["post"]}');
    const read = (value: string) =>
      cacheStack([tierFor(client)]).read('feed', async () => value, FEED);
    expect(await read('ours')).toBe('ours');
    expect(await read('read again')).toBe('ours');
  });
});

test('a hit asks the generations in the same round trip as the value', async () => {
  const client = fakeRedis();
  await cacheStack([tierFor(client)]).write('feed', 'rows', FEED);
  const wire = roundTrips(client);
  const hit = await cacheStack([tierFor(wire)]).read('feed', async () => 'read again', FEED);
  expect(hit).toBe('rows');
  expect(wire.trips()).toBe(1);
});
