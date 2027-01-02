// What a streamed read of the s3 disk promises: one request, so nothing is written between being told
// of an object and being handed it; a part never passes for the whole; a body that breaks off ends in
// the disk's code. And a client of the caller's own is asked no more than the read needs.

import { beforeEach, describe, expect, test } from 'bun:test';
import type { StorageDriver } from './driver';
import { s3Driver } from './driver-s3';
import type { S3ClientLike } from './driver-s3-client';
import { bytesOf, catchError, codeOf, FAKE_ENV, FakeS3Client } from './driver-s3-fixture';
import type { S3FetchLike } from './driver-s3-signed';

const KEY = 'org/o1/a.bin';

const over = (fetch: S3FetchLike): StorageDriver => s3Driver({ bucket: 'b', fetch, env: FAKE_ENV });
const drain = (stream: ReadableStream<Uint8Array>): Promise<string> => new Response(stream).text();
const causeOf = (caught: unknown): string => String((caught as { cause?: unknown }).cause);

let fake: FakeS3Client;
const store = (text: string): void => void fake.store.set(KEY, { bytes: bytesOf(text) });

beforeEach(() => {
  fake = new FakeS3Client();
});

describe('unit · s3 driver · streamRange() is one request', () => {
  /** The disk over the fake, and every method it was sent. `after` runs once an answer is made. */
  const recorded = (after: () => void = () => undefined) => {
    const sent: string[] = [];
    const disk = over(async (url, init) => {
      sent.push(init.method);
      const answer = await fake.fetch(url, init);
      after();
      return answer;
    });
    return { sent, disk };
  };

  test('a window costs one GET, pinned to a revision or not', async () => {
    store('0123456789');
    const etag = (await over(fake.fetch).stat(KEY))?.etag;
    const { sent, disk } = recorded();
    expect(await drain(await disk.streamRange(KEY, [2, 5]))).toBe('2345');
    expect(await drain(await disk.streamRange(KEY, [7, 1_000_000], { etag }))).toBe('789');
    expect(sent).toEqual(['GET', 'GET']);
  });

  test('a longer object written meanwhile is read to ITS end, not to where the old one ended', async () => {
    store('0123');
    // Whatever request comes first, the object is another one right after it is answered.
    const { disk } = recorded(() => store('abcdefghij'));
    expect(await drain(await disk.streamRange(KEY, [2, 1_000_000]))).toBe('23');
    store('0123');
    fake.beforeRangeRead = () => store('abcdefghij');
    expect(await drain(await over(fake.fetch).streamRange(KEY, [2, 1_000_000]))).toBe('cdefghij');
  });

  test('a first byte past the end is the range code, with the size the object has', async () => {
    store('0123');
    const caught = await catchError(() => recorded().disk.streamRange(KEY, [4, 9]));
    expect(codeOf(caught)).toBe('X_STORAGE_RANGE_UNSATISFIABLE');
    expect(causeOf(caught)).toContain('is 4B');
  });

  test('so it is of a server that knows no ranges, an empty object included', async () => {
    for (const held of ['', '0123']) {
      const plain = over(async () => {
        return new Response(held, { headers: { 'content-length': String(held.length) } });
      });
      const caught = await catchError(() => plain.streamRange(KEY, [held.length, 9]));
      expect(codeOf(caught)).toBe('X_STORAGE_RANGE_UNSATISFIABLE');
      expect(causeOf(caught)).toContain(`is ${held.length}B`);
    }
  });

  const etagged = (etag: string): Record<string, string> => (etag === '' ? {} : { etag });
  /** A disk whose GET answers `bytes 2-3/*` of `got`, and whose HEAD answers `size` of `there`, or a 403. */
  const sizeUnsaid = (size: number | undefined, got = '"A"', there = got) => {
    const sent: string[] = [];
    let cancelled = false;
    const disk = over(async (_url, init) => {
      sent.push(init.method);
      if (init.method === 'HEAD') {
        return size === undefined
          ? new Response(null, { status: 403 })
          : new Response(null, {
              headers: { 'content-length': String(size), ...etagged(there) },
            });
      }
      const body = new ReadableStream<Uint8Array>({
        start: (controller) => {
          controller.enqueue(bytesOf('23'));
          controller.close();
        },
        cancel: () => {
          cancelled = true;
        },
      });
      const headers = { 'content-range': 'bytes 2-3/*', ...etagged(got) };
      return new Response(body, { status: 206, headers });
    });
    return { disk, sent, cancelled: () => cancelled };
  };

  test('a shorter window that leaves the size unsaid is checked by a HEAD', async () => {
    const { disk, sent } = sizeUnsaid(4);
    expect(await drain(await disk.streamRange(KEY, [2, 9]))).toBe('23');
    expect(sent).toEqual(['GET', 'HEAD']);
  });

  // The object was written over between the two requests: whether the part was cut short is not known.
  test.each([
    ['another revision, as long as the part says', 4, '"A"', '"B"'],
    ['another revision, longer', 10, '"A"', '"B"'],
    ['a revision the part did not name', 4, '', '"B"'],
    ['none', 4, '', ''],
  ] as const)('a HEAD of %s says nothing of a shorter window', async (_what, size, got, there) => {
    for (const options of [undefined, { etag: '"A"' }]) {
      const { disk, sent, cancelled } = sizeUnsaid(size, got, there);
      const caught = await catchError(() => disk.streamRange(KEY, [2, 9], options));
      expect(codeOf(caught)).toBe('X_STORAGE_READ_FAILED');
      expect(causeOf(caught)).toContain('asked bytes 2-9, answered 206 with bytes 2-3/*');
      // Not asked for at all where the part named no revision to compare it by.
      expect(sent).toEqual(got === '' ? ['GET'] : ['GET', 'HEAD']);
      expect(cancelled()).toBe(true);
    }
  });

  test.each([
    ['as HTTP says it', { 'content-range': 'bytes */4' }, ''],
    [
      'as S3 says it',
      {},
      '<Error><Code>InvalidRange</Code><ActualObjectSize>4</ActualObjectSize></Error>',
    ],
  ])(
    'a 416 that gives the size, %s, is believed, and no HEAD is asked',
    async (_how, headers, body) => {
      const sent: string[] = [];
      const disk = over(async (_url, { method }) => {
        sent.push(method);
        return method === 'HEAD'
          ? new Response(null, { status: 403 })
          : new Response(body, { status: 416, headers });
      });
      for (const read of [
        () => disk.streamRange(KEY, [4, 9]),
        () => disk.get(KEY, { range: [4, 9] }),
      ]) {
        const caught = await catchError(read);
        expect(codeOf(caught)).toBe('X_STORAGE_RANGE_UNSATISFIABLE');
        expect(causeOf(caught)).toContain('is 4B');
      }
      expect(sent).toEqual(['GET', 'GET']);
    },
  );

  test('a refused HEAD is the read’s own refusal, and the GET’s body is not left open', async () => {
    const { disk, sent, cancelled } = sizeUnsaid(undefined);
    const caught = await catchError(() => disk.streamRange(KEY, [2, 9]));
    expect(codeOf(caught)).toBe('X_STORAGE_READ_FAILED');
    expect(causeOf(caught)).toContain('403');
    expect(sent).toEqual(['GET', 'HEAD']);
    expect(cancelled()).toBe(true);
  });

  test('an absent key is not found, and another revision is the changed code', async () => {
    const { disk } = recorded();
    expect(codeOf(await catchError(() => disk.streamRange(KEY, [0, 1])))).toBe(
      'X_STORAGE_NOT_FOUND',
    );
    store('0123');
    const pinned = () => disk.streamRange(KEY, [0, 1], { etag: '"older"' });
    expect(codeOf(await catchError(pinned))).toBe('X_STORAGE_OBJECT_CHANGED');
  });
});

describe('unit · s3 driver · a part is never the whole object', () => {
  test('get() and stream() refuse a 206 nobody asked for, and drop its body', async () => {
    for (const read of ['get', 'stream'] as const) {
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        start: (controller) => controller.enqueue(bytesOf('01')),
        cancel: () => {
          cancelled = true;
        },
      });
      const headers = { 'content-range': 'bytes 0-1/10', 'content-length': '2' };
      const partial = over(async () => new Response(body, { status: 206, headers }));
      const caught = await catchError(() => partial[read](KEY));
      expect(codeOf(caught)).toBe('X_STORAGE_READ_FAILED');
      expect(causeOf(caught)).toContain('bytes 0-1/10');
      expect(cancelled).toBe(true);
    }
  });
});

describe('unit · s3 driver · a body that breaks off mid-read', () => {
  /** Two bytes, and then the connection is gone. */
  const breaking = (status: number, headers: Record<string, string>): StorageDriver =>
    over(async () => {
      let sent = false;
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (sent) controller.error(new TypeError('socket connection was reset'));
            else controller.enqueue(bytesOf('01'));
            sent = true;
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(body, { status, headers });
    });

  test('a stream and a slice hand over what came, then end in the disk’s code', async () => {
    const whole = await breaking(200, { 'content-length': '4' }).stream(KEY);
    const slice = await breaking(206, { 'content-range': 'bytes 0-3/4' }).streamRange(KEY, [0, 3]);
    for (const stream of [whole, slice]) {
      const reader = stream.getReader();
      expect((await reader.read()).value).toEqual(bytesOf('01'));
      const caught = await catchError(() => reader.read());
      expect(codeOf(caught)).toBe('X_STORAGE_READ_FAILED');
      expect(causeOf(caught)).toContain('socket connection was reset');
    }
  });
});

describe('unit · s3 driver · an injected client is asked what the read needs', () => {
  test('stream() reads an object whose stat() is refused, and an absent one is not found', async () => {
    store('bytes');
    const client: S3ClientLike = {
      list: (input) => fake.list(input),
      file: (key) => ({
        ...fake.file(key),
        stat: () => Promise.reject(new TypeError('this client tells no metadata')),
      }),
    };
    const disk = s3Driver({ bucket: 'b', client, env: FAKE_ENV });
    expect(await drain(await disk.stream(KEY))).toBe('bytes');
    expect(codeOf(await catchError(() => disk.stream('org/o1/none')))).toBe('X_STORAGE_NOT_FOUND');
  });
});
