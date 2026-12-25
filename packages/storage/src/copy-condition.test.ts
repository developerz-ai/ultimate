// What a copy asks of its two keys, on the three disks: a semantic one of them holds alone is an
// action that works in development and is refused in production.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory API and no recursive remove.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no `tmpdir()`.
import { tmpdir } from 'node:os';
import type { StorageDriver } from './driver';
import { localDriver } from './driver-local';
import { memoryStorageDriver } from './driver-memory';
import { type S3DriverOptions, s3Driver } from './driver-s3';
import { bytesOf, catchError, codeOf, FAKE_ENV, FakeS3Client, textOf } from './driver-s3-fixture';

const [FROM, TO] = ['org/o1/a.txt', 'org/o1/b.txt'];

let root = '';
let fake = new FakeS3Client();
const s3With = (options: Partial<S3DriverOptions> = {}): StorageDriver =>
  s3Driver({ bucket: 'b', client: fake, fetch: fake.fetch, env: FAKE_ENV, ...options });
const DISKS: readonly (readonly [string, () => StorageDriver])[] = [
  ['memory', () => memoryStorageDriver({ signingSecret: 'test-secret' })],
  ['local', () => localDriver({ root, signingSecret: 'test-secret' })],
  ['s3', () => s3With()],
];

beforeEach(async () => {
  root = await mkdtemp(`${tmpdir()}/ultimate-copy-`);
  fake = new FakeS3Client();
});
afterEach(() => rm(root, { recursive: true, force: true }));

const textAt = async (disk: StorageDriver, key: string): Promise<string> =>
  textOf((await disk.get(key)).bytes);

describe.each(DISKS)('on the %s disk', (_name, open) => {
  test('a key copied onto itself answers the object as it is', async () => {
    const disk = open();
    await disk.put(FROM, bytesOf('hello'), { contentType: 'text/plain' });
    const before = await disk.stat(FROM);
    expect(await disk.copy(FROM, FROM)).toEqual(before ?? expect.unreachable('it was just put'));
    expect(await disk.copy(FROM, FROM, { ifMatch: before?.etag })).toEqual(before as never);
    expect(await textAt(disk, FROM)).toBe('hello');
    const stale = await catchError(() => disk.copy(FROM, FROM, { ifMatch: '"stale"' }));
    expect(codeOf(stale)).toBe('X_STORAGE_OBJECT_CHANGED');
    expect(codeOf(await catchError(() => disk.copy(TO, TO)))).toBe('X_STORAGE_NOT_FOUND');
  });

  test('ifAbsent lands on a free key, and leaves a taken one as it was', async () => {
    const disk = open();
    await disk.put(FROM, bytesOf('first'));
    expect((await disk.copy(FROM, TO, { ifAbsent: true })).size).toBe(5);
    await disk.put(FROM, bytesOf('second'));
    for (const to of [TO, FROM]) {
      const taken = await catchError(() => disk.copy(FROM, to, { ifAbsent: true }));
      expect(codeOf(taken)).toBe('X_STORAGE_OBJECT_CHANGED');
    }
    expect(await textAt(disk, TO)).toBe('first');
    expect((await disk.copy(FROM, TO)).size).toBe(6);
  });

  test('ifAbsent and a source that moved on: the source is what the refusal names', async () => {
    const disk = open();
    await disk.put(FROM, bytesOf('first'));
    const conditions = { ifMatch: '"stale"', ifAbsent: true };
    const moved = await catchError(() => disk.copy(FROM, TO, conditions));
    expect(String(moved)).toContain(FROM);
    expect(await disk.exists(TO)).toBe(false);
  });

  test('of copies at once onto one free key, one lands', async () => {
    const disk = open();
    const sources = ['1', '2', '3', '4'].map((name) => `org/o1/s${name}`);
    for (const source of sources) await disk.put(source, bytesOf(source));
    const landed = await Promise.all(
      sources.map((source) =>
        disk.copy(source, TO, { ifAbsent: true }).then(
          () => [source],
          () => [],
        ),
      ),
    );
    expect(landed.flat()).toHaveLength(1);
    expect(await textAt(disk, TO)).toBe(landed.flat()[0] ?? 'none landed');
  });

  test('a type that is empty, as a browser says of a file it does not know, is a binary', async () => {
    const unknown = await open().put(FROM, bytesOf('x'), { contentType: '' });
    expect(unknown.contentType).toBe('application/octet-stream');
  });
});

describe('ifAbsent on a provider with an answer of its own', () => {
  /** The fake, but for the first conditional copy, which gets `status`. */
  const answering = (status: number, code: string, first: () => void = () => undefined) => {
    let asked = 0;
    const disk = s3With({
      fetch: async (url, init) => {
        if (init.headers['if-none-match'] === undefined) return fake.fetch(url, init);
        asked += 1;
        first();
        return new Response(`<Error><Code>${code}</Code></Error>`, { status });
      },
    });
    return { disk, asked: () => asked };
  };

  test.each([
    [501, 'NotImplemented'],
    [400, 'InvalidArgument'],
  ])(
    '%p, a condition it does not take: asked with a stat, then copied without it',
    async (...no) => {
      const { disk, asked } = answering(...no);
      await disk.put(FROM, bytesOf('hello'));
      expect((await disk.copy(FROM, TO, { ifAbsent: true })).size).toBe(5);
      const taken = await catchError(() => disk.copy(FROM, TO, { ifAbsent: true }));
      expect(codeOf(taken)).toBe('X_STORAGE_OBJECT_CHANGED');
      expect(asked()).toBe(2);
    },
  );

  test('409, another copy in flight: taken once the key holds it, else a refused write', async () => {
    const landing = answering(409, 'ConditionalRequestConflict', () => {
      fake.store.set(TO, { bytes: bytesOf('the other one') });
    });
    await landing.disk.put(FROM, bytesOf('hello'));
    const taken = await catchError(() => landing.disk.copy(FROM, TO, { ifAbsent: true }));
    expect(codeOf(taken)).toBe('X_STORAGE_OBJECT_CHANGED');
    fake.store.delete(TO);
    const { disk } = answering(409, 'ConditionalRequestConflict');
    const unsettled = await catchError(() => disk.copy(FROM, TO, { ifAbsent: true }));
    expect(codeOf(unsettled)).toBe('X_STORAGE_PUT_FAILED');
  });
});
