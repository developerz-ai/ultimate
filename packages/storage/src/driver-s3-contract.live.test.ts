// What only a store that is not ours can prove of `s3Driver`: that S3 itself decides which of two
// writers wins, keeps a type as it was sent, and holds an object whose answer was lost on the way.
// The unit suites pin the same against a fake; this is what keeps the fake honest.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { markListening } from '@ultimat3/core';
import { attachmentKey, pendingKey } from './attachment';
import {
  confirm,
  HELD,
  ORG,
  overlapped,
  PNG,
  TARGET,
  UNFINISHED,
} from './attachment-overlap-fixture';
import type { StorageDriver, StorageObject } from './driver';
import { s3Driver } from './driver-s3';
import { bytesOf, catchError, codeOf, textOf } from './driver-s3-fixture';
import { targetOf, wallClock } from './driver-s3-live-fixture';
import { losingProxy } from './driver-s3-losing-proxy-fixture';
import { completeUpload, grantMultipart, signPart } from './grant-multipart';
import { uploadPolicy } from './upload';

const target = targetOf(Bun.env['TEST_S3_URL']);

/** One namespace per run: a shared bucket survives two runs at once, and a run that died. */
const PREFIX = `xcontract-${crypto.randomUUID()}`;
const at = (name: string): string => `${PREFIX}/${name}`;

describe.skipIf(target === undefined)('live · s3 · who wrote, and what is there', () => {
  let disk: StorageDriver;
  const made: string[] = [];
  let release: () => void = () => undefined;

  const diskAt = (endpoint: string): StorageDriver =>
    s3Driver({
      bucket: target?.bucket ?? '',
      endpoint,
      forcePathStyle: true,
      env: {
        S3_ACCESS_KEY_ID: target?.accessKeyId,
        S3_SECRET_ACCESS_KEY: target?.secretAccessKey,
      },
      clock: wallClock,
    });

  /** `write` again until the store dates `key` after `other`: S3 tells an instant in whole seconds. */
  const untilLater = async (
    key: string,
    other: StorageObject,
    write: () => Promise<unknown>,
  ): Promise<void> => {
    const deadline = performance.now() + 5_000;
    while (performance.now() < deadline) {
      await write();
      const written = (await disk.stat(key))?.lastModified?.getTime() ?? 0;
      if (written > (other.lastModified?.getTime() ?? 0)) return;
    }
    expect.unreachable('five seconds of writes, and the store never dated one later');
  };

  beforeAll(() => {
    if (target === undefined) return;
    disk = diskAt(target.endpoint);
    release = markListening(target.endpoint);
  });

  afterAll(async () => {
    if (target === undefined) return;
    const page = await disk.list({ prefix: `${PREFIX}/`, limit: 1000 });
    for (const key of [...made, ...page.rows.map((row) => row.key)]) await disk.delete(key);
    release();
  });

  /** A pending key and the row's key of one upload, both deleted when the run ends. */
  const upload = (): readonly [key: string, attached: string] => {
    const name = `${crypto.randomUUID()}.png`;
    const keys = [pendingKey(ORG, name), attachmentKey(ORG, TARGET, name)] as const;
    made.push(...keys);
    return keys;
  };

  test.each(HELD)('one confirm held %s its %s: both hear of the one file', async (when, method) => {
    const [key, attached] = upload();
    await disk.put(key, PNG, { contentType: 'image/png' });
    const told = await overlapped(disk, key, [when, method]);
    const twice = UNFINISHED.has(`${when} ${method}`);
    const said = [told.held, told.other].sort((a) => (a[0] === 'moved' ? -1 : 1));
    expect(said).toEqual([
      ['moved', attached],
      [twice ? 'moved' : 'X_STORAGE_ALREADY_PROMOTED', attached],
    ]);
    expect((await disk.get(attached)).bytes).toEqual(PNG);
    expect(await disk.exists(key)).toBe(false);
  });

  // The parts' etag is `-N`, and what a store gives their copy is its own affair.
  test('an upload in parts whose confirm did not finish is finished by the next', async () => {
    const policy = uploadPolicy({ maxBytes: 1024, allowedContentTypes: ['image/png'] });
    const request = { filename: 'a.png', contentType: 'image/png', size: PNG.byteLength };
    const { key, uploadId } = await grantMultipart({ disk, orgId: ORG, request, policy });
    const session = { disk, orgId: ORG, key, uploadId, policy };
    const url = await signPart({ ...session, partNumber: 1, size: PNG.byteLength });
    expect((await fetch(url, { method: 'PUT', body: PNG })).status).toBe(200);
    const whole = await completeUpload({ ...session, parts: [{ partNumber: 1 }] });
    expect(whole.etag).toContain('-1');
    const attached = attachmentKey(ORG, TARGET, key.slice(key.lastIndexOf('/') + 1));
    made.push(key, attached);
    await untilLater(attached, whole, () => disk.copy(key, attached));
    expect(await confirm(disk, key)).toEqual(['moved', attached]);
    expect(await disk.exists(key)).toBe(false);
  });

  test('another file attached since is refused, and both are kept', async () => {
    const [key, attached] = upload();
    const theirs = new Uint8Array([...PNG.slice(0, -1), 7]);
    const mine = await disk.put(key, PNG, { contentType: 'image/png' });
    await untilLater(attached, mine, () =>
      disk.put(attached, theirs, { contentType: 'image/png' }),
    );
    expect(await confirm(disk, key)).toEqual(['X_STORAGE_OBJECT_CHANGED', attached]);
    expect((await disk.get(attached)).bytes).toEqual(theirs);
    expect((await disk.get(key)).bytes).toEqual(PNG);
  });

  test('of eight copies at once onto one free key, one lands', async () => {
    const sources = Array.from({ length: 8 }, (_, index) => at(`race/${index}`));
    for (const source of sources) await disk.put(source, bytesOf(source));
    const landed = await Promise.all(
      sources.map((source) =>
        disk.copy(source, at('race/won'), { ifAbsent: true }).then(
          () => [source],
          () => [],
        ),
      ),
    );
    expect(landed.flat()).toHaveLength(1);
    expect(textOf((await disk.get(at('race/won'))).bytes)).toBe(landed.flat()[0] ?? 'none');
  });

  test('a key copied onto itself answers the object as it is', async () => {
    await disk.put(at('self'), bytesOf('hello'), { metadata: { a: 'b' } });
    const before = await disk.stat(at('self'));
    expect(await disk.copy(at('self'), at('self'))).toEqual(before ?? expect.unreachable('put'));
  });

  // A browser that opens the object straight from the bucket has this header and nothing else to
  // read the letters by: without the charset Bun adds, `é` is two characters of windows-1252.
  test.each([
    ['text/plain', 'text/plain;charset=utf-8'],
    ['text/html', 'text/html;charset=utf-8'],
    ['text/css', 'text/css;charset=utf-8'],
    ['text/javascript', 'text/javascript;charset=utf-8'],
    ['application/json', 'application/json;charset=utf-8'],
    ['text/plain; charset=utf-8', 'text/plain; charset=utf-8'],
    ['text/plain; charset=iso-8859-1', 'text/plain; charset=iso-8859-1'],
    ['image/png', 'image/png'],
  ])('put as %s, a browser is served %s', async (contentType, served) => {
    const key = at(`served/${crypto.randomUUID()}`);
    await disk.put(key, bytesOf('é'), { contentType });
    const response = await fetch(await disk.signedUrl(key, { method: 'GET', expiresInMs: 60_000 }));
    expect([response.status, response.headers.get('content-type')]).toEqual([200, served]);
    expect(textOf(new Uint8Array(await response.arrayBuffer()))).toBe('é');
  });

  test('stat, get and a ranged get tell the metadata and the cache-control put was given', async () => {
    const options = { cacheControl: 'private, max-age=60', metadata: { 'uploaded-by': 'user-1' } };
    await disk.put(at('told'), bytesOf('hello'), options);
    const ranged = await disk.get(at('told'), { range: [0, 1] });
    for (const object of [
      await disk.stat(at('told')),
      (await disk.get(at('told'))).object,
      ranged.object,
    ]) {
      expect(object).toMatchObject({ size: 5, ...options });
    }
  });

  // `Content-Encoding` is not in a presigned PUT's signature, so it is whatever the uploader sends.
  test('an uploaded Content-Encoding inflates nothing here: every read is the bytes stored', async () => {
    const [key, attached] = upload();
    const inflated = new Uint8Array(4 * 1024 * 1024);
    inflated.set(PNG);
    const body = Bun.gzipSync(inflated);
    const url = await disk.signedUrl(key, { method: 'PUT', contentLength: body.byteLength });
    const headers = { 'content-type': 'image/png', 'content-encoding': 'gzip' };
    expect((await fetch(url, { method: 'PUT', body, headers })).status).toBe(200);
    const etag = (await disk.stat(key))?.etag ?? expect.unreachable('the upload is there');
    const drained = async (stream: Promise<ReadableStream<Uint8Array>>) =>
      (await new Response(await stream).bytes()).byteLength;
    expect((await disk.get(key)).bytes.byteLength).toBe(body.byteLength);
    expect(await drained(disk.stream(key))).toBe(body.byteLength);
    expect(await drained(disk.stream(key, { etag }))).toBe(body.byteLength);
    expect(await drained(disk.streamRange(key, [0, 9]))).toBe(10);
    // Judged by what is stored, so gzip under an image's name is refused and never attached.
    expect((await confirm(disk, key))[0]).toBe('X_STORAGE_TYPE_REJECTED');
    expect(await disk.exists(attached)).toBe(false);
  });

  test('a write whose answer is lost: stored is stored, and unsent is unknown', async () => {
    const proxy = losingProxy(target?.endpoint ?? '');
    const unmark = markListening(proxy.endpoint);
    try {
      const lossy = diskAt(proxy.endpoint);
      for (const contentType of ['image/png', 'text/plain']) {
        proxy.lose('answer');
        expect((await lossy.put(at('lost'), bytesOf('hello'), { contentType })).size).toBe(5);
        await disk.delete(at('lost'));
        proxy.lose('request');
        const caught = await catchError(() =>
          lossy.put(at('lost'), bytesOf('hello'), { contentType }),
        );
        expect(codeOf(caught)).toBe('X_STORAGE_WRITE_OUTCOME_UNKNOWN');
        expect(await disk.exists(at('lost'))).toBe(false);
      }
      // The confirm whose copy landed unheard is said as it is, and its retry is answered.
      const [key, attached] = upload();
      await disk.put(key, PNG, { contentType: 'image/png' });
      proxy.lose('answer');
      expect((await confirm(lossy, key))[0]).toBe('X_STORAGE_WRITE_OUTCOME_UNKNOWN');
      expect(await disk.exists(attached)).toBe(true);
      expect(await confirm(disk, key)).toEqual(['moved', attached]);
      expect(await disk.exists(key)).toBe(false);
      await disk.put(at('from'), bytesOf('hello'));
      proxy.lose('answer');
      expect((await lossy.copy(at('from'), at('to'))).size).toBe(5);
    } finally {
      proxy.stop();
      unmark();
    }
  });
});
