// Single responsibility: two confirms of one upload, overlapped at a chosen call. One is held inside
// that call, on a promise, while the other runs to its end; no clock and no sleep decides the order.
// Run on the disks of a unit test and on a real store alike.

import { isUltimateError } from '@ultimat3/core';
import { type AttachmentTarget, promoteAttachment } from './attachment';
import type { StorageDriver } from './driver';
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
