// The local pinned read across overwrites that land after the check and before the first pull. ext4
// hands a freed inode straight back, so two puts can leave a NEW revision at the OLD inode number:
// identity by inode alone served v3's bytes under v1's etag.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory API and no recursive remove; the local disk needs a real root.
import { mkdtemp, open, readdir, readlink, rename, rm } from 'node:fs/promises';
// why: Bun exposes no `tmpdir()`; `node:os` is the only way to ask the platform for it.
import { tmpdir } from 'node:os';
import type { StorageDriver } from './driver';
import { localDriver } from './driver-local';
import { sidecarPathOf } from './driver-local-write';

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

const LINUX = process.platform === 'linux';

/** How many descriptors this process holds on the object's file, which nothing else opens. */
const held = async (): Promise<number> => {
  const links = (await readdir('/proc/self/fd')).map((fd) =>
    // The one the listing itself was read through is gone by now.
    readlink(`/proc/self/fd/${fd}`).catch(() => ''),
  );
  return (await Promise.all(links)).filter((path) => path === `${root}/${KEY}`).length;
};

/** Looks until `done`, and fails as `otherwise` well before the test's own time is up. */
const soon = async (otherwise: string, done: () => boolean | Promise<boolean>): Promise<void> => {
  const deadline = performance.now() + 3_000;
  while (!(await done())) {
    if (performance.now() > deadline) expect.unreachable(otherwise);
    await Bun.sleep(0);
  }
};

/**
 * The sidecar as a pipe: a pinned read opens the object, then waits here for what describes it.
 * `opened` settles once it does, and `describe` lets it go on.
 */
const pipedSidecar = async () => {
  const path = `${root}/${sidecarPathOf(KEY)}`;
  const recorded = await Bun.file(path).text();
  await rm(path);
  expect(Bun.spawnSync(['mkfifo', path], { timeout: 10_000 }).success).toBe(true);
  return {
    opened: async () => {
      const pipe = await open(path, 'w');
      return {
        describe: async (): Promise<void> => {
          try {
            await pipe.writeFile(recorded);
          } finally {
            await pipe.close();
          }
        },
      };
    },
  };
};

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

  test('a key that became the parent of another before the first pull is not found', async () => {
    const starts = [() => disk.stream(KEY), () => disk.streamRange(KEY, [0, 0])];
    for (const start of starts) {
      await disk.put(KEY, bytesOf('soon a directory'));
      const body = await start();
      await disk.delete(KEY);
      await disk.put(`${KEY}/under.txt`, bytesOf('x'));
      const read = await new Response(body).text().catch((error: unknown) => error);
      expect(read).toBeUltimateError('X_STORAGE_NOT_FOUND');
      await rm(`${root}/${KEY}`, { recursive: true });
    }
  });

  describe.skipIf(!LINUX)('and the file it holds open', () => {
    test('a stream nobody reads holds none, and a cancelled one lets go', async () => {
      await disk.put(KEY, big);
      const readers = (await Promise.all(Array.from({ length: 5 }, () => disk.stream(KEY)))).map(
        (body) => body.getReader(),
      );
      expect(await held()).toBe(0);
      for (const reader of readers) await reader.read();
      expect(await held()).toBe(5);
      for (const reader of readers) await reader.cancel();
      expect(await held()).toBe(0);
    });

    test('one cancelled while it opens lets go of what it was opening', async () => {
      await disk.put(KEY, big);
      const reader = (
        await disk.stream(KEY, { etag: (await disk.stat(KEY))?.etag ?? '' })
      ).getReader();
      const sidecar = await pipedSidecar();
      const first = reader.read();
      const opening = await sidecar.opened();
      try {
        expect(await held()).toBe(1);
        // Not awaited at once: one that waited for the open would wait for good.
        let cancelled = false;
        const cancelling = reader.cancel().then(() => {
          cancelled = true;
        });
        await soon('the cancel waits for the open', () => cancelled);
        await cancelling;
        expect(await first).toEqual({ done: true, value: undefined });
      } finally {
        // Also where one of those fails: the read would wait on the pipe for good.
        await opening.describe();
      }
      // Nobody waits for that open any more, so its end is looked for.
      await soon('the file is still open', async () => (await held()) === 0);
    });

    test('the last byte closes it, for a caller who takes no more', async () => {
      await disk.put(KEY, big);
      const etag = (await disk.stat(KEY))?.etag ?? '';
      const bodies = [
        await disk.streamRange(KEY, [7, 7]),
        await disk.streamRange(KEY, [7, 7], { etag }),
        await disk.streamRange(KEY, [big.length - 1, big.length + 9]),
      ];
      for (const body of bodies) {
        expect((await body.getReader().read()).value).toHaveLength(1);
        expect(await held()).toBe(0);
      }
      const whole = (await disk.stream(KEY)).getReader();
      for (let taken = 0; taken < big.length; ) {
        taken += (await whole.read()).value?.length ?? expect.unreachable('it ended early');
      }
      expect(await held()).toBe(0);
    });
  });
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

  // The path held v2 while it was opened and v1 again while it was described: what is described is
  // not what was opened.
  test.skipIf(process.platform === 'win32')(
    'another revision, opened just before the old one came back, is refused',
    async () => {
      await disk.put(KEY, bytesOf('v1'));
      const etag = (await disk.stat(KEY))?.etag ?? '';
      const body = await disk.stream(KEY, { etag });
      const replace = async (text: string): Promise<void> => {
        await Bun.write(`${root}/staged`, text);
        await rename(`${root}/staged`, `${root}/${KEY}`);
      };
      await replace('v2');
      const sidecar = await pipedSidecar();
      const read = new Response(body).text().catch((error: unknown) => error);
      const opening = await sidecar.opened();
      try {
        await replace('v1');
      } finally {
        await opening.describe();
      }
      expect(await read).toBeUltimateError('X_STORAGE_OBJECT_CHANGED');
    },
  );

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
