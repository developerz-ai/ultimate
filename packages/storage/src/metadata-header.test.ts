// Metadata s3 refuses is refused on every disk: a green suite on the memory disk was the first
// anyone heard of `X_INVARIANT` in production.

import { afterEach, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive and no recursive delete.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { stringField } from '@ultimat3/core';
import type { StorageDriver } from './driver';
import { localDriver } from './driver-local';
import { memoryStorageDriver } from './driver-memory';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const disks: readonly (readonly [string, () => Promise<StorageDriver>])[] = [
  ['memory', async () => memoryStorageDriver()],
  [
    'local',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'x-storage-metadata-'));
      roots.push(root);
      return localDriver({ root, signingSecret: 'metadata-header-test-secret-0123456789' });
    },
  ],
];

const body = new TextEncoder().encode('x');
describe.each(disks)('the %s disk', (_name, open) => {
  test.each([
    ['a value', { title: 'żółw' }],
    ['a name', { 'title (draft)': 'plain' }],
    ['a line break', { title: 'a\nb' }],
  ])('refuses metadata s3 refuses, and stores nothing: %s', async (_what, metadata) => {
    const disk = await open();
    const code = (write: Promise<unknown>): Promise<string> =>
      write.then(
        () => 'stored',
        (error: unknown) => String(stringField(error, 'code')),
      );
    expect(await code(disk.put('a.txt', body, { metadata }))).toBe('X_INVARIANT');
    const stream = new Blob([body]).stream();
    expect(
      await code(Promise.resolve(disk.putStream?.('b.txt', stream, { maxBytes: 64, metadata }))),
    ).toBe('X_INVARIANT');
    expect(await disk.stat('a.txt')).toBeUndefined();
  });

  test('takes what s3 takes', async () => {
    const disk = await open();
    const metadata = { title: encodeURIComponent('żółw'), uploadedBy: 'user-1' };
    expect((await disk.put('c.txt', body, { metadata })).metadata).toEqual(metadata);
  });
});
