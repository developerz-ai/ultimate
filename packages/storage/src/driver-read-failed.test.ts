// No public StorageDriver method leaves with a bare throw. The write half is
// `driver-put-failed.test.ts`; this is the read half and the wrong-type arguments every method
// shares — a provider's refusal, an unreadable file, a key or a body that is not what its type says.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory API, no recursive remove, no `chmod` and no `mkdir` — none has a
// `Bun.*` equivalent, and the local disk needs a real directory per run.
import { mkdirSync, rmSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no `tmpdir()`; `node:os` is the only way to ask the platform where its
// temporary directory is.
import { tmpdir } from 'node:os';
import { isUltimateError, systemClock } from '@ultimat3/core';
import type { StorageBody, StorageDriver } from './driver';
import { localDriver } from './driver-local';
import { linkToItself, RUNS_AS_ROOT, withUnenterable } from './driver-local-fixture';
import { assertOpens, streamCurrent } from './driver-local-open';
import { etagOfFile, readObjectBytes, readObjectRange } from './driver-local-read';
import { memoryStorageDriver } from './driver-memory';
import { s3Driver } from './driver-s3';
import { bytesOf, catchError, FAKE_ENV, FakeS3Client, s3Error } from './driver-s3-fixture';

const codeOf = (caught: unknown): string =>
  isUltimateError(caught) ? caught.code : `not-a-coded-error: ${String(caught)}`;

let root = '';
let fake: FakeS3Client;
let local: StorageDriver;
let memory: StorageDriver;
let s3: StorageDriver;
const KEY = 'org/o1/a.txt';

beforeEach(async () => {
  root = await mkdtemp(`${tmpdir()}/ultimate-read-failed-`);
  fake = new FakeS3Client();
  local = localDriver({ root, signingSecret: 'test-secret' });
  memory = memoryStorageDriver({ signingSecret: 'test-secret' });
  s3 = s3Driver({ bucket: 'b', client: fake, fetch: fake.fetch, env: FAKE_ENV });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('a provider refusal on an s3 read', () => {
  test('get, stat, exists, stream and the read half of copy are X_STORAGE_READ_FAILED', async () => {
    await s3.put(KEY, bytesOf('x'));
    fake.failReadWith = s3Error('AccessDenied', 403, KEY);
    const calls: Record<string, () => Promise<unknown>> = {
      get: () => s3.get(KEY),
      stat: () => s3.stat(KEY),
      exists: () => s3.exists(KEY),
      stream: () => s3.stream(KEY),
      copy: () => s3.copy(KEY, 'org/o1/b.txt'),
    };
    for (const [name, call] of Object.entries(calls)) {
      const refused = await catchError(call);
      expect([name, codeOf(refused)]).toEqual([name, 'X_STORAGE_READ_FAILED']);
      expect(isUltimateError(refused) ? refused.cause : '').toContain('AccessDenied');
      expect(isUltimateError(refused) ? refused.fix : '').toBe(
        `aws s3api head-object --bucket b --key ${KEY}`,
      );
    }
    expect(fake.store.has('org/o1/b.txt')).toBe(false);
  });

  test('the stat AFTER a successful write is coded too, on put and on copy', async () => {
    await s3.put(KEY, bytesOf('x'));
    fake.failStatWith = s3Error('SlowDown', 503, KEY);
    expect(codeOf(await catchError(() => s3.put('org/o1/c.txt', bytesOf('y'))))).toBe(
      'X_STORAGE_READ_FAILED',
    );
    // The write itself landed: the refusal is about reading it back, and says so.
    expect(fake.store.has('org/o1/c.txt')).toBe(true);

    // The copy's SOURCE must still stat, so only the destination's HEAD is refused.
    fake.failStatFor = 'org/o1/d.txt';
    expect(codeOf(await catchError(() => s3.copy(KEY, 'org/o1/d.txt')))).toBe(
      'X_STORAGE_READ_FAILED',
    );
    expect(fake.store.has('org/o1/d.txt')).toBe(true);
  });

  test('a body read refused AFTER exists() and the HEAD succeeded is coded too', async () => {
    await s3.put(KEY, bytesOf('x'));
    fake.failBodyWith = s3Error('SlowDown', 503, KEY);
    const refused = await catchError(() => s3.get(KEY));
    expect(codeOf(refused)).toBe('X_STORAGE_READ_FAILED');
    expect(isUltimateError(refused) ? refused.cause : '').toContain('SlowDown');
    // Only the body: the object is still there to every call that does not read it.
    expect(await s3.exists(KEY)).toBe(true);
    expect((await s3.stat(KEY))?.size).toBe(1);
  });

  test('a provider 404 between exists() and the read is X_STORAGE_NOT_FOUND, never a read failure', async () => {
    await s3.put(KEY, bytesOf('x'));
    fake.failStatWith = s3Error('NoSuchKey', 404, KEY);
    expect(codeOf(await catchError(() => s3.get(KEY)))).toBe('X_STORAGE_NOT_FOUND');
    expect(codeOf(await catchError(() => s3.stat(KEY)))).toBe('X_STORAGE_NOT_FOUND');
  });
});

/** Every read the local disk has, the two that take an etag or a window among them. */
const localReads = (key: string): Record<string, () => Promise<unknown>> => ({
  get: () => local.get(key),
  'get a range': () => local.get(key, { range: [0, 0] }),
  stat: () => local.stat(key),
  exists: () => local.exists(key),
  stream: () => local.stream(key),
  'stream an etag': () => local.stream(key, { etag: 'e' }),
  streamRange: () => local.streamRange(key, [0, 0]),
  retentionOf: async () => local.retentionOf?.(key),
  copy: () => local.copy(key, 'org/o9/b.txt'),
});

/** What each read answered: its code, or `resolved` with the value. */
const answers = async (key: string): Promise<Record<string, unknown>> => {
  const said: Record<string, unknown> = {};
  for (const [name, call] of Object.entries(localReads(key))) {
    try {
      said[name] = { resolved: await call() };
    } catch (refused) {
      said[name] = codeOf(refused);
    }
  }
  return said;
};

const everyReadIs = (code: string): Record<string, unknown> =>
  Object.fromEntries(Object.keys(localReads(KEY)).map((name) => [name, code]));

describe('a refusal on a local read, as on s3', () => {
  test('an object no look can reach is X_STORAGE_READ_FAILED on every read, never "not there"', async () => {
    await mkdir(`${root}/org/o1`, { recursive: true });
    linkToItself(root, KEY);
    expect(await answers(KEY)).toEqual(everyReadIs('X_STORAGE_READ_FAILED'));
    for (const [name, call] of Object.entries(localReads(KEY))) {
      const refused = await catchError(call);
      expect([name, isUltimateError(refused) ? refused.cause : '']).toEqual([
        name,
        expect.stringContaining('ELOOP'),
      ]);
      expect(isUltimateError(refused) ? refused.fix : '').toBe(`ls -l ${root}/${KEY}`);
    }
    expect(await local.exists('org/o9/b.txt')).toBe(false);
  });

  test.skipIf(RUNS_AS_ROOT)(
    'an object in a directory this process may not enter is refused, and is there again after',
    async () => {
      await local.put(KEY, bytesOf('x'));
      const said = await withUnenterable(root, 'org/o1', () => answers(KEY));
      expect(said).toEqual(everyReadIs('X_STORAGE_READ_FAILED'));
      expect(await local.exists(KEY)).toBe(true);
    },
  );

  test.skipIf(RUNS_AS_ROOT)('a body refused after its stat() is coded, by copy too', async () => {
    await local.put(KEY, bytesOf('x'));
    await chmod(`${root}/${KEY}`, 0o000);
    const reads = localReads(KEY);
    for (const name of ['get', 'get a range', 'stream', 'stream an etag', 'streamRange', 'copy']) {
      const refused = await catchError(async () => reads[name]?.());
      expect([name, codeOf(refused)]).toEqual([name, 'X_STORAGE_READ_FAILED']);
      expect(isUltimateError(refused) ? refused.cause : '').toContain('EACCES');
    }
    // Only the body: the object is still there to every call that does not read it.
    expect(await local.exists(KEY)).toBe(true);
    expect((await local.stat(KEY))?.size).toBe(1);
    expect(await local.exists('org/o9/b.txt')).toBe(false);
  });

  test.each([
    ['nothing was written', 'org/none/a.txt'],
    ['an object is where its directory would be', `${KEY}/under.txt`],
    ['a directory is where the object would be', 'org/o1'],
    ['no file may have that name', `org/o1/${'n'.repeat(300)}`],
  ])('where %s, there is no object: false, and X_STORAGE_NOT_FOUND', async (_why, key) => {
    await local.put(KEY, bytesOf('x'));
    expect(await answers(key)).toEqual({
      ...everyReadIs('X_STORAGE_NOT_FOUND'),
      stat: { resolved: undefined },
      exists: { resolved: false },
    });
  });
});

describe('an unreadable file on the local disk', () => {
  test('a read the OS refuses is X_STORAGE_READ_FAILED, carrying the runtime’s own reason', async () => {
    await mkdir(`${root}/org/o1`, { recursive: true });
    linkToItself(root, 'org/o1/loop');
    for (const read of [
      () => readObjectBytes(root, 'org/o1/loop'),
      () => etagOfFile(root, 'org/o1/loop'),
    ]) {
      const refused = await catchError(read);
      expect(codeOf(refused)).toBe('X_STORAGE_READ_FAILED');
      expect(isUltimateError(refused) ? refused.cause : '').toMatch(
        /^disk "local" refused to read "org\/o1\/loop": .+/,
      );
      expect(isUltimateError(refused) ? refused.fix : '').toBe(`ls -l ${root}/org/o1/loop`);
    }
  });

  test('a stream whose file goes, or closes to it, before the first pull ends with the code', async () => {
    const started: Record<string, () => Promise<ReadableStream<Uint8Array>>> = {
      stream: () => local.stream(KEY),
      streamRange: () => local.streamRange(KEY, [0, 0]),
    };
    for (const [name, start] of Object.entries(started)) {
      await local.put(KEY, bytesOf('xyz'));
      const gone = await start();
      await local.delete(KEY);
      const read = await catchError(() => new Response(gone).text());
      expect([name, codeOf(read)]).toEqual([name, 'X_STORAGE_NOT_FOUND']);
      if (RUNS_AS_ROOT) continue;
      await local.put(KEY, bytesOf('xyz'));
      const shut = await start();
      await chmod(`${root}/${KEY}`, 0o000);
      const refused = await catchError(() => new Response(shut).text());
      expect([name, codeOf(refused)]).toEqual([name, 'X_STORAGE_READ_FAILED']);
    }
  });

  // `a/b` is a key where `a` was one a moment ago: `a` is a directory now, and no object.
  test('a directory that took the object’s place before the read is X_STORAGE_NOT_FOUND', async () => {
    await mkdir(`${root}/org/o1/dir`, { recursive: true });
    for (const read of [
      () => readObjectBytes(root, 'org/o1/dir'),
      () => readObjectRange(root, 'org/o1/dir', 'local', [0, 0]),
      () => etagOfFile(root, 'org/o1/dir'),
      () => assertOpens({ root, key: 'org/o1/dir', disk: 'local' }),
      () => streamCurrent({ root, key: 'org/o1/dir', disk: 'local' }),
    ]) {
      expect(codeOf(await catchError(read))).toBe('X_STORAGE_NOT_FOUND');
    }
  });

  test('nor is there a source to copy, when one takes its place before the copy reads it', async () => {
    await local.put(KEY, bytesOf('x'));
    // Asked for the copy's instant, which is after the source was looked at and before it is read.
    const now = (): Date => {
      rmSync(`${root}/${KEY}`, { recursive: true });
      mkdirSync(`${root}/${KEY}`);
      return new Date();
    };
    const racing = localDriver({
      root,
      signingSecret: 'test-secret',
      clock: { ...systemClock, now },
    });
    const refused = await catchError(() => racing.copy(KEY, 'org/o9/b.txt'));
    expect(codeOf(refused)).toBe('X_STORAGE_NOT_FOUND');
    expect(await local.exists('org/o9/b.txt')).toBe(false);
  });

  test('a file that vanished before the read is X_STORAGE_NOT_FOUND', async () => {
    expect(codeOf(await catchError(() => readObjectBytes(root, 'org/o1/gone')))).toBe(
      'X_STORAGE_NOT_FOUND',
    );
    expect(codeOf(await catchError(() => etagOfFile(root, 'org/o1/gone')))).toBe(
      'X_STORAGE_NOT_FOUND',
    );
  });
});

describe('an argument that is not what its type says, on every method of every disk', () => {
  const notAKey = undefined as unknown as string;

  test('a key that is not a string is X_STORAGE_PATH_UNSAFE, never a TypeError', async () => {
    for (const disk of [local, memory, s3]) {
      const calls: Record<string, () => Promise<unknown>> = {
        put: () => disk.put(notAKey, bytesOf('x')),
        get: () => disk.get(notAKey),
        stat: () => disk.stat(notAKey),
        stream: () => disk.stream(notAKey),
        copyFrom: () => disk.copy(notAKey, KEY),
        copyTo: () => disk.copy(KEY, notAKey),
        delete: () => disk.delete(notAKey),
        exists: () => disk.exists(notAKey),
        signedUrl: () => disk.signedUrl(notAKey),
      };
      for (const [name, call] of Object.entries(calls)) {
        expect([disk.name, name, codeOf(await catchError(async () => call()))]).toEqual([
          disk.name,
          name,
          'X_STORAGE_PATH_UNSAFE',
        ]);
      }
    }
  });

  test('a body that is not bytes, a Blob or a stream is X_INVARIANT, and nothing is stored', async () => {
    for (const disk of [local, memory, s3]) {
      for (const body of ['a string', 7, null, undefined, { bytes: 1 }]) {
        const refused = await catchError(() => disk.put(KEY, body as unknown as StorageBody));
        expect([disk.name, codeOf(refused)]).toEqual([disk.name, 'X_INVARIANT']);
      }
      expect(await disk.exists(KEY)).toBe(false);
    }
  });

  test('a list prefix or cursor that is not a string is X_INVARIANT', async () => {
    for (const disk of [local, memory, s3]) {
      for (const options of [{ prefix: 7 }, { cursor: {} }]) {
        const refused = await catchError(() => disk.list(options as never));
        expect([disk.name, codeOf(refused)]).toEqual([disk.name, 'X_INVARIANT']);
      }
    }
  });
});
