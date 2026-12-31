// The shared tier's ORDERING guarantees, which are only visible on the wire: which command goes
// out before which, which keys travel together, which slot they hash to, and which lease each
// join asks for. Every failure pinned here is one a report of `errors: []` cannot see — the tier
// answers correctly to its caller and leaves the store in a state no later bust can repair.
// The fake holds plain commands as state and never runs Lua (`redis-fake-fixture.ts`); what the
// lease script DOES is `redis.live.test.ts`'s subject.

import { describe, expect, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import type { RedisLike } from './redis';
import { REDIS_TAG_LEASE_SCRIPT, TAG_GRACE_MS } from './redis-buckets';
import {
  bucketsJoined,
  bucketsRead,
  fakeRedis,
  keysOf,
  slotTokenOf,
  tierFor,
} from './redis-fake-fixture';
import { tag } from './tags';
import { cacheStack } from './tiers';

// Both halves of the shared tier's write and both halves of its bust are ORDERED, and the order
// is only visible on the wire. Each test here pins one interleaving that a report of `errors: []`
// cannot see.
describe('a bust racing a write, on the wire', () => {
  test('the tag buckets are joined BEFORE the value key is written', async () => {
    // SET first leaves a window where a bust finds an empty bucket: the value it should have
    // cleared is invisible to the bust and serves its own pre-invalidation payload for the full
    // TTL. Joining first moves the window somewhere the re-check below can see it.
    const client = fakeRedis();
    await tierFor(client).set('feed', 'v', { ttlMs: 60_000, tags: [tag('post', '1')] });

    const wire = client.sent.map(([command, key]) => `${String(command)} ${String(key)}`);
    const joined = wire.findLastIndex((entry) => entry.startsWith('ZADD'));
    expect(joined).toBeGreaterThan(-1);
    expect(wire.indexOf('SET x:c:feed')).toBeGreaterThan(joined);
  });

  test('a bust that landed mid-write takes the value with it, rather than orphaning it', async () => {
    // The membership is the signal: `invalidateTags` only removes a member whose value key it
    // deleted, so a member gone by the time the SET lands means this write was busted while it
    // was in the air. Keeping it would serve a row nothing can reach by tag ever again.
    const sent: string[][] = [];
    const client: RedisLike = {
      get: () => Promise.resolve(null),
      set: () => Promise.resolve('OK'),
      send(command, args) {
        sent.push([command, ...args]);
        // nil = "not a member": the bust ran between the join and the write.
        return Promise.resolve(command === 'ZSCORE' ? null : 1);
      },
    };

    await tierFor(client).set('feed', 'v', { ttlMs: 60_000, tags: [tag('post', '1')] });

    expect(sent.filter((entry) => entry[0] === 'DEL')).toEqual([['DEL', 'x:c:feed']]);
  });

  test('a write nothing raced is not deleted by its own re-check', async () => {
    // The mutation this catches: a re-check that reads any reply as "gone" deletes every value
    // the tier writes, which is a cache that never caches.
    const client = fakeRedis();
    await tierFor(client).set('feed', 'v', { ttlMs: 60_000, tags: [tag('post', '1')] });

    expect(client.sent.filter((entry) => entry[0] === 'DEL')).toEqual([]);
    expect((await tierFor(client).get('feed'))?.value).toBe('v');
  });

  test('a member whose DEL failed stays in its bucket, so a retry still reaches it', async () => {
    // The bust used to drop the bucket atomically with the SMEMBERS that read it, so a failure in
    // the client-side DEL batch orphaned every surviving member permanently: the retry the error
    // asks for returns `keys: []` and those rows live out their TTL untouched.
    const client = fakeRedis();
    const tier = tierFor(client);
    await tier.set('gone', 'a', { ttlMs: 60_000, tags: [tag('post', '1')] });
    await tier.set('stuck', 'b', { ttlMs: 60_000, tags: [tag('post', '1')] });
    client.refuseDel('x:c:stuck');
    client.sent.length = 0;

    await expect(tier.invalidateTags([tag('post', '1')])).rejects.toThrow('redis refused UNLINK');

    // The sweep runs before the delete (the next test says why), so what the store refused to
    // delete is put back: `x:c:stuck` is a member again, at the score it was read with, and the
    // retry the error asks for — `invalidateTags([tag('post', '1')])` — reaches it. Three
    // buckets: the row's, the collection's, and the entity index the row bust never reads.
    // A bucket the bust READ gets back only what it held: `x:t2:{post}` (the collection's) never
    // held this row, and a member there would die with every other post's row bust.
    expect(client.members('x:t2:{post}:1')).toEqual(['x:c:stuck']);
    expect(client.members('x:t2:{post}')).toEqual([]);
    expect(client.members('x:e2:{post}')).toEqual(['x:c:stuck']);
  });

  // A fill lands between the sweep and the refused UNLINK, re-joining at a LATER score. Re-joined
  // at the scanned score, the membership became prunable at the old expiry while the fill's value
  // lived on — a live value no tag reaches until it expires.
  test("a refused delete re-joined after a fill keeps the fill's later score", async () => {
    const server = fakeRedis();
    const clock = frozenClock(1_000_000);
    let busy: (() => Promise<void>) | undefined;
    const busting: RedisLike = {
      get: (key) => server.get(key),
      set: (key, value) => server.set(key, value),
      async send(command, args) {
        const fill = busy;
        if (command === 'UNLINK' && fill !== undefined) {
          busy = undefined;
          await fill();
        }
        return await server.send(command, args);
      },
    };
    const tier = tierFor(busting, { clock });
    await tier.set('k', 'v1', { ttlMs: 300_000, tags: [tag('post', '1')] });
    clock.advance(100_000);
    server.refuseDel('x:c:k');
    busy = () => tier.set('k', 'v2', { ttlMs: 300_000, tags: [tag('post', '1')] });

    await expect(tier.invalidateTags([tag('post', '1')])).rejects.toThrow('redis refused UNLINK');

    const fillScore = String(1_100_000 + 300_000 + TAG_GRACE_MS);
    expect(await server.send('ZSCORE', ['x:t2:{post}:1', 'x:c:k'])).toBe(Number(fillScore));
  });

  test("a fill that lands between a bust's delete and its sweep is still reached by the next bust of the same tag", async () => {
    // Another replica's fill (its fence sampled after the bump, so a valid fresh value) lands
    // right after this bust's UNLINK. A sweep that ran AFTER the delete removed the member the
    // fill had just re-joined: a live value no tag reaches, which the next mutation's bust missed
    // and which served stale for the whole TTL.
    const server = fakeRedis();
    const replica = tierFor(server);
    let fill: Promise<void> | undefined;
    const busting: RedisLike = {
      get: (key) => server.get(key),
      set: (key, value) => server.set(key, value),
      async send(command, args) {
        const reply = await server.send(command, args);
        if (command === 'UNLINK' && args[0] === 'x:c:feed' && fill === undefined) {
          fill = replica.set('feed', 'fresh', { ttlMs: 60_000, tags: [tag('post', '1')] });
          await fill;
        }
        return reply;
      },
    };
    const tier = tierFor(busting);
    await tier.set('feed', 'old', { ttlMs: 60_000, tags: [tag('post', '1')] });

    await tier.invalidateTags([tag('post', '1')]);
    expect(fill).toBeDefined();
    expect((await tier.get('feed'))?.value).toBe('fresh');

    const next = await tier.invalidateTags([tag('post', '1')]);

    expect(next.keys).toEqual(['feed']);
    expect(await tier.get('feed')).toBeUndefined();
  });

  test('a bust that succeeded empties the buckets it read, member by member', async () => {
    const client = fakeRedis();
    const tier = tierFor(client);
    await tier.set('feed', 'a', { ttlMs: 60_000, tags: [tag('post', '1')] });
    client.sent.length = 0;

    await tier.invalidateTags([tag('post', '1')]);

    expect(client.sent.filter((entry) => entry[0] === 'ZREM')).toEqual([
      ['ZREM', 'x:t2:{post}:1', 'x:c:feed'],
      ['ZREM', 'x:t2:{post}', 'x:c:feed'],
      ['ZREM', 'x:e2:{post}', 'x:c:feed'],
    ]);
  });

  test('a ROW bust leaves the entity index, which it never reads, with no corpse in it', async () => {
    // Asymmetric on purpose. READING `x:e2:{post}` for a row bust returns every post-tagged key
    // in the store and would delete them all — the over-reach the second bucket exists to stop.
    // ZREMing from it cannot over-reach: only the members this bust actually deleted leave.
    const client = fakeRedis();
    const tier = tierFor(client);
    await tier.set('feed', 'a', { ttlMs: 60_000, tags: [tag('post', '1')] });
    client.sent.length = 0;

    await tier.invalidateTags([tag('post', '1')]);

    expect(bucketsRead(client.sent)).not.toContain('x:e2:{post}');
    expect(client.members('x:e2:{post}')).toEqual([]);
  });

  test('a key that expires between GET and PTTL is a miss, not a full-lease promotion', async () => {
    // Two commands, one key: it can die between them. The value comes back, PTTL answers -2 (no
    // such key), and an entry with no `expiresAt` is promoted into the LRU on the CALLER's ttl —
    // a row that was one millisecond from death gets a fresh five minutes, one tier closer.
    const client: RedisLike = {
      get: () => Promise.resolve(JSON.stringify({ v: 'reaped', t: [] })),
      set: () => Promise.resolve('OK'),
      send: (command) => Promise.resolve(command === 'PTTL' ? -2 : 1),
    };

    expect(await tierFor(client).get('feed')).toBeUndefined();
  });
});

describe('invalidation is slot-local on Redis Cluster', () => {
  test('no single command is ever handed keys from two different tags', async () => {
    // The failure this pins: one command carrying every tag-set key is rejected with CROSSSLOT,
    // because `x:t2:{post}` and `x:t2:{user}` hash to different slots. It lands in report.errors
    // as a partial bust, and stale rows serve until TTL.
    const client = fakeRedis();
    const tier = tierFor(client);
    await tier.set('feed', ['a'], { tags: [tag('post', '1')] });
    await tier.set('inbox', ['b'], { tags: [tag('user', '9')] });
    await tier.set('teams', ['c'], { tags: [tag('team')] });
    client.sent.length = 0;

    await tier.invalidateTags([tag('post', '1'), tag('user', '9'), tag('team')]);

    for (const command of client.sent) expect(keysOf(command)).toHaveLength(1);
    expect(bucketsRead(client.sent).map(slotTokenOf)).toEqual([
      'post',
      'post',
      'user',
      'user',
      'team',
    ]);
  });

  // A command a generation was four thousand at once for ten readers of a thousand tags: each of them
  // past its deadline parks the value path.
  test('the generations of an entity are one command, however many tags an entry has', async () => {
    const client = fakeRedis();
    const asked: string[][] = [];
    const counted: RedisLike = {
      ...client,
      get: (key) => {
        asked.push(['GET', key]);
        return client.get(key);
      },
      send: (command, args) => {
        asked.push([command, ...args]);
        return client.send(command, args);
      },
    };
    const rows = Array.from({ length: 50 }, (_, i) => tag('post', String(i)));
    const read = () =>
      cacheStack([tierFor(counted)]).read('feed', async () => 'rows', {
        tags: [...rows, tag('user')],
      });
    const generations = (command: string) =>
      asked.filter((sent) => sent[0] === command && keysOf(sent).some((key) => /:g:/.test(key)));

    // A miss, the sample and what it began, and the verdict; then the lease of all of them.
    await read();
    expect(generations('MGET')).toHaveLength(2 + 4 + 2);
    expect(generations('EVAL')).toHaveLength(2);
    asked.length = 0;
    await read();
    expect(asked.map(([command]) => command).sort()).toEqual(['GET', 'MGET', 'MGET', 'PTTL']);
    for (const sent of asked) expect(keysOf(sent)).toHaveLength(1);

    // Its rows are compared once something of the entity was busted, and it is a hit all the same.
    await tierFor(client).invalidateTags([tag('post', 'another')]);
    asked.length = 0;
    await read();
    expect(generations('MGET').map((sent) => keysOf(sent).length)).toEqual([1, 1, 51]);
    expect(generations('SET')).toEqual([]);
    for (const sent of asked) expect(new Set(keysOf(sent).map(slotTokenOf)).size).toBe(1);
  });

  test("a row tag's two buckets share one slot", async () => {
    const client = fakeRedis();
    const tier = tierFor(client);
    await tier.set('feed', ['a'], { tags: [tag('post', '1')] });
    client.sent.length = 0;

    await tier.invalidateTags([tag('post', '1')]);

    expect(bucketsRead(client.sent)).toEqual(['x:t2:{post}:1', 'x:t2:{post}']);
    expect(new Set(bucketsRead(client.sent).map(slotTokenOf))).toEqual(new Set(['post']));
  });

  test('every tag-set key carries a hash tag; value keys never need one', async () => {
    const client = fakeRedis();
    const tier = tierFor(client);
    await tier.set('feed', ['a'], { tags: [tag('post', '1'), tag('user')] });

    const buckets = bucketsJoined(client.sent);
    expect(buckets).toEqual(['x:t2:{post}:1', 'x:e2:{post}', 'x:t2:{user}', 'x:e2:{user}']);
    for (const bucket of buckets) expect(bucket).toMatch(/\{[^}]+\}/);
  });
});

// What a join ASKS for is wire traffic and belongs here: the score, the prune bound and the lease.
// Whether the server grants the lease, keeps the longer of two, and gives a fresh bucket one at all
// is `REDIS_TAG_LEASE_SCRIPT`'s own semantics — claims a fake can only restate, so they live in
// `redis.live.test.ts`. That the prune actually bounds a bucket is `redis-tag-bound.test.ts`.
describe('tag sets are bounded', () => {
  test('every join scores its member past its expiry, prunes the dead, and leases the bucket', async () => {
    const client = fakeRedis();
    const now = 1_700_000_000_000;
    const tier = tierFor(client, { clock: frozenClock(now) });
    await tier.set('feed', ['a'], { ttlMs: 60_000, tags: [tag('post', '1')] });

    for (const bucket of ['x:t2:{post}:1', 'x:e2:{post}']) {
      const mine = client.sent.filter((entry) => entry[1] === bucket || entry[3] === bucket);
      expect(mine.filter((entry) => entry[0] === 'ZADD')).toEqual([
        ['ZADD', bucket, String(now + 60_000 + TAG_GRACE_MS), 'x:c:feed'],
      ]);
      expect(mine.filter((entry) => entry[0] === 'ZREMRANGEBYSCORE')).toEqual([
        ['ZREMRANGEBYSCORE', bucket, '-inf', `(${String(now)}`],
      ]);
      // 60s member + the 60s grace: the bucket must outlive what it points at.
      expect(mine.filter((entry) => entry[0] === 'EVAL')).toEqual([
        ['EVAL', REDIS_TAG_LEASE_SCRIPT, '1', bucket, '120'],
      ]);
    }
  });
});
