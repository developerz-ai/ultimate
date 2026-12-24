// Single responsibility: two confirms of one upload, overlapped at a chosen call. One is held inside
// that call, on a promise, while the other runs to its end; no clock and no sleep decides the order.
// Run on the disks of a unit test and on a real store alike.

import { type FrozenClock, isUltimateError } from '@ultimat3/core';
import { type AttachmentTarget, promoteAttachment } from './attachment';
import type { StorageDriver, StorageObject } from './driver';
import { localDriver } from './driver-local';
import { memoryStorageDriver } from './driver-memory';
import { s3Driver } from './driver-s3';
import { FAKE_ENV, FakeS3Client } from './driver-s3-fixture';
import { objectChanged } from './errors-promote';
import { uploadPolicy } from './upload';

export const ORG = 'org-1';
export const TARGET: AttachmentTarget = { entity: 'post', id: 'p-1', field: 'cover' };
export const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);

/** What a confirm was told: the key it moved the file to, or the code and the key it was named. */
export type Told = readonly ['moved' | string, string | undefined];

export const confirm = (disk: StorageDriver, key: string): Promise<Told> =>
  promoteAttachment({ disk, key, orgId: ORG, target: TARGET, policy: uploadPolicy() }).then(
    (object): Told => ['moved', object.key],
    (error: unknown): Told => {
      if (!isUltimateError(error)) return [`not-a-coded-error: ${String(error)}`, undefined];
      const attached = error.meta?.['attachedKey'];
      return [error.code, typeof attached === 'string' ? attached : undefined];
    },
  );

/** The call a confirm is held inside: `before` it reaches the disk, or `after` the disk answered. */
export type Held = readonly ['before' | 'after', 'get' | 'copy' | 'delete'];

export const HELD: readonly Held[] = [
  ['before', 'get'],
  ['before', 'copy'],
  ['after', 'copy'],
  ['before', 'delete'],
  ['after', 'delete'],
];

/** The windows in which the second confirm comes between the first one's copy and its delete. */
export const UNFINISHED: ReadonlySet<string> = new Set(['after copy', 'before delete']);

/** The held confirm's answer and the other's, which ran from start to end while it was held. */
export async function overlapped(
  disk: StorageDriver,
  key: string,
  [when, method]: Held,
): Promise<{ readonly held: Told; readonly other: Told }> {
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const call = disk[method].bind(disk) as (...args: readonly unknown[]) => Promise<unknown>;
  const slow: StorageDriver = Object.assign(Object.create(disk), {
    [method]: async (...args: readonly unknown[]) => {
      const answer = when === 'after' ? await call(...args) : undefined;
      arrived.resolve();
      await release.promise;
      return when === 'after' ? answer : call(...args);
    },
  });
  const held = confirm(slow, key);
  await Promise.race([arrived.promise, held]);
  const other = await confirm(disk, key).finally(() => release.resolve());
  return { held: await held, other };
}

/** Each shipped disk, writing the instants of `clock`. The fake S3 is stamped as S3 stamps a write. */
export const DISKS: readonly (readonly [
  string,
  (root: string, clock: FrozenClock) => StorageDriver,
])[] = [
  ['memory', (_root, clock) => memoryStorageDriver({ signingSecret: 'test-secret', clock })],
  ['local', (root, clock) => localDriver({ root, signingSecret: 'test-secret', clock })],
  [
    's3',
    (_root, clock) => {
      const fake = new FakeS3Client();
      const stamp = (key: string): void => {
        const entry = fake.store.get(key);
        if (entry !== undefined) entry.lastModified = clock.now();
      };
      const inner = s3Driver({
        bucket: 'b',
        client: fake,
        env: FAKE_ENV,
        fetch: async (url, init) => {
          const answer = await fake.fetch(url, init);
          if (init.method === 'PUT' && answer.ok)
            stamp(decodeURIComponent(new URL(url).pathname).slice(3));
          return answer;
        },
      });
      return Object.assign(Object.create(inner), {
        put: async (...args: Parameters<StorageDriver['put']>) => {
          await inner.put(...args);
          stamp(args[0]);
          return inner.stat(args[0]);
        },
      });
    },
  ],
];

/**
 * A bucket whose copy of an object has another etag than the object: SSE-KMS mints one per write,
 * and a CopyObject of an upload in parts answers a plain MD5 for the `-N` it was copied from.
 */
export function mintingEtags(inner: StorageDriver): StorageDriver {
  const minted = (object: StorageObject): StorageObject => ({
    ...object,
    etag: `"${Bun.hash(`${object.key} ${object.etag}`).toString(16)}"`,
  });
  const stat = async (key: string) => {
    const object = await inner.stat(key);
    return object && minted(object);
  };
  return Object.assign(Object.create(inner), {
    stat,
    stream: (key: string) => inner.stream(key),
    copy: async (...[from, to, options]: Parameters<StorageDriver['copy']>) => {
      const source = await stat(from);
      if (
        options?.ifMatch !== undefined &&
        source !== undefined &&
        source.etag !== options.ifMatch
      ) {
        throw objectChanged(from, options.ifMatch, source.etag);
      }
      return minted(await inner.copy(from, to, { ifAbsent: options?.ifAbsent }));
    },
  });
}
