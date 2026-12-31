// An uploader chooses the headers of a presigned PUT, `Content-Encoding` among them, and the
// provider answers it on every read. Bun's `fetch` and its S3 client both inflate such a body, so an
// object of a few hundred bytes was hundreds of megabytes in the process that read it, past
// `maxGetBytes` and past the head window promotion reads. What a disk answers is what it stores.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun has no brotli of its own; `node:zlib` is where the coder a browser would use lives.
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { markListening } from '@ultimat3/core';
import { promoteAttachment } from './attachment';
import type { StorageDriver } from './driver';
import { s3Driver } from './driver-s3';
import { catchError, codeOf, FAKE_ENV } from './driver-s3-fixture';
import { uploadPolicy } from './upload';

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** What the bytes would inflate to: over a thousand times what is stored. */
const INFLATED = new Uint8Array(4 * 1024 * 1024);
INFLATED.set(PNG);
const STORED = {
  br: new Uint8Array(brotliCompressSync(INFLATED)),
  gzip: new Uint8Array(gzipSync(INFLATED)),
} as const;
const KEY = 'org/o1/pending/a.png';
const ETAG = '"rev-1"';

/** A provider on a real socket: the decoding under test is the transport's, which no fake has. */
let provider: ReturnType<typeof Bun.serve>;
let coding: keyof typeof STORED = 'br';
let disk: StorageDriver;
let unmark = (): void => undefined;

beforeAll(() => {
  provider = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(request) {
      const bytes = STORED[coding];
      const headers = new Headers({
        'content-type': 'image/png',
        'content-encoding': coding,
        etag: ETAG,
        'last-modified': 'Mon, 02 Nov 2026 10:00:00 GMT',
      });
      const window = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get('range') ?? '');
      if (window === null) return new Response(bytes, { headers });
      const end = Math.min(Number(window[2]), bytes.byteLength - 1);
      headers.set('content-range', `bytes ${window[1]}-${end}/${bytes.byteLength}`);
      return new Response(bytes.slice(Number(window[1]), end + 1), { status: 206, headers });
    },
  });
  // The test preload seals the network but for a port this process says it listens on.
  unmark = markListening(provider.url.origin);
  disk = s3Driver({
    bucket: 'b',
    endpoint: `http://127.0.0.1:${provider.port}`,
    region: 'us-east-1',
    env: FAKE_ENV,
  });
});

afterAll(() => {
  unmark();
  provider.stop(true);
});

const drained = async (stream: Promise<ReadableStream<Uint8Array>>): Promise<Uint8Array> =>
  new Uint8Array(await new Response(await stream).arrayBuffer());

describe.each(['br', 'gzip'] as const)('an object stored with Content-Encoding: %s', (stored) => {
  const reads: Readonly<Record<string, () => Promise<Uint8Array>>> = {
    'get()': async () => (await disk.get(KEY)).bytes,
    'get({ range })': async () => (await disk.get(KEY, { range: [0, 9] })).bytes,
    'stream()': () => drained(disk.stream(KEY)),
    'stream({ etag })': () => drained(disk.stream(KEY, { etag: ETAG })),
    'streamRange()': () => drained(disk.streamRange(KEY, [0, 9])),
    'streamRange({ etag })': () => drained(disk.streamRange(KEY, [0, 9], { etag: ETAG })),
  };
  test.each(Object.keys(reads))(
    '%s answers the bytes stored, never the inflated ones',
    async (name) => {
      coding = stored;
      const whole = STORED[stored];
      expect(await reads[name]?.()).toEqual(name.includes('ange') ? whole.slice(0, 10) : whole);
    },
  );

  test('promotion judges the bytes stored, so a coded body is not the image it declares', async () => {
    coding = stored;
    const refused = await catchError(() =>
      promoteAttachment({
        disk,
        key: KEY,
        orgId: 'o1',
        target: { entity: 'post', id: 'p1', field: 'cover' },
        policy: uploadPolicy(),
      }),
    );
    expect(codeOf(refused)).toBe('X_STORAGE_TYPE_REJECTED');
  });
});
