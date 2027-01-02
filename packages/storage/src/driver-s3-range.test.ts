// The ranged read's body failure: whatever the transport rejects with — an Error, or a value whose
// own `toString` throws — becomes the disk's coded read failure, never an uncoded escape.

import { describe, expect, test } from 'bun:test';
import { s3Driver } from './driver-s3';
import { FAKE_ENV } from './driver-s3-fixture';
import { readS3Range, type S3RangeDeps } from './driver-s3-range';
import type { S3FetchLike } from './driver-s3-signed';
import { objectNotFound } from './errors';

/** Input, not a verdict: a rejection whose own `toString` throws — a coded one, so nothing is bare. */
const hostile = {
  toString(): string {
    throw objectNotFound('s3', 'a rejection that refuses to be printed');
  },
};

/** A 206 whose headers arrive and whose body rejects with `thrown`. */
const brokenBody =
  (thrown: unknown): S3FetchLike =>
  async () => {
    const response = new Response(new Uint8Array(4), {
      status: 206,
      headers: { 'content-range': 'bytes 0-3/10' },
    });
    Object.defineProperty(response, 'arrayBuffer', { value: () => Promise.reject(thrown) });
    return response;
  };

class Unreadable {
  constructor(readonly why: string) {}
}

const deps: S3RangeDeps = {
  driver: 's3',
  maxGetBytes: 1024,
  refused: () => {
    throw expect.unreachable('the GET was answered');
  },
  sizeOf: async () => 10,
  unreadable: (_key, why) => {
    throw new Unreadable(why);
  },
};

describe('readS3Range — a body that breaks mid-read', () => {
  test.each([
    ['an Error', new TypeError('socket reset'), 'socket reset'],
    ['a value whose toString throws', hostile, 'mid-read'],
  ])('%s is the disk’s unreadable answer', async (_label, thrown, says) => {
    const wire = { bucket: 'b', env: FAKE_ENV, fetch: brokenBody(thrown) };
    const caught = await readS3Range(wire, 'a.bin', [0, 3], deps).catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(Unreadable);
    expect((caught as Unreadable).why).toContain(says);
  });
});

describe('readS3Range — an answer that is not the window asked', () => {
  const answering =
    (
      body: Uint8Array<ArrayBuffer> | null,
      status: number,
      headers: Record<string, string>,
    ): S3FetchLike =>
    async () =>
      new Response(body, { status, headers });
  const read = (fetch: S3FetchLike, range: readonly [number, number], maxGetBytes = 1024) =>
    readS3Range({ bucket: 'b', env: FAKE_ENV, fetch }, 'a.bin', [range[0], range[1]], {
      ...deps,
      maxGetBytes,
    }).catch((error: unknown) => error);
  const why = (caught: unknown): string =>
    caught instanceof Unreadable ? caught.why : `not unreadable: ${String(caught)}`;

  test('a 416 is the range code, sized by the HEAD', async () => {
    const caught = await read(answering(null, 416, {}), [20, 30]);
    expect(caught).toBeUltimateError('X_STORAGE_RANGE_UNSATISFIABLE');
  });

  test('a 200 with no Content-Range is unreadable, never the whole object as the window', async () => {
    expect(why(await read(answering(new Uint8Array(10), 200, {}), [0, 3]))).toContain(
      'answered 200 with no byte range',
    );
  });

  test('another window than the one asked is unreadable', async () => {
    const shifted = answering(new Uint8Array(4), 206, { 'content-range': 'bytes 2-5/10' });
    expect(why(await read(shifted, [0, 3]))).toContain('answered 2-5');
  });

  test('a window past the size said beside it is unreadable, and both are named', async () => {
    const past = answering(new Uint8Array(4), 206, { 'content-range': 'bytes 2-5/4' });
    expect(why(await read(past, [2, 5]))).toContain('bytes 2-5/4');
  });

  test('more of the object than the window asked is unreadable', async () => {
    const more = answering(new Uint8Array(6), 206, { 'content-range': 'bytes 0-5/10' });
    expect(why(await read(more, [0, 3]))).toContain('asked bytes 0-3, answered 0-5');
  });

  test('a window of an object whose size is not said is unreadable: the answer describes both', async () => {
    const unsaid = answering(new Uint8Array(4), 206, { 'content-range': 'bytes 0-3/*' });
    expect(why(await read(unsaid, [0, 3]))).toContain('the size of: bytes 0-3/*');
  });

  test('a range past maxGetBytes over an object that goes on is the too-large code', async () => {
    const capped = answering(new Uint8Array(4), 206, { 'content-range': 'bytes 0-3/100' });
    const caught = await read(capped, [0, 500], 4);
    expect(caught).toBeUltimateError('X_STORAGE_TOO_LARGE');
    // What it would have taken: to the end of the object, not of the range asked.
    expect(String((caught as { cause: unknown }).cause)).toContain('100B');
  });

  test('one over an object that ends at the ceiling is all the object has', async () => {
    const whole = answering(new Uint8Array(4), 206, { 'content-range': 'bytes 0-3/4' });
    expect(await read(whole, [0, 50], 4)).toMatchObject({ range: [0, 3], object: { size: 4 } });
  });

  test('a body shorter than its Content-Range is unreadable', async () => {
    const short = answering(new Uint8Array(2), 206, { 'content-range': 'bytes 0-3/10' });
    expect(why(await read(short, [0, 3]))).toContain('promised 4B, the body held 2B');
  });
});

describe('streamRange() — an answer judged by the window asked', () => {
  const OBJECT = new TextEncoder().encode('0123456789');
  /** A provider that answers every ranged GET with `answer`, and what became of its body. */
  const over = (
    status: number,
    headers: Record<string, string>,
    bytes: Uint8Array,
    head: Record<string, string> = { etag: '"e"' },
  ) => {
    const seen = { cancelled: false };
    const body = () =>
      new ReadableStream<Uint8Array>({
        start: (controller) => controller.enqueue(bytes),
        cancel: () => {
          seen.cancelled = true;
        },
      });
    const fetch: S3FetchLike = async (_url, { method }) =>
      method === 'HEAD'
        ? new Response(null, { headers: { 'content-length': '10', ...head } })
        : new Response(body(), { status, headers });
    return { seen, disk: s3Driver({ bucket: 'b', env: FAKE_ENV, fetch }) };
  };

  test.each([
    ['the whole object under a 200', 200, {}, OBJECT],
    ['a 200 that names the window', 200, { 'content-range': 'bytes 2-5/10' }, OBJECT],
    ['a 206 with no Content-Range', 206, {}, OBJECT.slice(2, 6)],
    ['another window', 206, { 'content-range': 'bytes 0-3/10' }, OBJECT.slice(0, 4)],
    ['more than the window, to the end', 206, { 'content-range': 'bytes 2-9/10' }, OBJECT.slice(2)],
    // Two of its four bytes lie past the end it says the object has.
    ['the window of a shorter object', 206, { 'content-range': 'bytes 2-5/4' }, OBJECT.slice(2, 6)],
    [
      'a window cut short of where it says the object ends',
      206,
      { 'content-range': 'bytes 2-3/10' },
      OBJECT.slice(2, 4),
    ],
    [
      'a window cut short, the size not said and not there by the HEAD',
      206,
      // The HEAD's own revision, so that nothing but its size can refuse it.
      { 'content-range': 'bytes 2-3/*', etag: '"e"' },
      OBJECT.slice(2, 4),
    ],
  ] as const)('%s is a failed read, its body dropped', async (_name, status, headers, bytes) => {
    for (const options of [undefined, { etag: '"e"' }]) {
      const { seen, disk } = over(status, headers, bytes);
      const caught = await disk
        .streamRange('a.bin', [2, 5], options)
        .catch((error: unknown) => error);
      expect(caught).toBeUltimateError('X_STORAGE_READ_FAILED');
      expect(String((caught as { cause: unknown }).cause)).toContain('asked bytes 2-5');
      expect(seen.cancelled).toBe(true);
    }
  });

  // Each ends where the HEAD says the object ends, so only what ties the two answers together can tell.
  test.each([
    ['whose ETag is empty, the HEAD without one', { etag: '' }, {}],
    // Weak says "as good as", of an object that may hold other bytes, and more or fewer of them.
    ['whose ETag is weak, the HEAD with the same', { etag: 'W/"e"' }, { etag: 'W/"e"' }],
  ] as const)(
    'an answer %s is not measured by that HEAD: its short window is a failed read',
    async (_name, headers, head) => {
      const cut = { 'content-range': 'bytes 2-9/*', ...headers };
      const { seen, disk } = over(206, cut, OBJECT.slice(2), head);
      await expect(disk.streamRange('a.bin', [2, 50])).rejects.toBeUltimateError(
        'X_STORAGE_READ_FAILED',
      );
      expect(seen.cancelled).toBe(true);
    },
  );

  test.each([
    [
      'the window of an object whose size is not said',
      [2, 5],
      206,
      { 'content-range': 'bytes 2-5/*' },
      OBJECT.slice(2, 6),
    ],
    [
      'as much as the object has',
      [2, 50],
      206,
      { 'content-range': 'bytes 2-9/10' },
      OBJECT.slice(2),
    ],
    [
      'as much as the HEAD says the object has, the answer naming no size',
      [2, 50],
      206,
      { 'content-range': 'bytes 2-9/*', etag: '"e"' },
      OBJECT.slice(2),
    ],
    ['the whole object where more was asked', [0, 50], 200, { 'content-length': '10' }, OBJECT],
    // A player's first `bytes=0-`, of a server that knows no ranges: every byte is the slice.
    ['the whole object where all of it was asked', [0, 9], 200, { 'content-length': '10' }, OBJECT],
  ] as const)('%s is that window', async (_name, range, status, headers, bytes) => {
    const { seen, disk } = over(status, headers, bytes);
    const reader = (await disk.streamRange('a.bin', range)).getReader();
    expect((await reader.read()).value).toEqual(bytes);
    expect(seen.cancelled).toBe(false);
    await reader.cancel();
  });

  /** A 206 that names the window and holds `chunks`, with no length said: the body ends where it ends. */
  const holding = (...chunks: readonly Uint8Array[]) => {
    const seen = { cancelled: false, pulled: 0 };
    const body = () =>
      new ReadableStream<Uint8Array>(
        {
          pull: (controller) => {
            const next = chunks[seen.pulled];
            seen.pulled += 1;
            if (next === undefined) controller.close();
            else controller.enqueue(next);
          },
          cancel: () => {
            seen.cancelled = true;
          },
        },
        { highWaterMark: 0 },
      );
    const fetch: S3FetchLike = async (_url, { method }) =>
      method === 'HEAD'
        ? new Response(null, { headers: { 'content-length': '10', etag: '"e"' } })
        : new Response(body(), { status: 206, headers: { 'content-range': 'bytes 2-5/10' } });
    return { seen, disk: s3Driver({ bucket: 'b', env: FAKE_ENV, fetch }) };
  };

  test.each([
    ['ends early', [OBJECT.slice(2, 4)], '4B the body held 2B', false],
    ['is empty', [], '4B the body held 0B', false],
    ['goes on', [OBJECT.slice(2, 6), OBJECT.slice(6, 7), OBJECT], 'held 5B or more', true],
  ] as const)(
    'a body that %s fails the read, and not as a slice',
    async (_n, chunks, says, cut) => {
      const { seen, disk } = holding(...chunks);
      const slice = await disk.streamRange('a.bin', [2, 5]);
      const caught = await new Response(slice).bytes().catch((error: unknown) => error);
      expect(caught).toBeUltimateError('X_STORAGE_READ_FAILED');
      expect(String((caught as { cause: unknown }).cause)).toContain(says);
      expect(seen.cancelled).toBe(cut);
    },
  );

  test('the slice is handed over chunk by chunk, none ahead of its reader, who may stop', async () => {
    const chunks = [OBJECT.slice(2, 4), OBJECT.slice(4, 6)];
    const whole = holding(...chunks);
    const all = await new Response(await whole.disk.streamRange('a.bin', [2, 5])).bytes();
    expect(all).toEqual(OBJECT.slice(2, 6));
    const { seen, disk } = holding(...chunks);
    const reader = (await disk.streamRange('a.bin', [2, 5])).getReader();
    expect(seen.pulled).toBe(0);
    expect((await reader.read()).value).toEqual(OBJECT.slice(2, 4));
    expect(seen).toEqual({ cancelled: false, pulled: 1 });
    await reader.cancel();
    expect(seen).toEqual({ cancelled: true, pulled: 1 });
  });

  test('a 200 that is longer than what was asked from the first byte is not', async () => {
    const { disk } = over(200, { 'content-length': '10' }, OBJECT);
    await expect(disk.streamRange('a.bin', [0, 5])).rejects.toBeUltimateError(
      'X_STORAGE_READ_FAILED',
    );
  });
});
