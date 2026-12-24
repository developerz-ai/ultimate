// Metadata s3 refuses, on the disks a test runs on: kept, as it always was, and said out loud. A
// green suite on the memory disk was the first anyone heard of `X_INVARIANT` in production.

import { afterEach, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive and no recursive delete.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { installLogSink, stringField } from '@ultimat3/core';
import type { StorageDriver } from './driver';
import { localDriver } from './driver-local';
import { memoryStorageDriver } from './driver-memory';
import { objectHeaders } from './driver-s3-lock';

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
/** The `fake.*` lines `run` logged; every other line is some other test's business. */
async function warned(run: () => Promise<unknown>): Promise<readonly Record<string, unknown>[]> {
  const lines: Record<string, unknown>[] = [];
  const release = installLogSink((line) => lines.push(JSON.parse(line)));
  try {
    await run();
  } finally {
    release();
  }
  return lines.filter((line) => String(line['msg']).startsWith('fake.'));
}

/** A field name no other test in the process has used: each is said once. */
let next = 0;
const field = (): string => {
  next += 1;
  return `metadata-header-${String(next)}`;
};

describe.each(disks)('the %s disk', (name, open) => {
  test('keeps metadata s3 refuses, and says so once per field', async () => {
    const disk = await open();
    const title = field();
    const put = () => disk.put('a.txt', body, { metadata: { [title]: 'żółw' } });
    const lines = await warned(async () => {
      expect((await put()).metadata).toEqual({ [title]: 'żółw' });
      await put();
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: 'warn', msg: 'fake.storage.metadata' });
    expect(lines[0]?.['cause']).toContain(`the ${name} disk kept metadata s3 refuses`);
    expect(lines[0]?.['cause']).toContain(title);
    expect(lines[0]?.['fix']).toContain('encodeURIComponent');
  });

  test('says so of a streamed body and of a name that is no header', async () => {
    const disk = await open();
    const title = `${field()} (draft)`;
    const lines = await warned(async () => {
      await disk.putStream?.('b.txt', new Blob([body]).stream(), {
        maxBytes: 64,
        metadata: { [title]: 'plain' },
      });
    });
    expect(lines).toHaveLength(1);
  });

  test('is silent on metadata s3 takes', async () => {
    const disk = await open();
    const metadata = { [field()]: encodeURIComponent('żółw'), uploadedBy: 'user-1' };
    expect(await warned(() => disk.put('c.txt', body, { metadata }))).toEqual([]);
  });
});

test('what is said of a fake is what s3 does: the same metadata, the same rule', () => {
  for (const metadata of [{ title: 'żółw' }, { 'a b': 'x' }, { title: 'a\nb' }, { '': 'x' }]) {
    let code: string | undefined;
    try {
      objectHeaders({ metadata });
    } catch (error) {
      code = stringField(error, 'code');
    }
    expect(code).toBe('X_INVARIANT');
  }
});
