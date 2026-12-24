// The browser takes the disk away under an open page: a sign-out in ANOTHER tab answers with
// `Clear-Site-Data`, which closes every connection of the site. The next write in this tab was an
// uncaught `InvalidStateError`, on every like, for as long as the tab stayed open.

import { expect, test } from 'bun:test';
import type { UltimateError } from '@ultimat3/core';
import { fakeIndexedDb } from './idb-fake-fixture';
import { openLocalStore } from './local-store-idb';

const opened = async () => {
  const idb = fakeIndexedDb();
  const warned: UltimateError[] = [];
  const store = await openLocalStore({ indexedDB: idb, warn: (error) => warned.push(error) });
  return { idb, store, warned };
};
const row = { type: 'posts', key: 'p1', row: { id: 'p1', likes: 2 } };

test('the page goes on in memory, told once, and nothing of it reaches a disk that was emptied', async () => {
  const { idb, store, warned } = await opened();
  await store.write('p:u1', [row], []);
  for (const connection of idb.connections) connection.close();

  await store.write('p:u1', [{ ...row, key: 'p2' }], []);
  await store.writeQueue('p:u1', { puts: [], deletes: [], nextSeq: 3 });
  const held = (await store.rows('p:u1')).get('posts');
  expect(Object.keys(held ?? {})).toEqual(['p2']);
  expect((await store.queue('p:u1'))?.nextSeq).toBe(3);
  await store.wipe('p:u1');
  await store.wipeOthers('p:u2');

  expect(store.kind).toBe('memory');
  expect(warned.map((error) => error.code)).toEqual(['X_LOCAL_STORE_UNAVAILABLE']);
  // Signed out elsewhere: this member's rows are not written back after the wipe.
  expect(idb.connections).toHaveLength(1);
});

test('a connection this tab gave up for a newer tab still refuses: that write is not "queued"', async () => {
  const { idb, store, warned } = await opened();
  idb.versionChange();
  await expect(store.writeQueue('p:u1', { puts: [], deletes: [], nextSeq: 3 })).rejects.toThrow();
  expect([store.kind, warned.length]).toEqual(['indexeddb', 0]);
});

test('any other failure is the caller’s, as it was', async () => {
  const idb = fakeIndexedDb({ quotaExceeded: true });
  const store = await openLocalStore({ indexedDB: idb, warn: () => undefined });
  await expect(store.write('p:u1', [row], [])).rejects.toMatchObject({
    name: 'QuotaExceededError',
  });
  expect(store.kind).toBe('indexeddb');
});
