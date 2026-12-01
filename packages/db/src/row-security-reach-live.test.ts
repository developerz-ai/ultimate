// The reading `rowSecureClient` judges by is dropped the moment the schema is announced changed,
// and read anew; a client that cannot hear the announcement never has one. A fake client answers
// the catalog reads and hands the test the LISTEN callbacks.

import { describe, expect, test } from 'bun:test';
import type { DbClient } from './client';
import { dbUnavailable } from './errors';
import { watchRowSecurityReach } from './row-security-reach-live';
import { SCHEMA_CHANGED_CHANNEL } from './schema-changed';
import type { SqlFragment } from './sql';

interface Relation {
  readonly name: string;
  readonly open: boolean;
}

function catalogClient(relations: () => readonly Relation[] | Promise<readonly Relation[]>) {
  const heard: {
    channel?: string;
    notify?: (payload: string) => void;
    redialed?: (() => void) | undefined;
  } = {};
  let reads = 0;
  let unlistened = 0;
  const client = {
    query: async <T>(fragment: SqlFragment): Promise<readonly T[]> => {
      if (!fragment.text.includes('pg_class')) return [];
      reads += 1;
      return (await relations()) as readonly T[];
    },
    // The one-row reading: no app domain with a CHECK, no tenant the role presets.
    one: async <T>(): Promise<T | null> => ({ checked: false, preset: false }) as T,
    execute: async () => 0,
    listen: async (
      channel: string,
      onNotify: (payload: string) => void,
      onListening?: () => void,
    ) => {
      heard.channel = channel;
      heard.notify = onNotify;
      heard.redialed = onListening;
      onListening?.();
      return {
        unlisten: async () => {
          unlistened += 1;
        },
      };
    },
  };
  return { client, heard, unlistened: () => unlistened, reads: () => reads };
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
}

/**
 * Catalog reads the test answers by hand once `block()` is called: `started(n)` resolves when the
 * n-th blocked read has begun, with the handle that answers it.
 */
function blockedReads() {
  let blocked = false;
  const handles: Deferred<readonly Relation[]>[] = [];
  const waiters: Deferred<Deferred<readonly Relation[]>>[] = [];
  const waiter = (n: number) => {
    while (waiters.length <= n) waiters.push(Promise.withResolvers());
    return waiters[n] as Deferred<Deferred<readonly Relation[]>>;
  };
  return {
    block: () => {
      blocked = true;
    },
    relations: (): readonly Relation[] | Promise<readonly Relation[]> => {
      if (!blocked) return [{ name: 'notes', open: true }];
      const handle = Promise.withResolvers<readonly Relation[]>();
      waiter(handles.length).resolve(handle);
      handles.push(handle);
      return handle.promise;
    },
    started: (n: number) => waiter(n).promise,
  };
}

describe('watchRowSecurityReach', () => {
  test('an announcement drops the reading at once, then reads the catalog again', async () => {
    let relations: readonly Relation[] = [{ name: 'notes', open: true }];
    const { client, heard } = catalogClient(() => relations);
    const watch = await watchRowSecurityReach(client);
    await watch.settled();
    expect(heard.channel).toBe(SCHEMA_CHANGED_CHANNEL);
    expect(watch.current()?.open.has('notes')).toBe(true);

    relations = [{ name: 'notes', open: false }];
    heard.notify?.('');
    // Framing everything until the new reading lands: never the stale "open".
    expect(watch.current()).toBeUndefined();
    await watch.settled();
    expect(watch.current()?.open.has('notes')).toBe(false);
    expect(watch.current()?.guarded.has('notes')).toBe(true);
  });

  test('a re-dialled session reads again: a notification sent while it was down is lost', async () => {
    let relations: readonly Relation[] = [{ name: 'notes', open: true }];
    const { client, heard } = catalogClient(() => relations);
    const watch = await watchRowSecurityReach(client);
    await watch.settled();
    relations = [{ name: 'notes', open: false }];
    heard.redialed?.();
    expect(watch.current()).toBeUndefined();
    await watch.settled();
    expect(watch.current()?.open.has('notes')).toBe(false);
  });

  test('announcements during a reading ask for one more, never one each', async () => {
    const { client, heard, reads } = catalogClient(() => [{ name: 'notes', open: true }]);
    const watch = await watchRowSecurityReach(client);
    await watch.settled();
    const before = reads();
    for (let n = 0; n < 5; n += 1) heard.notify?.('');
    await watch.settled();
    expect(reads() - before).toBe(2);
    expect(watch.current()?.open.has('notes')).toBe(true);
  });

  test('a superseded reading never lands: the follow-up one does', async () => {
    const reads = blockedReads();
    const { client, heard } = catalogClient(reads.relations);
    const watch = await watchRowSecurityReach(client);
    await watch.settled();
    reads.block();
    heard.notify?.('');
    heard.notify?.('');
    // The first reading answers the old catalog after the second announcement: dropped.
    (await reads.started(0)).resolve([{ name: 'notes', open: true }]);
    const second = await reads.started(1);
    expect(watch.current()).toBeUndefined();
    second.resolve([{ name: 'notes', open: false }]);
    await watch.settled();
    expect(watch.current()?.open.has('notes')).toBe(false);
  });

  test('a superseded reading that fails still leaves the newer one read', async () => {
    const reads = blockedReads();
    const { client, heard } = catalogClient(reads.relations);
    const watch = await watchRowSecurityReach(client);
    await watch.settled();
    reads.block();
    heard.notify?.('');
    heard.notify?.('');
    (await reads.started(0)).reject(dbUnavailable('catalog unreachable'));
    (await reads.started(1)).resolve([{ name: 'notes', open: false }]);
    await watch.settled();
    expect(watch.current()?.open.has('notes')).toBe(false);
  });

  test('a stopped watch answers nothing, and a reading in flight lands nowhere', async () => {
    const { client, heard, unlistened } = catalogClient(() => [{ name: 'notes', open: true }]);
    const watch = await watchRowSecurityReach(client);
    await watch.settled();
    heard.notify?.('');
    await watch.stop();
    await watch.settled();
    expect(watch.current()).toBeUndefined();
    expect(unlistened()).toBe(1);
  });

  test('a reading that fails leaves every bare statement framed', async () => {
    let fail = false;
    const { client, heard } = catalogClient(() => {
      if (fail) throw dbUnavailable('catalog unreachable');
      return [{ name: 'notes', open: true }];
    });
    const watch = await watchRowSecurityReach(client);
    await watch.settled();
    fail = true;
    heard.notify?.('');
    await watch.settled();
    expect(watch.current()).toBeUndefined();
  });

  test('a client that cannot hear the announcement never skips the framing', async () => {
    const plain: DbClient = {
      query: async () => [],
      one: async () => null,
      execute: async () => 0,
    };
    expect((await watchRowSecurityReach(plain)).current()).toBeUndefined();
    const { client } = catalogClient(() => [{ name: 'notes', open: true }]);
    const pooled = Object.assign(client, { pooler: 'transaction' as const });
    expect((await watchRowSecurityReach(pooled)).current()).toBeUndefined();
  });

  test('a boot whose first reading fails serves framed, and keeps listening', async () => {
    let fail = true;
    const { client, heard, unlistened } = catalogClient(() => {
      if (fail) throw dbUnavailable('catalog unreachable');
      return [{ name: 'notes', open: true }];
    });
    const watch = await watchRowSecurityReach(client);
    await watch.settled();
    expect(watch.current()).toBeUndefined();
    expect(unlistened()).toBe(0);
    fail = false;
    heard.notify?.('');
    await watch.settled();
    expect(watch.current()?.open.has('notes')).toBe(true);
  });

  test('the boot never waits on a reading: a schema that keeps changing cannot hold it', async () => {
    const reads = blockedReads();
    reads.block();
    const { client } = catalogClient(reads.relations);
    const watch = await watchRowSecurityReach(client);
    expect(watch.current()).toBeUndefined();
    (await reads.started(0)).resolve([{ name: 'notes', open: true }]);
    await watch.settled();
    expect(watch.current()?.open.has('notes')).toBe(true);
  });

  test('a LISTEN that fails serves with every bare statement framed, never a failed boot', async () => {
    const { client } = catalogClient(() => [{ name: 'notes', open: true }]);
    const refusing = Object.assign(client, {
      listen: async () => {
        throw dbUnavailable('no listening session');
      },
    });
    const watch = await watchRowSecurityReach(refusing);
    expect(watch.current()).toBeUndefined();
  });

  test('stop returns only after the reading in flight sent its last query', async () => {
    const reads = blockedReads();
    const { client, heard } = catalogClient(reads.relations);
    const watch = await watchRowSecurityReach(client);
    await watch.settled();
    reads.block();
    heard.notify?.('');
    const handle = await reads.started(0);
    let stopped = false;
    const stopping = watch.stop().then(() => {
      stopped = true;
    });
    // Every promise chain drains (an event-loop turn), the reading still blocked: stop waits on it.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(stopped).toBe(false);
    handle.resolve([{ name: 'notes', open: true }]);
    await stopping;
    expect(watch.current()).toBeUndefined();
  });
});
