// What `stat()` on the s3 disk says of an object, and in how many requests: one signed HEAD. It was
// two through the Bun client, whose `stat()` tells no metadata and no cache-control: code that read
// either passed on the local and memory disks and met `undefined` in production.

import { beforeEach, describe, expect, test } from 'bun:test';
import type { StorageDriver } from './driver';
import { s3Driver } from './driver-s3';
import { bytesOf, catchError, codeOf, FAKE_ENV, FakeS3Client } from './driver-s3-fixture';
import type { S3FetchLike } from './driver-s3-signed';

const KEY = 'org/o1/a.txt';
const ATTRIBUTES = {
  contentType: 'text/plain',
  cacheControl: 'private, max-age=60',
  metadata: { 'uploaded-by': 'user-1' },
} as const;

let fake: FakeS3Client;
/** The disk production builds: no `client`, so nothing but the signed wire can answer. */
let disk: StorageDriver;
const over = (fetch: S3FetchLike): StorageDriver => s3Driver({ bucket: 'b', fetch, env: FAKE_ENV });

beforeEach(async () => {
  fake = new FakeS3Client();
  disk = over(fake.fetch);
  await disk.put(KEY, bytesOf('hello'), ATTRIBUTES);
  fake.signedCalls.length = 0;
});

const methods = (): readonly string[] => fake.signedCalls.map((call) => call.method);

describe('unit · s3 driver · stat() is one HEAD that tells everything', () => {
  test('size, type, etag, cacheControl and metadata come from a single request', async () => {
    const { contentType, cacheControl, metadata } = ATTRIBUTES;
    const etag = '"5d41402abc4b2a76b9719d911017c592"';
    const said = { key: KEY, size: 5, contentType, etag, cacheControl, metadata };
    expect(await disk.stat(KEY)).toEqual(said);
    expect(methods()).toEqual(['HEAD']);
  });

  test('an object with neither has neither: absent, never an empty record', async () => {
    fake.store.set('plain', { bytes: bytesOf('x'), type: 'text/plain' });
    const object = await disk.stat('plain');
    expect(object?.size).toBe(1);
    expect(Object.keys(object ?? {})).not.toContain('metadata');
    expect(Object.keys(object ?? {})).not.toContain('cacheControl');
  });

  test('nothing at the key is undefined, after one request', async () => {
    expect(await disk.stat('org/o1/never')).toBeUndefined();
    expect(methods()).toEqual(['HEAD']);
  });

  test('get() is that HEAD and one GET, and copy() answers the same facts', async () => {
    const { object } = await disk.get(KEY);
    expect(await disk.stat(KEY)).toEqual(object);
    expect(methods()).toEqual(['HEAD', 'GET', 'HEAD']);
    expect((await disk.copy(KEY, 'org/o1/b.txt')).metadata).toEqual(ATTRIBUTES.metadata);
  });

  test('a refused HEAD is X_STORAGE_READ_FAILED, never an absent object', async () => {
    const denied = over(async () => new Response(null, { status: 403 }));
    expect(codeOf(await catchError(() => denied.stat(KEY)))).toBe('X_STORAGE_READ_FAILED');
  });

  test('a HEAD with no Content-Length is refused, never an object of 0 bytes', async () => {
    const sizeless = over(async () => new Response(null, { headers: { etag: '"e"' } }));
    expect(codeOf(await catchError(() => sizeless.stat(KEY)))).toBe('X_STORAGE_READ_FAILED');
  });

  test('get() refuses an object that outgrew its HEAD past maxGetBytes', async () => {
    const grown = s3Driver({
      bucket: 'b',
      env: FAKE_ENV,
      maxGetBytes: 8,
      fetch: async (url, init) =>
        init.method === 'HEAD' ? fake.fetch(url, init) : new Response(new Uint8Array(9)),
    });
    expect(codeOf(await catchError(() => grown.get(KEY)))).toBe('X_STORAGE_TOO_LARGE');
  });
});
