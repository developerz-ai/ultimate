// A disk in memory for the shared page store, with a hold on every call it is asked.

import { expect } from 'bun:test';
import type { Page } from '@ultimat3/core';
import { UltimateError } from '@ultimat3/core';
import type { IsrDisk, IsrDiskEntry } from './render-isr-store-storage';

/**
 * One bucket, as every replica sees it. `beforePut` lets a test land a bust mid-write, `before` hold or
 * refuse any other call.
 */
export function memoryDisk() {
  const objects = new Map<string, { bytes: Uint8Array; at: number }>();
  let clock = 0;
  const hooks: {
    beforePut?: ((key: string) => Promise<void>) | undefined;
    before?: ((call: 'get' | 'delete' | 'list', key: string) => Promise<void>) | undefined;
  } = {};
  const disk: IsrDisk = {
    async put(key, body) {
      await hooks.beforePut?.(key);
      if (key.length > 1_024) expect.unreachable('no disk keeps a key this long');
      clock += 1;
      objects.set(key, { bytes: body, at: clock });
    },
    async get(key) {
      await hooks.before?.('get', key);
      const held = objects.get(key);
      if (held === undefined) {
        throw new UltimateError({
          code: 'X_STORAGE_NOT_FOUND',
          cause: `no object at ${key}`,
          fix: 'disk.put(key, body)   // first: a test double holds what it was given',
        });
      }
      return { bytes: held.bytes };
    },
    async delete(key) {
      await hooks.before?.('delete', key);
      objects.delete(key);
    },
    async list(options): Promise<Page<IsrDiskEntry>> {
      await hooks.before?.('list', options?.prefix ?? '');
      const rows = [...objects]
        .filter(([key]) => key.startsWith(options?.prefix ?? ''))
        .map(([key, held]) => ({
          key,
          size: held.bytes.byteLength,
          lastModified: new Date(held.at),
        }));
      // Two pages, so the store's cursor loop is exercised.
      const from = Number(options?.cursor ?? 0);
      const next = from + 2 < rows.length ? String(from + 2) : null;
      const page = rows.slice(from, from + 2);
      return next === null
        ? { rows: page, nextCursor: null, hasMore: false }
        : { rows: page, nextCursor: next, hasMore: true };
    },
  };
  return { disk, objects, hooks };
}
