// The local listing against a disk that changes under it: what is gone when the walk gets to it is
// only that, what stays is in every listing and on exactly one page, and a refusal is never an
// empty or a shorter answer.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun has no `chmod`, `mkdir`, `mkdtemp`, `readdir` or recursive remove, and a directory that
// is deleted or refused is what this file is about.
import { chmod, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
// why: Bun exposes no `tmpdir()`; `node:os` is the only way to ask the platform where its
// temporary directory is.
import { tmpdir } from 'node:os';
import type { StorageDriver, StorageListEntry } from './driver';
import { localDriver } from './driver-local';
import { RUNS_AS_ROOT } from './driver-local-fixture';
import { listLocalPage, type ReadDirectory } from './driver-local-list';
import { MULTIPART_DIR } from './driver-local-multipart';
import { bytesOf, catchError } from './driver-s3-fixture';
import { isStorageError } from './errors';
import { abortStaleUploads } from './expire';

let root = '';
let disk: StorageDriver;

beforeEach(async () => {
  root = await mkdtemp(`${tmpdir()}/ultimate-list-`);
  disk = localDriver({ root, signingSecret: 'test-secret' });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const store = async (...keys: readonly string[]): Promise<void> => {
  for (const key of keys) await disk.put(key, bytesOf(key), { contentType: 'text/plain' });
};

const keysOf = (rows: readonly StorageListEntry[]): readonly string[] => rows.map(({ key }) => key);

/** Every key under the prefix, page by page. */
async function listed(prefix: string, limit: number): Promise<readonly string[]> {
  const keys: string[] = [];
  let cursor: string | null = null;
  do {
    const page = await disk.list({ prefix, limit, cursor });
    keys.push(...keysOf(page.rows));
    cursor = page.nextCursor;
  } while (cursor !== null);
  return keys;
}

const headOf = async (key: string): Promise<StorageListEntry> => ({ key, size: 0, etag: '' });

/** The whole listing with a hand on each directory just before it is read. */
const walked = async (before: ReadDirectory, prefix = ''): Promise<readonly string[]> =>
  keysOf(
    (await listLocalPage({ root, prefix, cursor: undefined, limit: 100, head: headOf }, before))
      .rows,
  );

const reallyRead: ReadDirectory = (path) => readdir(path, { withFileTypes: true });

const codeOf = (caught: unknown): string => (isStorageError(caught) ? caught.code : String(caught));

describe('a directory that goes away while the disk is listed', () => {
  test('deleted after its parent named it, it holds nothing, and the rest is still listed', async () => {
    await store('a.txt', 'org/o1/a.txt', 'org/o2/a.txt', 'org/o3/a.txt');
    const keys = await walked(async (path) => {
      if (path === `${root}/org/o2/`) await rm(path, { recursive: true });
      return reallyRead(path);
    });
    expect(keys).toEqual(['a.txt', 'org/o1/a.txt', 'org/o3/a.txt']);
  });

  test('replaced by a file, it is gone as well', async () => {
    await store('org/o1/a.txt', 'org/o2/a.txt', 'org/o3/a.txt');
    const keys = await walked(async (path) => {
      if (path === `${root}/org/o2/`) {
        await rm(path, { recursive: true });
        await Bun.write(`${root}/org/o2`, 'a file now');
      }
      return reallyRead(path);
    });
    expect(keys).toEqual(['org/o1/a.txt', 'org/o3/a.txt']);
  });

  test('only a directory that can hold a key of the prefix is opened, and `.meta/` never', async () => {
    await store('a.txt', 'org/o1/pending/a.txt', 'org/o1/row/a.txt', 'org/o2/a.txt');
    const opened: string[] = [];
    const keys = await walked((path) => {
      opened.push(path.slice(root.length));
      return reallyRead(path);
    }, 'org/o1/pen');
    expect(keys).toEqual(['org/o1/pending/a.txt']);
    expect(opened).toEqual(['/', '/org/', '/org/o1/', '/org/o1/pending/']);
  });

  // 40 rounds however long they take, and the neighbour touches only what is its own: a walk that is
  // right is right on every interleaving, so only FINDING a wrong one takes luck. What must never
  // depend on it is staged above.
  test('objects that stay are in every listing, beside a process that makes and deletes others', async () => {
    const staying = Array.from({ length: 40 }, (_, at) => `org/o1/kept-${at}/a.txt`).sort();
    await store(...staying);
    // Four directories at any time, and always the oldest goes. It ends by itself if nobody stops it.
    const neighbour = Bun.spawn(
      [
        process.execPath,
        '-e',
        `import { mkdirSync, rmdirSync } from 'node:fs';
         const come = (n) => ${JSON.stringify(`${root}/org/o1/come-`)} + n;
         for (let n = 0; n < 2_000_000; n += 1) {
           mkdirSync(come(n));
           if (n >= 4) rmdirSync(come(n - 4));
           if (n === 4) console.log('at it');
         }`,
      ],
      { stdout: 'pipe', stderr: 'inherit' },
    );
    const wrong: (readonly string[])[] = [];
    try {
      await neighbour.stdout.getReader().read();
      for (let round = 0; round < 40; round += 1) {
        const keys = await listed('org/', 25);
        if (keys.join() !== staying.join()) wrong.push(keys);
      }
    } finally {
      neighbour.kill('SIGKILL');
      await neighbour.exited;
    }
    expect(wrong).toEqual([]);
  });
});

describe('pages while objects come and go', () => {
  test('an object gone before it is read makes room for the next: no page is empty before the end', async () => {
    await store('a', 'b', 'c', 'd');
    const page = await listLocalPage({
      root,
      prefix: '',
      cursor: undefined,
      limit: 1,
      head: async (key) => (key < 'c' ? undefined : headOf(key)),
    });
    expect([keysOf(page.rows), page.nextCursor]).toEqual([['c'], 'c']);
  });

  test('a page goes on after its cursor, also when that object is gone and others have come', async () => {
    await store('b', 'd', 'f', 'h');
    const first = await disk.list({ limit: 2 });
    expect([keysOf(first.rows), first.nextCursor]).toEqual([['b', 'd'], 'd']);
    await disk.delete('d');
    await store('a', 'e');
    const second = await disk.list({ limit: 2, cursor: first.nextCursor });
    expect([keysOf(second.rows), second.nextCursor]).toEqual([['e', 'f'], 'f']);
    const third = await disk.list({ limit: 2, cursor: second.nextCursor });
    expect([keysOf(third.rows), third.nextCursor]).toEqual([['h'], null]);
  });
});

describe('a refusal is neither an empty nor a shorter listing', () => {
  test('a root nobody has written to is an empty disk', async () => {
    const unwritten = localDriver({ root: `${root}/not-yet`, signingSecret: 'test-secret' });
    expect(await unwritten.list()).toEqual({ rows: [], nextCursor: null, hasMore: false });
  });

  test.each(['EACCES', 'EPERM', 'EIO', 'EMFILE', 'ESTALE'])(
    'a directory below the root refused with %s is X_STORAGE_LIST_FAILED',
    async (code) => {
      await store('org/o1/a.txt', 'org/o2/a.txt');
      const refused = await catchError(() =>
        walked((path) =>
          path === `${root}/org/o2/`
            ? Promise.reject(Object.assign(new Error(`${code}: staged`), { code }))
            : reallyRead(path),
        ),
      );
      expect(codeOf(refused)).toBe('X_STORAGE_LIST_FAILED');
      expect(isStorageError(refused) ? refused.cause : '').toContain(`${code}: staged`);
    },
  );

  test.skipIf(RUNS_AS_ROOT)(
    'objects in a directory that may be listed and not entered are refused, never left out',
    async () => {
      await store('org/o1/a.txt', 'org/o2/a.txt');
      await chmod(`${root}/org/o1`, 0o444);
      try {
        expect(codeOf(await catchError(() => disk.list()))).toBe('X_STORAGE_LIST_FAILED');
        expect(codeOf(await catchError(() => disk.stat('org/o1/a.txt')))).toBe(
          'X_STORAGE_READ_FAILED',
        );
        // Outside the prefix it is nobody's business here.
        expect(keysOf((await disk.list({ prefix: 'org/o2/' })).rows)).toEqual(['org/o2/a.txt']);
      } finally {
        await chmod(`${root}/org/o1`, 0o755);
      }
    },
  );
});

// `abortStaleUploads` aborts what this names, so an upload it leaves out keeps its parts for good.
describe('the uploads in parts that are open', () => {
  const open = async (key: string): Promise<string> =>
    (await disk.multipart?.create(key, { contentType: 'text/plain' })) ?? '';
  const named = async (): Promise<readonly string[]> =>
    ((await disk.multipart?.listUploads()) ?? []).map(({ key }) => key);

  test('one that has ended, one not written yet and a file beside them are none', async () => {
    expect(await named()).toEqual([]);
    await open('org/o1/a.bin');
    const at = `${root}/${MULTIPART_DIR}`;
    await mkdir(`${at}/ended`);
    await Bun.write(`${at}/half/session.json`, '{"key":"org/o1/h');
    await Bun.write(`${at}/stray`, 'a file');
    expect(await named()).toEqual(['org/o1/a.bin']);
  });

  test.skipIf(RUNS_AS_ROOT)(
    'what cannot be read is refused, by the sweep that goes by it too, and never "none"',
    async () => {
      const uploadId = await open('org/o1/a.bin');
      await open('org/o1/b.bin');
      for (const locked of [MULTIPART_DIR, `${MULTIPART_DIR}/${uploadId}`]) {
        await chmod(`${root}/${locked}`, 0o000);
        try {
          expect(codeOf(await catchError(named))).toBe('X_STORAGE_LIST_FAILED');
          const sweep = abortStaleUploads({ disk, olderThanMs: 0 });
          expect(codeOf(await catchError(() => sweep))).toBe('X_STORAGE_LIST_FAILED');
          const abort = disk.multipart?.abort('org/o1/a.bin', uploadId);
          expect(codeOf(await catchError(async () => abort))).toBe('X_STORAGE_READ_FAILED');
        } finally {
          await chmod(`${root}/${locked}`, 0o755);
        }
      }
      expect((await named()).toSorted()).toEqual(['org/o1/a.bin', 'org/o1/b.bin']);
    },
  );

  // Its session can be read in both, or that would be what refuses.
  test.skipIf(RUNS_AS_ROOT)('nor are the parts of one that can: a refusal, not fewer', async () => {
    const uploadId = await open('org/o1/a.bin');
    await disk.multipart?.receivePart?.('org/o1/a.bin', uploadId, 1, new Uint8Array([1]));
    const parts = async (): Promise<readonly number[]> =>
      ((await disk.multipart?.listParts('org/o1/a.bin', uploadId)) ?? []).map(
        ({ partNumber }) => partNumber,
      );
    const upload = `${root}/${MULTIPART_DIR}/${uploadId}`;
    for (const [path, locked, readable] of [
      [upload, 0o311, 0o755],
      [`${upload}/1.json`, 0o000, 0o644],
    ] as const) {
      await chmod(path, locked);
      try {
        expect(codeOf(await catchError(parts))).toBe('X_STORAGE_READ_FAILED');
      } finally {
        await chmod(path, readable);
      }
    }
    expect(await parts()).toEqual([1]);
  });
});
