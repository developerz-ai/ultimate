// Single responsibility: which server a cache fill reads when there is a standby. An entry that is
// kept until its tag is busted must be filled from the primary, or a standby milliseconds behind the
// bust refills it with the row the write replaced. What that costs the primary is counted here too.
// The same story on a real standby with its replay paused is `cache-replica.live`.

import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  type CacheTag,
  declareTags,
  invalidateTags,
  isolateDeclaredTags,
  isolateTiers,
  lruTier,
  registerTier,
  resetTiers,
  tag,
} from '@ultimat3/cache';
import { ctxOf } from '@ultimat3/core';
import {
  db,
  type ReplicatedClient,
  recordingClient,
  replicatedClient,
  setDbClient,
  sql,
  withReplicaReads,
} from '@ultimat3/db';
import { readOnce, readThrough } from './cache';

const restoreTags = isolateDeclaredTags();
declareTags(['post']);
const POST = tag('post');
let restoreTiers: (() => void) | undefined;
let client: ReplicatedClient;

beforeEach(() => {
  restoreTiers = isolateTiers();
  resetTiers();
  registerTier(lruTier());
  // The write has committed on the primary; the standby has not replayed it.
  client = replicatedClient(
    recordingClient().on('select title', { rows: [{ title: 'new' }] }),
    recordingClient().on('select title', { rows: [{ title: 'old' }] }),
  );
  setDbClient(client);
});

afterEach(() => {
  setDbClient(undefined);
  restoreTiers?.();
});

afterAll(() => restoreTags());

const load = (): Promise<readonly { title: string }[]> =>
  db().query<{ title: string }>(sql`select title from posts`);

/** One visitor's request, as the boot frames it, reading one cached query. */
const visit = (tags: readonly CacheTag[] = [POST], key = 'post:1') =>
  withReplicaReads(async (scope) => {
    const rows = await readThrough(ctxOf({}), key, 60_000, load, tags);
    return { title: rows[0]?.title, wrote: scope.wrote };
  });

describe('a tagged entry is filled from the primary', () => {
  test('right after the bust another visitor stores the new row, and everyone after gets it', async () => {
    await invalidateTags([POST]);
    expect((await visit()).title).toBe('new');
    expect((await visit()).title).toBe('new');
    expect(client.stats).toMatchObject({ replica: 0, primary: 1 });
  });

  test('a fill is not a write: the visitor`s other reads stay on the replica', async () => {
    await withReplicaReads(async (scope) => {
      const ctx = ctxOf({});
      await readThrough(ctx, 'post:1', 60_000, load, [POST]);
      expect(scope.wrote).toBe(false);
      expect(await readOnce(ctx, 'uncached', load)).toEqual([{ title: 'old' }]);
    });
    expect(client.stats).toMatchObject({ replica: 1, primary: 1 });
  });

  test('a stampede costs the primary one read per key, and a hit costs it none', async () => {
    const keys = ['post:1', 'post:2', 'post:3'];
    const crowd = (): Promise<unknown> =>
      Promise.all(Array.from({ length: 300 }, (_, n) => visit([POST], keys[n % keys.length])));
    await crowd();
    expect(client.stats).toMatchObject({ replica: 0, primary: 3 });
    await crowd();
    expect(client.stats).toMatchObject({ replica: 0, primary: 3 });
    await invalidateTags([POST]);
    await crowd();
    expect(client.stats).toMatchObject({ replica: 0, primary: 6 });
  });
});

test('an entry with no tag promises its ttl and nothing else: its fill stays on the replica', async () => {
  expect((await visit([])).title).toBe('old');
  expect(client.stats).toMatchObject({ replica: 1, primary: 0 });
});
