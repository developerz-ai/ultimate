// Single responsibility: the lease a declared `cache:` gives one tier read — `ttlMs` for rows,
// `negativeTtlMs` for the `null` of a `single: true` read that found none.

import type { CacheTag } from '@ultimat3/cache';
import type { Ctx } from '@ultimat3/core';
import { finiteOption } from '@ultimat3/core';
import { DEFAULT_READ_CACHE_TTL_MS, readThrough } from './cache';
import type { AnyQueryDef } from './query';

/**
 * The tier read with both leases. Only a `single: true` read can answer "none": its miss is stored
 * as `null`, so the stack gives it `negativeTtlMs` — and an empty LIST stays a list with `ttlMs`.
 */
export async function readThroughLeased(
  ctx: Ctx,
  key: string,
  def: AnyQueryDef,
  read: () => Promise<readonly object[]>,
  tags: readonly CacheTag[],
): Promise<readonly object[]> {
  const ttlMs = finiteOption(
    'the read cache',
    'ttlMs',
    def.cache?.ttlMs ?? DEFAULT_READ_CACHE_TTL_MS,
  );
  const negativeTtlMs = def.cache?.negativeTtlMs;
  if (def.single !== true || negativeTtlMs === undefined) {
    return readThrough(ctx, key, ttlMs, read, tags);
  }
  const held = await readThrough(
    ctx,
    key,
    ttlMs,
    async (): Promise<readonly object[] | null> => {
      const rows = await read();
      return rows.length === 0 ? null : rows;
    },
    tags,
    negativeTtlMs,
  );
  return held ?? [];
}
