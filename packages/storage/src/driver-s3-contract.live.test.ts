// What only a store that is not ours can prove of `s3Driver`: that S3 itself decides which of two
// writers wins, keeps a type as it was sent, and holds an object whose answer was lost on the way.
// The unit suites pin the same against a fake; this is what keeps the fake honest.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { markListening } from '@ultimat3/core';
import { attachmentKey, pendingKey } from './attachment';
import { HELD, ORG, overlapped, PNG, TARGET } from './attachment-overlap-fixture';
import type { StorageDriver } from './driver';
import { s3Driver } from './driver-s3';
import { bytesOf, catchError, codeOf, textOf } from './driver-s3-fixture';
import { targetOf, wallClock } from './driver-s3-live-fixture';
import { losingProxy } from './driver-s3-losing-proxy-fixture';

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

  test.each(HELD)(
    'one confirm held %s its %s: one moves the file, one is told where',
    async (when, method) => {
      const name = `${crypto.randomUUID()}.png`;
      const [key, attached] = [pendingKey(ORG, name), attachmentKey(ORG, TARGET, name)];
      made.push(key, attached);
      await disk.put(key, PNG, { contentType: 'image/png' });
      const told = await overlapped(disk, key, [when, method]);
      const [first, second] = [told.held, told.other].sort((a) => (a[0] === 'moved' ? -1 : 1));
      expect([first, second]).toEqual([
        ['moved', attached],
        ['X_STORAGE_ALREADY_PROMOTED', attached],
      ]);
      expect((await disk.get(attached)).bytes).toEqual(PNG);
      expect(await disk.exists(key)).toBe(false);
    },
  );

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
      await disk.put(at('from'), bytesOf('hello'));
      proxy.lose('answer');
      expect((await lossy.copy(at('from'), at('to'))).size).toBe(5);
    } finally {
      proxy.stop();
      unmark();
    }
  });
});
