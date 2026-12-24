/**
 * What a store that SERIALIZES pages needs beside the store: an `IsrEntry` read back off bytes,
 * totally — anything else is a miss, never a cast — and a page's address as a name a disk keeps.
 */

import { isJsonObject } from '@ultimat3/core';
import type { IsrEntry } from './render-isr-store';

/** The longest key S3 keeps, and the longest `@ultimat3/storage` takes. */
export const MAX_DISK_KEY = 1_024;

/**
 * The longest name of ONE object this store writes; what is over goes on in a directory. A file
 * system keeps 255 bytes, a disk puts files of its own beside an object, and how long theirs are is
 * the disk's to know. Asked, 2026-12-24: the local disk refuses a name past 242 characters, and an
 * S3 gateway over a file system writes one of 228 to 255 once and refuses the second write, which is
 * how a page is marked stale. A disk that keeps less than 200 refuses the page: it is rendered for
 * each visitor, and logged (`render-isr-keep.ts`).
 */
const LONG_NAME = /.{200}(?=.)/g;
/** Ends a name that goes on. No base64url character, so no page's file is another's directory. */
const GOES_ON = '~/';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Any string as a key segment: a path carries `?`, `&`, `%` and `/`, which a disk may not keep. */
export const segment = (value: string): string =>
  encoder
    .encode(value)
    .toBase64({ alphabet: 'base64url', omitPadding: true })
    .replace(LONG_NAME, `$&${GOES_ON}`);

/** What `segment` was given; `undefined` for a name it never wrote, which may not end a listing. */
export function unsegment(name: string): string | undefined {
  try {
    const bytes = Uint8Array.fromBase64(name.replaceAll(GOES_ON, ''), { alphabet: 'base64url' });
    return decoder.decode(bytes);
  } catch {
    return undefined;
  }
}

/** The store's fence as a page was written under it: these entities, at this reading. */
export interface WrittenUnder {
  readonly entities: readonly string[];
  readonly reading: string;
}

/** What `text` says it was written `under`; `undefined` for a page that says nothing of it. */
export function writtenUnder(text: string): WrittenUnder | undefined {
  const value: unknown = JSON.parse(text);
  const under = isJsonObject(value) ? value['under'] : undefined;
  if (!isJsonObject(under)) return undefined;
  const { entities, reading } = under;
  if (!Array.isArray(entities) || typeof reading !== 'string') return undefined;
  return { entities: entities.filter((one) => typeof one === 'string'), reading };
}

/**
 * The stored text as an entry for `path`, or `undefined`. A shared store holds what another
 * release, another app or a hand wrote: an object whose `path` is not the key it sits under is
 * somebody else's page, and serving it would be #171 again.
 */
export function parseIsrEntry(text: string, path: string): IsrEntry | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isJsonObject(value)) return undefined;
  const { html, hash, generatedAt, ttlMs, stale, status } = value;
  if (value['path'] !== path || typeof html !== 'string' || typeof hash !== 'string') {
    return undefined;
  }
  if (typeof generatedAt !== 'number' || typeof stale !== 'boolean') return undefined;
  if (ttlMs !== null && typeof ttlMs !== 'number') return undefined;
  if (status !== undefined && typeof status !== 'number') return undefined;
  // `ttlMs` and `status` are screened again where they are read (`entryTtlMs`, `isRenderStatus`).
  return {
    path,
    html,
    hash,
    generatedAt,
    ttlMs,
    stale,
    ...(status === undefined ? {} : { status }),
  };
}
