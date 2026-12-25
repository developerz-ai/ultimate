// Metadata s3 refuses is refused on every disk: a green suite on the memory disk was the first
// anyone heard of `X_INVARIANT` in production.

import { afterEach, expect, test } from 'bun:test';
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
import { objectHeaders } from './driver-s3-lock';
import { METADATA } from './metadata-header-fixture';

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

const verdictOf = (run: () => Promise<unknown>): Promise<string> =>
  run().then(
    () => 'taken',
    (error: unknown) => stringField(error, 'code') ?? String(error),
  );

const EXPECTED = METADATA.map(([metadata, verdict]) => [
  metadata,
  verdict === 'taken' ? 'taken' : 'X_INVARIANT',
]);

test.each(disks)('the %s disk refuses what s3 refuses, and stores nothing', async (_name, open) => {
  const disk = await open();
  const [put, streamed]: [unknown[], unknown[]] = [[], []];
  for (const [index, [metadata]] of METADATA.entries()) {
    const [whole, parts] = [`put-${String(index)}.txt`, `stream-${String(index)}.txt`];
    const verdict = await verdictOf(() => disk.put(whole, body, { metadata }));
    put.push([metadata, verdict]);
    expect((await disk.stat(whole))?.metadata).toEqual(verdict === 'taken' ? metadata : undefined);
    const stream = new Blob([body]).stream();
    streamed.push([
      metadata,
      await verdictOf(() => disk.putStream(parts, stream, { maxBytes: 64, metadata })),
    ]);
  }
  expect(put).toEqual(EXPECTED);
  expect(streamed).toEqual(EXPECTED);
});

test('s3 refuses the same metadata', async () => {
  const answers = [];
  for (const [metadata] of METADATA) {
    answers.push([metadata, await verdictOf(async () => objectHeaders({ metadata }))]);
  }
  expect(answers).toEqual(EXPECTED);
});

test('the refusal names the field and the edit, and never the value', async () => {
  const refused = await memoryStorageDriver()
    .put('a.txt', body, { metadata: { title: 'poufne żółw' } })
    .catch((error: unknown) => error);
  const [cause, fix] = [stringField(refused, 'cause') ?? '', stringField(refused, 'fix')];
  expect(cause).toContain("name 'title'");
  expect(fix).toContain('{ metadata: { title: encodeURIComponent(title) } }');
  expect(fix).toContain('decodeURIComponent');
  expect(`${cause}${String(refused)}`).not.toContain('poufne');
});
