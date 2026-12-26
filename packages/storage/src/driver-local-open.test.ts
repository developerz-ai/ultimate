// The local pinned read across overwrites that land after the check and before the first pull. ext4
// hands a freed inode straight back, so two puts can leave a NEW revision at the OLD inode number:
// identity by inode alone served v3's bytes under v1's etag.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory API and no recursive remove; the local disk needs a real root.
import { mkdtemp, readdir, rm } from 'node:fs/promises';
// why: Bun exposes no `tmpdir()`; `node:os` is the only way to ask the platform for it.
import { tmpdir } from 'node:os';
import type { StorageDriver } from './driver';
import { localDriver } from './driver-local';

const KEY = 'org/o1/v.txt';
const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);

let root = '';
let disk: StorageDriver;

beforeEach(async () => {
  root = await mkdtemp(`${tmpdir()}/ultimate-local-open-`);
  disk = localDriver({ root, signingSecret: 's' });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('an unpinned local read', () => {
  // Three chunks and a bit: every boundary of the pull loop, and the end nobody was told.
  const big = Uint8Array.from({ length: 3 * 256 * 1024 + 17 }, (_, at) => at % 251);
  const read = async (body: ReadableStream<Uint8Array>) =>
    Buffer.from(await new Response(body).arrayBuffer());

  test('streams the whole object, any window of it, and an empty one', async () => {
    await disk.put(KEY, big);
    expect((await read(await disk.stream(KEY))).equals(big)).toBe(true);
    const chunk = 256 * 1024;
    for (const [first, last] of [
      [0, 0],
      [chunk - 1, chunk],
      [10, 2 * chunk + 3],
      [big.length - 1, big.length - 1],
    ] as const) {
      const part = await read(await disk.streamRange(KEY, [first, last]));
      expect(part.equals(big.subarray(first, last + 1))).toBe(true);
    }
    await disk.put(KEY, new Uint8Array());
    expect(await read(await disk.stream(KEY))).toHaveLength(0);
  });

  const LINUX = process.platform === 'linux';
  test.skipIf(!LINUX)(
    'a stream nobody reads holds no file open, and a cancelled one lets go',
    async () => {
      await disk.put(KEY, big);
      const open = async (): Promise<number> =>
        (await readdir('/proc/self/fd', { encoding: 'utf8' })).length;
      const before = await open();
      const unread = await Promise.all(Array.from({ length: 20 }, () => disk.stream(KEY)));
      expect(await open()).toBeLessThan(before + 20);
      for (const body of unread) {
        const reader = body.getReader();
        await reader.read();
        await reader.cancel();
      }
      expect(await open()).toBeLessThan(before + 20);
    },
  );
});

describe('a pinned local read', () => {
  test('two overwrites before the first pull are refused, never served under the old etag', async () => {
    for (let round = 0; round < 10; round += 1) {
      await disk.put(KEY, bytesOf(`v1 of round ${round}`));
      const v1 = await disk.stat(KEY);
      const body = await disk.stream(KEY, { etag: v1?.etag ?? '' });
      await disk.put(KEY, bytesOf(`v2 of round ${round}, longer`));
      await disk.put(KEY, bytesOf(`v3 of round ${round}`));
      const read = await new Response(body).text().catch((error: unknown) => error);
      expect(read).toBeUltimateError('X_STORAGE_OBJECT_CHANGED');
    }
  });

  test('with no write in between, the pinned bytes are served', async () => {
    await disk.put(KEY, bytesOf('only version'));
    const object = await disk.stat(KEY);
    const body = await disk.stream(KEY, { etag: object?.etag ?? '' });
    expect(await new Response(body).text()).toBe('only version');
  });

  test('a key deleted before the first pull is X_STORAGE_NOT_FOUND, never an empty body', async () => {
    await disk.put(KEY, bytesOf('soon gone'));
    const object = await disk.stat(KEY);
    const body = await disk.stream(KEY, { etag: object?.etag ?? '' });
    await disk.delete(KEY);
    const read = await new Response(body).text().catch((error: unknown) => error);
    expect(read).toBeUltimateError('X_STORAGE_NOT_FOUND');
  });

  test('a reader that cancels part-way releases the file, and a later pinned read still serves', async () => {
    const big = new Uint8Array(1024 * 1024).fill(9);
    await disk.put(KEY, big);
    const object = await disk.stat(KEY);
    const reader = (await disk.stream(KEY, { etag: object?.etag ?? '' })).getReader();
    const first = await reader.read();
    expect(first.value?.byteLength).toBeLessThan(big.byteLength);
    await reader.cancel();
    const again = await disk.streamRange(KEY, [10, 19], { etag: object?.etag ?? '' });
    expect([...new Uint8Array(await new Response(again).arrayBuffer())]).toEqual(
      new Array<number>(10).fill(9),
    );
  });
});
