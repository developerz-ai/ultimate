// A double tap, or a client that sends its confirm again while the first still runs on another pod.
// One call moves the file; the other is told where it is, never that it does not exist, and never
// that it moved it too: a second "mover" that fails to write its row deletes the first one's file.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory API and no recursive remove.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no `tmpdir()`.
import { tmpdir } from 'node:os';
import { frozenClock } from '@ultimat3/core';
import { attachmentKey, pendingKey, pendingPrefix } from './attachment';
import { confirm, HELD, ORG, overlapped, PNG, TARGET } from './attachment-overlap-fixture';
import type { StorageDriver } from './driver';
import { localDriver } from './driver-local';
import { memoryStorageDriver } from './driver-memory';
import { s3Driver } from './driver-s3';
import { bytesOf, FAKE_ENV, FakeS3Client } from './driver-s3-fixture';
import { installUploadScanner } from './upload-scanner';

const KEY = pendingKey(ORG, 'u-1.png');
const ATTACHED = attachmentKey(ORG, TARGET, 'u-1.png');
const MOVED = ['moved', ATTACHED] as const;
const TOLD_WHERE = ['X_STORAGE_ALREADY_PROMOTED', ATTACHED] as const;

let root = '';
beforeEach(async () => {
  root = await mkdtemp(`${tmpdir()}/ultimate-overlap-`);
});
afterEach(() => rm(root, { recursive: true, force: true }));

const DISKS: readonly (readonly [string, () => StorageDriver])[] = [
  ['memory', () => memoryStorageDriver({ signingSecret: 'test-secret' })],
  ['local', () => localDriver({ root, signingSecret: 'test-secret' })],
  [
    's3',
    () => {
      const fake = new FakeS3Client();
      return s3Driver({ bucket: 'b', client: fake, fetch: fake.fetch, env: FAKE_ENV });
    },
  ],
];

describe.each(DISKS)('on the %s disk', (_name, open) => {
  test.each(HELD)(
    'one confirm held %s its %s: one moves the file, one is told where',
    async (when, method) => {
      const disk = open();
      await disk.put(KEY, PNG, { contentType: 'image/png' });
      const told = await overlapped(disk, KEY, [when, method]);
      const [first, second] = [told.held, told.other].sort((a) => (a[0] === 'moved' ? -1 : 1));
      expect([first, second]).toEqual([MOVED, TOLD_WHERE]);
      expect((await disk.get(ATTACHED)).bytes).toEqual(PNG);
      expect(await disk.exists(KEY)).toBe(false);
    },
  );

  test('four at once: one moves it', async () => {
    const disk = open();
    await disk.put(KEY, PNG, { contentType: 'image/png' });
    const told = await Promise.all([1, 2, 3, 4].map(() => confirm(disk, KEY)));
    expect(told.filter(([what]) => what === 'moved')).toEqual([MOVED]);
    expect(told.filter(([what]) => what !== 'moved')).toEqual([TOLD_WHERE, TOLD_WHERE, TOLD_WHERE]);
  });

  test('a confirm whose process died after the copy: the next is told where the file is', async () => {
    const disk = open();
    await disk.put(KEY, PNG, { contentType: 'image/png' });
    await disk.copy(KEY, ATTACHED);
    expect(await confirm(disk, KEY)).toEqual(TOLD_WHERE);
  });

  // `pendingKey` is exported, so an app may name its uploads itself, and use a name twice.
  test('another file under the same name still replaces the attached one', async () => {
    const disk = open();
    const next = new Uint8Array([...PNG, 1, 2, 3]);
    await disk.put(KEY, PNG, { contentType: 'image/png' });
    expect(await confirm(disk, KEY)).toEqual(MOVED);
    await disk.put(KEY, next, { contentType: 'image/png' });
    expect(await confirm(disk, KEY)).toEqual(MOVED);
    expect((await disk.get(ATTACHED)).bytes).toEqual(next);
    expect(await disk.exists(KEY)).toBe(false);
  });

  test('a refusal of the file itself is never answered as a file that was attached', async () => {
    const disk = open();
    await disk.put(ATTACHED, PNG, { contentType: 'image/png' });
    await disk.put(KEY, bytesOf('<!DOCTYPE html><p>'), { contentType: 'image/png' });
    expect(await confirm(disk, KEY)).toEqual(['X_STORAGE_TYPE_REJECTED', undefined]);
  });
});

test('with a scanner, the call that moved nothing leaves no copy of its own behind', async () => {
  const release = installUploadScanner({ name: 'clean', scan: async () => ({ verdict: 'clean' }) });
  try {
    for (const [, open] of DISKS.slice(0, 2)) {
      for (const held of HELD) {
        const disk = open();
        await disk.put(KEY, PNG, { contentType: 'image/png' });
        const told = await overlapped(disk, KEY, held);
        expect([told.held[0], told.other[0]].sort()).toEqual([
          'X_STORAGE_ALREADY_PROMOTED',
          'moved',
        ]);
        expect((await disk.list({ prefix: pendingPrefix(ORG) })).rows).toEqual([]);
        await disk.delete(ATTACHED);
      }
    }
  } finally {
    release();
  }
});

test('the same file attached earlier under a name used twice is not a doubled confirm', async () => {
  const clock = frozenClock('2026-12-01T00:00:00Z');
  for (const disk of [
    memoryStorageDriver({ signingSecret: 'test-secret', clock }),
    localDriver({ root, signingSecret: 'test-secret', clock }),
  ]) {
    for (let turn = 0; turn < 2; turn += 1) {
      clock.advance(5_000);
      await disk.put(KEY, PNG, { contentType: 'image/png' });
      clock.advance(5_000);
      expect(await confirm(disk, KEY)).toEqual(MOVED);
      expect(await disk.exists(KEY)).toBe(false);
    }
  }
});

test('a move whose answer is lost: told where the file is, never that it failed', async () => {
  const fake = new FakeS3Client();
  let copies = 0;
  const disk = s3Driver({
    bucket: 'b',
    client: fake,
    env: FAKE_ENV,
    fetch: async (url, init) => {
      const answer = await fake.fetch(url, init);
      if (init.headers['x-amz-copy-source'] === undefined) return answer;
      copies += 1;
      return Promise.reject(new TypeError('The socket connection was closed unexpectedly'));
    },
  });
  await disk.put(KEY, PNG, { contentType: 'image/png' });
  expect(await confirm(disk, KEY)).toEqual(TOLD_WHERE);
  expect(copies).toBe(1);
  expect((await disk.get(ATTACHED)).bytes).toEqual(PNG);
});
