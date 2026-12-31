// Two builds of one app on one Redis: during a rolling deploy, after it, and after it is undone. A
// value is its build's alone, for its shape may differ; what a bust reaches is everybody's.

import { afterEach, describe, expect, test } from 'bun:test';
import { installBuildId } from '@ultimat3/core/adapter';
import { redisTier } from './redis';
import { fakeRedis } from './redis-fake-fixture';
import { tag } from './tags';

const post = tag('post', '1');
const build = (client: ReturnType<typeof fakeRedis>, buildId: string) =>
  redisTier({ client, buildId, rng: () => 0 });

let release: (() => void) | undefined;
const versioned = Bun.env['APP_VERSION'];
afterEach(() => {
  release?.();
  release = undefined;
  if (versioned === undefined) delete Bun.env['APP_VERSION'];
  else Bun.env['APP_VERSION'] = versioned;
});

/** The key the one `SET` of a fill with no `buildId` named. */
const keyWritten = async (tier: ReturnType<typeof redisTier>, client: { sent: string[][] }) => {
  await tier.set('feed', ['a']);
  return client.sent.findLast((entry) => entry[0] === 'SET')?.[1];
};

describe('two builds, one Redis', () => {
  test('neither reads what the other wrote', async () => {
    const client = fakeRedis();
    const [old, next] = [build(client, 'old'), build(client, 'new')];
    await old.set('feed', { author: 'Ada' }, { tags: [post] });
    expect(await next.get('feed')).toBeUndefined();
    await next.set('feed', { authorName: 'Ada' }, { tags: [post] });
    expect((await old.get('feed'))?.value).toEqual({ author: 'Ada' });
    expect((await next.get('feed'))?.value).toEqual({ authorName: 'Ada' });
  });

  // Rolled back inside the ttl, the old build serves what it stored: so a write on the new build has
  // to have cleared that too, though no pod of the old one was there to hear of it.
  test.each([
    ['the row', post],
    ['the collection', tag('post')],
  ])(
    'a bust of %s by one build clears the copies of both, each key told once',
    async (_w, busted) => {
      const client = fakeRedis();
      const [old, next] = [build(client, 'old'), build(client, 'new')];
      await old.set('feed', ['10'], { tags: [post] });
      await next.set('feed', ['10'], { tags: [post] });
      expect((await next.invalidateTags([busted])).keys).toEqual(['feed']);
      expect(await old.get('feed')).toBeUndefined();
      expect(await next.get('feed')).toBeUndefined();
    },
  );

  test('one build only drops its own copy of a key', async () => {
    const client = fakeRedis();
    const [old, next] = [build(client, 'old'), build(client, 'new')];
    await old.set('feed', ['old']);
    await next.set('feed', ['new']);
    await next.del('feed');
    expect((await old.get('feed'))?.value).toEqual(['old']);
  });

  // The old build read its rows, the new one wrote and busted, and only then does the fill land.
  test('a fill of one build in the air when the other busts is withdrawn', async () => {
    const client = fakeRedis();
    const gate = Promise.withResolvers<void>();
    const joined = Promise.withResolvers<void>();
    const slow = redisTier({
      buildId: 'old',
      rng: () => 0,
      client: {
        get: (key) => client.get(key),
        set: (key, value) => client.set(key, value),
        send: async (command, args) => {
          if (command === 'SET' && args[0]?.endsWith(':feed') === true) {
            joined.resolve();
            await gate.promise;
          }
          return client.send(command, args);
        },
      },
    });
    const filling = slow.set('feed', ['before the write'], { tags: [post] });
    await joined.promise;
    await build(client, 'new').invalidateTags([post]);
    gate.resolve();
    await filling;
    expect(await slow.get('feed')).toBeUndefined();
  });

  test('a build whose id holds the separator is still its own', async () => {
    const client = fakeRedis();
    await build(client, 'a:b').set('c', ['a:b'], { tags: [post] });
    expect(await build(client, 'a').get('b:c')).toBeUndefined();
    expect((await build(client, 'a').invalidateTags([post])).keys).toEqual(['c']);
  });
});

// With no `APP_VERSION`, 33.2 wrote under `x:dev` whatever its build. Upgraded and then rolled back, it
// reads that again; and while both releases run, each has to clear what the other wrote.
describe('a pod of 33.2 on the same Redis', () => {
  const [value, buckets] = ['x:dev:c:feed', ['x:dev:t2:{post}:1', 'x:dev:e2:{post}']] as const;

  test('what it stored is cleared by a bust of this release, and is never read', async () => {
    const client = fakeRedis();
    await client.send('SET', [value, '{"v":["10"],"t":["post:1"]}', 'PX', '300000']);
    for (const bucket of buckets) await client.send('ZADD', [bucket, '9e15', value]);
    const tier = build(client, 'new');
    expect(await tier.get('feed')).toBeUndefined();
    expect((await tier.invalidateTags([post])).keys).toEqual(['feed']);
    expect(await client.get(value)).toBeNull();
  });

  test('what this release stores is in the buckets its bust reads', async () => {
    const client = fakeRedis();
    await build(client, 'new').set('feed', ['a'], { tags: [post] });
    for (const bucket of buckets) expect(client.members(bucket)).toHaveLength(1);
  });

  // It wrote under `x:<APP_VERSION>`, which no bust here can name. Its own pods clear it on hearing
  // ours, for the frame names another scope (`broadcast.test.ts`); a rollback once they are gone has
  // to delete it by hand, as `wiki/Upgrading.md` says.
  test('what one with an APP_VERSION stored is its own to clear', async () => {
    const client = fakeRedis();
    await client.send('SET', ['x:1.4.0:c:feed', '{"v":["10"],"t":["post:1"]}', 'PX', '300000']);
    await client.send('ZADD', ['x:1.4.0:t2:{post}:1', '9e15', 'x:1.4.0:c:feed']);
    Bun.env['APP_VERSION'] = '1.4.0';
    const tier = redisTier({ client, rng: () => 0 });
    expect(tier.scope).toBe('x:dev');
    expect((await tier.invalidateTags([post])).keys).toEqual([]);
    expect(await client.get('x:1.4.0:c:feed')).not.toBeNull();
  });
});

// The app's name for a key is what is left of it, however long the prefix is and whatever is in it.
test.each([
  ['a build', 'v1', 'app:eu:dev:c2:v1:query:feed:1'],
  ['no build', null, 'app:eu:c:query:feed:1'],
])(
  'under a prefix of its own, with %s, a bust tells the key the app used',
  async (_w, id, stored) => {
    const client = fakeRedis();
    const tier = redisTier({ client, prefix: 'app:eu', buildId: id, rng: () => 0 });
    await tier.set('query:feed:1', ['a'], { tags: [post] });
    expect(client.sent.findLast((entry) => entry[0] === 'SET')?.[1]).toBe(stored);
    expect((await tier.invalidateTags([post])).keys).toEqual(['query:feed:1']);
  },
);

describe('which build a tier writes for', () => {
  // `runtime.ts` builds its tier while the app loads, before the boot has worked out the build.
  test('the one the boot resolved, asked when a key is written', async () => {
    const client = fakeRedis();
    const tier = redisTier({ client, rng: () => 0 });
    release = installBuildId('sha-1');
    expect(await keyWritten(tier, client)).toBe('x:dev:c2:sha-1:feed');
  });

  test('APP_VERSION outside a boot, and `dev` with neither', async () => {
    const client = fakeRedis();
    const tier = redisTier({ client, rng: () => 0 });
    Bun.env['APP_VERSION'] = '1.4.0';
    expect(await keyWritten(tier, client)).toBe('x:dev:c2:1.4.0:feed');
    delete Bun.env['APP_VERSION'];
    expect(await keyWritten(tier, client)).toBe('x:dev:c2:dev:feed');
  });

  // After a restore the cache holds newer values than the rows: the runbook's way out of that is a new
  // `APP_VERSION` on the image that is running.
  test('a new APP_VERSION on the same image reads nothing of the old one', async () => {
    const client = fakeRedis();
    const tier = redisTier({ client, rng: () => 0 });
    release = installBuildId('sha-1');
    Bun.env['APP_VERSION'] = 'before-restore';
    await tier.set('feed', ['newer than the rows']);
    Bun.env['APP_VERSION'] = 'after-restore';
    expect(await tier.get('feed')).toBeUndefined();
    expect(await keyWritten(tier, client)).toBe('x:dev:c2:after-restore%2Bsha-1:feed');
  });

  test('nobody with `buildId: null`, for an app that versions its own payloads', async () => {
    const client = fakeRedis();
    release = installBuildId('sha-1');
    expect(await keyWritten(redisTier({ client, buildId: null, rng: () => 0 }), client)).toBe(
      'x:c:feed',
    );
  });
});
