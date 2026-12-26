// What the local disk does when it cannot read what it WROTE DOWN about an object, or whether a key
// is taken: a lock it may not read still locks, a type it may not read is not another type, and a
// copy that may not replace does not. The reads themselves are `driver-read-failed.test.ts`.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun has no `mkdir`, `lstat`, `readdir` or recursive remove, and no temp-directory API.
import { lstat, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
// why: Bun exposes no `tmpdir()`.
import { tmpdir } from 'node:os';
import { isUltimateError } from '@ultimat3/core';
import { etagOf, type StorageDriver } from './driver';
import { localDriver } from './driver-local';
import { linkToItself, RUNS_AS_ROOT, withUnenterable } from './driver-local-fixture';
import { commitObject, pendingPathOf, STAGING_DIR, sidecarPathOf } from './driver-local-write';
import { bytesOf, catchError } from './driver-s3-fixture';

const KEY = 'org/o1/a.txt';
const codeOf = (caught: unknown): string =>
  isUltimateError(caught) ? caught.code : `not-a-coded-error: ${String(caught)}`;

let root = '';
let disk: StorageDriver;

beforeEach(async () => {
  root = await mkdtemp(`${tmpdir()}/ultimate-local-refused-`);
  disk = localDriver({ root, signingSecret: 'test-secret' });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** The file beside the object, there and out of reach — for root too. */
const unreadable = async (relative: string): Promise<void> => {
  await rm(`${root}/${relative}`, { force: true });
  linkToItself(root, relative);
};

describe('a record of an object that cannot be read', () => {
  test('a lock nobody can read is still a lock: no delete, no overwrite, and no "unlocked"', async () => {
    await disk.put(KEY, bytesOf('held'), { legalHold: true });
    await unreadable(sidecarPathOf(KEY));
    for (const call of [
      () => disk.delete(KEY),
      () => disk.put(KEY, bytesOf('new')),
      async () => disk.retentionOf?.(KEY),
    ]) {
      const refused = await catchError(call);
      expect(codeOf(refused)).toBe('X_STORAGE_READ_FAILED');
      expect(isUltimateError(refused) ? refused.fix : '').toBe(
        `ls -l ${root}/${sidecarPathOf(KEY)}`,
      );
    }
    expect(await Bun.file(`${root}/${KEY}`).text()).toBe('held');
  });

  test.skipIf(RUNS_AS_ROOT)('nor one in a directory this process may not enter', async () => {
    await disk.put(KEY, bytesOf('held'), { legalHold: true });
    const refused = await withUnenterable(root, '.meta/org/o1', () =>
      catchError(() => disk.delete(KEY)),
    );
    expect(codeOf(refused)).toBe('X_STORAGE_READ_FAILED');
    expect(await Bun.file(`${root}/${KEY}`).text()).toBe('held');
    expect(await disk.retentionOf?.(KEY)).toEqual({ legalHold: true });
  });

  const SIDECAR = { contentType: 'text/plain', etag: 'e' };
  test.each([
    ['cut after its first byte', '{'],
    ['emptied', ''],
    ['another file', '[1]'],
    ['a hold beside no object facts', JSON.stringify({ legalHold: true })],
    ['a hold in other words', JSON.stringify({ ...SIDECAR, legalHold: 'on' })],
    ['a retention with no end', JSON.stringify({ ...SIDECAR, retention: { mode: 'COMPLIANCE' } })],
  ])('a sidecar that is %s may hold a lock, so nothing is changed over it', async (_what, text) => {
    await disk.put(KEY, bytesOf('held'), { legalHold: true });
    await disk.put('org/o1/other.txt', bytesOf('other'));
    await Bun.write(`${root}/${sidecarPathOf(KEY)}`, text);
    const body = () => new Blob(['new']).stream();
    for (const call of [
      () => disk.delete(KEY),
      () => disk.put(KEY, bytesOf('new')),
      () => disk.putStream(KEY, body(), { maxBytes: 10 }),
      () => disk.copy('org/o1/other.txt', KEY),
      async () => disk.retentionOf?.(KEY),
    ]) {
      const refused = await catchError(call);
      expect(codeOf(refused)).toBe('X_STORAGE_READ_FAILED');
      expect(isUltimateError(refused) ? refused.fix : '').toStartWith(
        `cat ${root}/${sidecarPathOf(KEY)}   # `,
      );
    }
    // A read changes nothing, and serves the bytes.
    expect(new TextDecoder().decode((await disk.get(KEY)).bytes)).toBe('held');
    expect(await Bun.file(`${root}/${sidecarPathOf(KEY)}`).text()).toBe(text);
  });

  test.each([sidecarPathOf(KEY), pendingPathOf(KEY)])(
    'a type out of reach is a refusal, never another type (%s)',
    async (relative) => {
      await disk.put(KEY, bytesOf('x'), { contentType: 'text/plain' });
      await unreadable(relative);
      for (const call of [
        () => disk.stat(KEY),
        () => disk.get(KEY),
        () => disk.copy(KEY, 'org/o1/b.txt'),
      ]) {
        expect(codeOf(await catchError(call))).toBe('X_STORAGE_READ_FAILED');
      }
      expect(await disk.exists(KEY)).toBe(true);
    },
  );

  test('an object put there by hand, with no record or a directory in its place, is still served', async () => {
    await Bun.write(`${root}/${KEY}`, 'by hand');
    expect((await disk.stat(KEY))?.contentType).toBe('application/octet-stream');
    await mkdir(`${root}/${sidecarPathOf(KEY)}`, { recursive: true });
    expect((await disk.stat(KEY))?.etag).toBe(etagOf(bytesOf('by hand')));
    expect(await disk.retentionOf?.(KEY)).toEqual({ legalHold: false });
  });
});

describe('ifAbsent', () => {
  test('a key that cannot be looked at is refused, never taken for free and written over', async () => {
    await mkdir(`${root}/org/o1`, { recursive: true });
    const write = {
      root,
      key: KEY,
      disk: 'local',
      body: bytesOf('new'),
      sidecar: { contentType: 'text/plain', etag: etagOf(bytesOf('new')) },
      // Out of reach only once the write is staged: the checks before it look at the key as well.
      get ifAbsent(): boolean {
        linkToItself(root, KEY);
        return true;
      },
    };
    expect(codeOf(await catchError(() => commitObject(write)))).toBe('X_STORAGE_READ_FAILED');
    expect((await lstat(`${root}/${KEY}`)).isSymbolicLink()).toBe(true);
    expect(await readdir(`${root}/${STAGING_DIR}`)).toEqual([]);
  });
});

describe('a delete of what is not there', () => {
  test.each([
    ['a key under another object', `${KEY}/under.txt`],
    ['a name no file may have', `org/o1/${'n'.repeat(300)}`],
  ])('%s is done already, as any absent key', async (_why, key) => {
    await disk.put(KEY, bytesOf('x'));
    await disk.delete(key);
    expect(await disk.exists(KEY)).toBe(true);
  });
});
