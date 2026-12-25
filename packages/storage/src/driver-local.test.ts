// Single responsibility: what the local disk driver DOES with objects — put, get, stream, list,
// copy, delete, signedUrl — against a real temporary directory, sidecar and all. What it refuses
// to be CONSTRUCTED with is `driver-local-boot.test.ts`, which needs no directory at all.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory API and no recursive remove — `mkdtemp` and `rm` have no
// `Bun.*` equivalent, and this suite needs a real directory per run. Delete this import the day
// one lands.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no `tmpdir()`; `node:os` is the only way to ask the platform where its
// temporary directory is.
import { tmpdir } from 'node:os';
import { frozenClock } from '@ultimat3/core';
import type { StorageDriver } from './driver';
import { localDriver } from './driver-local';
import { RUNS_AS_ROOT, withUndeletable } from './driver-local-fixture';
import { isStorageError, type StorageError } from './errors';
import { META_DIR, scopedKey } from './path';

let root = '';
let driver: StorageDriver;

const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);
const textOf = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

/** The error code a driver call answered with, or how it failed to answer with one. */
async function catchCode(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return isStorageError(error) ? error.code : `not-a-storage-error: ${String(error)}`;
  }
  return 'no-throw';
}

/** The thrown value itself, where the assertion is about its `cause`/`fix` and not just its code. */
async function catchError(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
    return undefined;
  } catch (error) {
    return error;
  }
}

const codeOf = (caught: unknown): string =>
  isStorageError(caught) ? caught.code : `not-a-storage-error: ${String(caught)}`;

beforeEach(async () => {
  root = await mkdtemp(`${tmpdir()}/ultimate-storage-`);
  driver = localDriver({
    root,
    signingSecret: 'test-secret',
    clock: frozenClock('2026-07-26T12:00:00.000Z'),
  });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('localDriver', () => {
  test('round-trips put -> exists -> get -> list -> delete with the content type', async () => {
    const key = 'org/org-1/avatars/a.png';
    const put = await driver.put(key, bytesOf('pretend-png'), { contentType: 'image/png' });
    expect(put.key).toBe(key);
    expect(put.size).toBe(11);
    expect(put.contentType).toBe('image/png');
    expect(put.etag.length).toBe(32);

    expect(await driver.exists(key)).toBe(true);

    const read = await driver.get(key);
    expect(textOf(read.bytes)).toBe('pretend-png');
    // The sidecar exists precisely so this survives a process restart.
    expect(read.object.contentType).toBe('image/png');
    expect(read.object.etag).toBe(put.etag);
    expect(read.object.size).toBe(11);

    const page = await driver.list({ prefix: 'org/org-1/' });
    expect(page.rows.map((object) => object.key)).toEqual([key]);
    expect(page.hasMore).toBe(false);
    // The `.meta` sidecar tree must never appear as an object.
    expect(page.rows.every((object) => !object.key.startsWith('.meta/'))).toBe(true);

    await driver.delete(key);
    expect(await driver.exists(key)).toBe(false);
    expect((await driver.list({ prefix: 'org/org-1/' })).rows).toEqual([]);
  });

  test('get and list round-trip cacheControl and metadata written by put()', async () => {
    const key = 'org/org-1/docs/report.pdf';
    await driver.put(key, bytesOf('pdf-bytes'), {
      contentType: 'application/pdf',
      cacheControl: 'public, max-age=3600',
      metadata: { uploadedBy: 'user-1' },
    });

    const read = await driver.get(key);
    expect(read.object.cacheControl).toBe('public, max-age=3600');
    expect(read.object.metadata).toEqual({ uploadedBy: 'user-1' });

    const [listed] = (await driver.list({ prefix: 'org/org-1/' })).rows;
    expect(listed?.cacheControl).toBe('public, max-age=3600');
    expect(listed?.metadata).toEqual({ uploadedBy: 'user-1' });
  });

  // `typeof [] === 'object'` and `Object.values(['a']).every(isString)` is `true`, so an ARRAY in
  // the sidecar's `metadata` slot was handed back through `head()`/`get()` as object metadata —
  // and `StorageObject.metadata` is declared `Record<string, string>`, so every reader downstream
  // was typed against a shape it was not given.
  test('an array in the sidecar metadata slot is not object metadata', async () => {
    const key = 'org/org-1/docs/odd.pdf';
    await driver.put(key, bytesOf('pdf-bytes'), { contentType: 'application/pdf' });

    const sidecar = `${root}/${META_DIR}/${key}.json`;
    const written: unknown = await Bun.file(sidecar).json();
    await Bun.write(
      sidecar,
      JSON.stringify({ ...(written as Record<string, unknown>), metadata: ['a', 'b'] }),
    );

    expect((await driver.get(key)).object.metadata).toBeUndefined();
    const [listed] = (await driver.list({ prefix: 'org/org-1/' })).rows;
    expect(listed?.metadata).toBeUndefined();
  });

  // 33.2 stored what a browser says of a file it does not know, `''`, as it came.
  test('a sidecar with an empty content type is a type nobody knows, copied or read', async () => {
    const key = 'org/org-1/docs/unknown.bin';
    await driver.put(key, bytesOf('x'));
    const sidecar = `${root}/${META_DIR}/${key}.json`;
    const written = (await Bun.file(sidecar).json()) as Record<string, unknown>;
    await Bun.write(sidecar, JSON.stringify({ ...written, contentType: '' }));

    expect((await driver.stat(key))?.contentType).toBe('application/octet-stream');
    const copy = 'org/org-1/docs/copy.bin';
    expect((await driver.copy(key, copy)).contentType).toBe('application/octet-stream');
    expect((await driver.get(copy)).object.contentType).toBe('application/octet-stream');
  });

  test('get on a missing key is X_STORAGE_NOT_FOUND', async () => {
    let caught: unknown;
    try {
      await driver.get('org/org-1/missing.png');
    } catch (error) {
      caught = error;
    }
    expect(isStorageError(caught)).toBe(true);
    expect(isStorageError(caught) ? caught.code : '').toBe('X_STORAGE_NOT_FOUND');
  });

  test('delete is idempotent for an ABSENT key', async () => {
    await driver.delete('org/org-1/never-existed.png');
    expect(await driver.exists('org/org-1/never-existed.png')).toBe(false);
  });

  test.skipIf(RUNS_AS_ROOT)(
    'delete SURFACES a refused unlink as X_STORAGE_DELETE_FAILED',
    async () => {
      // The failure that matters: `.catch(() => undefined)` reported a read-only mount, a denied
      // unlink and an absent key identically, so a sweep certified bytes erased that were not.
      const key = 'org/org-1/undeletable';
      const caught = await withUndeletable(root, key, () => catchError(() => driver.delete(key)));
      expect(codeOf(caught)).toBe('X_STORAGE_DELETE_FAILED');
      const error = caught as StorageError;
      expect(error.cause).toContain('undeletable');
      expect(error.fix).toContain(`ls -ld ${root}`);
      expect(await Bun.file(`${root}/${key}`).exists()).toBe(true);
    },
  );

  test('put refuses a body over the ceiling before writing anything', async () => {
    const bounded = localDriver({ root, signingSecret: 'test-secret', maxPutBytes: 4 });
    const caught = await catchError(() => bounded.put('org/org-1/big.bin', bytesOf('12345')));
    expect(codeOf(caught)).toBe('X_STORAGE_TOO_LARGE');
    const error = caught as StorageError;
    expect(error.fix).toContain('grantUpload');
    expect(error.fix).toContain('localDriver({ root, maxPutBytes: 5 })');
    expect(await Bun.file(`${root}/org/org-1/big.bin`).exists()).toBe(false);
  });

  test('put refuses server-side encryption rather than pretending a plain file has it', async () => {
    const caught = await catchError(() =>
      driver.put('org/org-1/s.txt', bytesOf('x'), {
        serverSideEncryption: { algorithm: 'AES256' },
      }),
    );
    // The disk's own refusal of a put option it cannot honour — never "not implemented yet".
    expect(caught).toBeUltimateError('X_INVARIANT');
    expect((caught as { fix: string }).fix).toContain('s3Driver');
    // Both drivers refuse: a put that works in dev and throws in production is two rules.
    expect(await Bun.file(`${root}/org/org-1/s.txt`).exists()).toBe(false);
  });

  describe('copy', () => {
    test('duplicates bytes and the sidecar, and leaves the source alone', async () => {
      const from = 'org/org-1/from.png';
      const to = 'org/org-1/to.png';
      await driver.put(from, bytesOf('pixels'), {
        contentType: 'image/png',
        cacheControl: 'public, max-age=60',
      });

      const copied = await driver.copy(from, to);
      expect(copied.key).toBe(to);
      expect(copied.contentType).toBe('image/png');
      expect(copied.cacheControl).toBe('public, max-age=60');
      // The sidecar travelled too, so the copy survives a restart with its real content type.
      const read = await driver.get(to);
      expect(textOf(read.bytes)).toBe('pixels');
      expect(read.object.contentType).toBe('image/png');
      expect(await driver.exists(from)).toBe(true);
    });

    test('a missing source is X_STORAGE_NOT_FOUND and writes no destination', async () => {
      expect(await catchCode(() => driver.copy('org/org-1/nope.png', 'org/org-1/to.png'))).toBe(
        'X_STORAGE_NOT_FOUND',
      );
      expect(await driver.exists('org/org-1/to.png')).toBe(false);
    });

    test('both arguments go through assertSafeKey', async () => {
      expect(await catchCode(() => driver.copy('../x', 'org/org-1/to.png'))).toBe(
        'X_STORAGE_PATH_UNSAFE',
      );
      expect(await catchCode(() => driver.copy('org/org-1/from.png', '../x'))).toBe(
        'X_STORAGE_PATH_UNSAFE',
      );
    });
  });

  test('list omits contentType when no sidecar knows it, rather than inventing one', async () => {
    // A file written around the driver — a restored backup, a `cp` into the root — has no
    // sidecar. Reporting `application/octet-stream` for it is the same fabrication the s3
    // driver's listing used to make; absent says "this listing does not know".
    await Bun.write(`${root}/org/org-1/orphan.bin`, 'raw');

    const [listed] = (await driver.list({ prefix: 'org/org-1/' })).rows;
    expect(listed?.key).toBe('org/org-1/orphan.bin');
    expect(listed?.contentType).toBeUndefined();
    // `get()` still answers a full StorageObject: a read has a type to serve with.
    expect((await driver.get('org/org-1/orphan.bin')).object.contentType).toBe(
      'application/octet-stream',
    );
  });

  test('an unsafe key never reaches the file system', async () => {
    const escapee = `escaped-${crypto.randomUUID()}.png`;
    let caught: unknown;
    try {
      await driver.put(`../${escapee}`, bytesOf('x'));
    } catch (error) {
      caught = error;
    }
    expect(isStorageError(caught) ? caught.code : '').toBe('X_STORAGE_PATH_UNSAFE');
    expect(await Bun.file(`${root}/../${escapee}`).exists()).toBe(false);
  });

  test('the reserved .meta namespace is refused at the driver boundary, not just by the validator', async () => {
    // `put('a/b', png)` writes its sidecar to `<root>/.meta/a/b.json`. If `.meta/a/b.json` were a
    // legal key, an uploader could rewrite the recorded contentType of `a/b` to `text/html` and
    // have the read route serve attacker HTML from the app's own origin. Asserted through every
    // method, because a guard is only where it is written.
    const reserved = `${META_DIR}/org/org-1/a.png.json`;
    const refusals: readonly string[] = await Promise.all([
      catchCode(() => driver.put(reserved, bytesOf('x'))),
      catchCode(() => driver.get(reserved)),
      catchCode(() => driver.stream(reserved)),
      catchCode(() => driver.exists(reserved)),
      catchCode(() => driver.delete(reserved)),
      catchCode(() => driver.signedUrl(reserved)),
    ]);
    expect(refusals).toEqual(new Array<string>(6).fill('X_STORAGE_PATH_UNSAFE'));
    expect(await Bun.file(`${root}/${reserved}`).exists()).toBe(false);

    // Only the FIRST segment is reserved: a tenant key of its own named `.meta` collides with
    // nothing, since its sidecar lands under `<root>/.meta/org/org-1/.meta/…`.
    const scoped = scopedKey('org-1', META_DIR, 'a.json');
    await driver.put(scoped, bytesOf('ordinary'), { contentType: 'application/json' });
    expect(textOf((await driver.get(scoped)).bytes)).toBe('ordinary');
  });

  test('list paginates by cursor in lexicographic order', async () => {
    for (const name of ['a.txt', 'b.txt', 'c.txt']) {
      await driver.put(`org/org-1/${name}`, bytesOf(name), { contentType: 'text/plain' });
    }
    const first = await driver.list({ prefix: 'org/org-1/', limit: 2 });
    expect(first.rows.map((object) => object.key)).toEqual(['org/org-1/a.txt', 'org/org-1/b.txt']);
    expect([first.nextCursor, first.hasMore]).toEqual(['org/org-1/b.txt', true]);

    const second = await driver.list({ prefix: 'org/org-1/', limit: 2, cursor: first.nextCursor });
    expect(second.rows.map((object) => object.key)).toEqual(['org/org-1/c.txt']);
    expect([second.nextCursor, second.hasMore]).toEqual([null, false]);

    // A full last page — exactly `limit` rows remain — carries no cursor to an empty page.
    const exact = await driver.list({ prefix: 'org/org-1/', limit: 3 });
    expect([exact.rows.length, exact.nextCursor, exact.hasMore]).toEqual([3, null, false]);
  });

  test('signedUrl is verifiable and carries the constraints', async () => {
    const url = await driver.signedUrl('org/org-1/a.png', {
      method: 'PUT',
      maxBytes: 2048,
      contentType: 'image/png',
    });
    expect(url.startsWith('/_storage/local/org/org-1/a.png?')).toBe(true);
    expect(url).toContain('x-max=2048');
  });

  test('stream yields the stored bytes', async () => {
    await driver.put('org/org-1/s.txt', bytesOf('streamed'), { contentType: 'text/plain' });
    const stream = await driver.stream('org/org-1/s.txt');
    expect(await new Response(stream).text()).toBe('streamed');
  });
});

// A `fix:` is a command meant to be pasted. A disk root and a key are both strings `isSafeKey`
// lets carry `$(…)`, so splicing them into `ls -ld … && rm -f …` handed the reader a command that
// RUNS whatever the key says. `renderFixShellArg` carries an ordinary path and a placeholder
// otherwise.
describe('a refusal fix never splices a path into the shell', () => {
  const HOSTILE = 'blocked$(touch pwned)';

  test.skipIf(RUNS_AS_ROOT)('a refused delete screens the key and the path', async () => {
    const key = `org/${HOSTILE}`;
    const refused = await withUndeletable(root, key, () => catchError(() => driver.delete(key)));
    expect(codeOf(refused)).toBe('X_STORAGE_DELETE_FAILED');
    const fix = (refused as StorageError).fix;
    expect(fix).not.toContain('$(');
    expect(fix).toContain(`ls -ld ${root}`);
    // Quoted: a bare `<the object file>` is a redirection from a file named `the`.
    expect(fix).toContain("rm -f '<the object file>'");
  });

  test('a refused listing screens a hostile disk root', async () => {
    const hostileRoot = `${root}/disk$(id)`;
    await Bun.write(hostileRoot, 'a file where the root should be');
    const onAFile = localDriver({ root: hostileRoot, signingSecret: 'test-secret' });
    const refused = await catchError(() => onAFile.list());
    expect(codeOf(refused)).toBe('X_STORAGE_LIST_FAILED');
    expect((refused as StorageError).fix).not.toContain('$(');
    expect((refused as StorageError).fix).toContain("ls -ld '<the disk root>'");
  });
});
