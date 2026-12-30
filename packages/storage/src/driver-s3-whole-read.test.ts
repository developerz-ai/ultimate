// What `get()` on the s3 disk promises of a whole object: the bytes and what is said of them are one
// revision's, whatever is written meanwhile, and no body outgrows `maxGetBytes` in memory, whoever
// sends it. It was a HEAD and then a GET, so an overwrite in between paired one's bytes with the
// other's etag, and an injected client's body was read whole under no ceiling at all.

import { beforeEach, describe, expect, test } from 'bun:test';
import type { StorageDriver } from './driver';
import { s3Driver } from './driver-s3';
import type { S3ClientLike } from './driver-s3-client';
import { bytesOf, catchError, codeOf, FAKE_ENV, FakeS3Client } from './driver-s3-fixture';
import type { S3FetchLike } from './driver-s3-signed';

const KEY = 'org/o1/a.txt';
const MAX = 64;

const over = (fetch: S3FetchLike): StorageDriver =>
  s3Driver({ bucket: 'b', fetch, env: FAKE_ENV, maxGetBytes: MAX });

/** A body with no end, and how much of it was asked for. */
const endless = () => {
  const seen = { chunks: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        seen.chunks += 1;
        // Far past the ceiling, so a reader with none ends too, and is told apart by the count.
        if (seen.chunks > 1_000) return controller.close();
        controller.enqueue(new Uint8Array(16));
      },
      cancel() {
        seen.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { seen, body };
};

let fake: FakeS3Client;

beforeEach(() => {
  fake = new FakeS3Client();
});

describe('unit · s3 driver · get() reads one revision', () => {
  test('an overwrite after every answer never pairs one revision’s bytes with another’s etag', async () => {
    let revision = 0;
    const write = (): void => {
      revision += 1;
      fake.store.set(KEY, { bytes: bytesOf(`revision ${revision}`), type: `text/r${revision}` });
    };
    write();
    const said = new Map<string, string>();
    const racing = over(async (url, init) => {
      const answer = await fake.fetch(url, init);
      said.set(answer.headers.get('etag') ?? '', `revision ${revision}`);
      write();
      return answer;
    });
    const { object, bytes } = await racing.get(KEY);
    const text = new TextDecoder().decode(bytes);
    expect(said.get(object.etag)).toBe(text);
    expect([object.size, object.contentType]).toEqual([bytes.byteLength, 'text/r1']);
  });

  test('a body cut short of the length it was announced with is a failed read', async () => {
    const headers = { 'content-length': '9', etag: '"e"' };
    const cut = over(async () => new Response('five.', { headers }));
    expect(codeOf(await catchError(() => cut.get(KEY)))).toBe('X_STORAGE_READ_FAILED');
  });

  test('metadata keeps every name, one an object sets its prototype by as well', async () => {
    const headers = { 'x-amz-meta-__proto__': 'a', 'x-amz-meta-plain': 'b', 'content-length': '1' };
    const named = over(async (_url, { method }) =>
      method === 'HEAD' ? new Response(null, { headers }) : new Response('x', { headers }),
    );
    for (const object of [(await named.get(KEY)).object, await named.stat(KEY)]) {
      expect(Object.entries(object?.metadata ?? {}).sort()).toEqual([
        ['__proto__', 'a'],
        ['plain', 'b'],
      ]);
    }
  });
});

describe('unit · s3 driver · get() holds no more than maxGetBytes', () => {
  test('an announced length past it is refused before a byte is read', async () => {
    const { seen, body } = endless();
    const large = over(
      async () => new Response(body, { headers: { 'content-length': String(MAX + 1) } }),
    );
    expect(codeOf(await catchError(() => large.get(KEY)))).toBe('X_STORAGE_TOO_LARGE');
    expect(seen).toEqual({ chunks: 0, cancelled: true });
  });

  test('a body that says no length, or a smaller one, is counted and stopped', async () => {
    for (const headers of [{}, { 'content-length': '8' }] as Record<string, string>[]) {
      const { seen, body } = endless();
      const unsaid = over(async () => new Response(body, { headers }));
      expect(codeOf(await catchError(() => unsaid.get(KEY)))).toBe('X_STORAGE_TOO_LARGE');
      expect(seen).toEqual({ chunks: MAX / 16 + 1, cancelled: true });
    }
  });

  test('an injected client’s body is counted too: its stat() was of an earlier moment', async () => {
    fake.store.set(KEY, { bytes: bytesOf('small'), type: 'text/plain' });
    const { seen, body } = endless();
    const client: S3ClientLike = {
      list: (input) => fake.list(input),
      file: (key) => {
        const file = fake.file(key);
        return {
          ...file,
          stream: () => body,
          arrayBuffer: () => new Response(body).arrayBuffer(),
        };
      },
    };
    const injected = s3Driver({ bucket: 'b', client, env: FAKE_ENV, maxGetBytes: MAX });
    expect(codeOf(await catchError(() => injected.get(KEY)))).toBe('X_STORAGE_TOO_LARGE');
    expect(seen).toEqual({ chunks: MAX / 16 + 1, cancelled: true });
  });
});
