// Single responsibility: what the local disk KNOWS about one object — its bytes file, its sidecar,
// and the pending marker that says whether the two can be trusted as a pair. A write that died
// between its renames leaves a sidecar describing bytes that never landed; this is where that is
// read as "type unknown" instead of served as the truth.

import { renderFixShellArg, stringField } from '@ultimat3/core';
import type { StorageListEntry } from './driver';
import { objectAt, refusedRead } from './driver-local-object';
import { isNowhere } from './driver-local-remove';
import { lockOfSidecar, parseSidecar, recordedLock, type Sidecar } from './driver-local-sidecar';
import { pendingPathOf, sidecarPathOf } from './driver-local-write';
import { readFailed } from './errors';
import type { ObjectLock } from './object-lock';

/**
 * A file the disk keeps ABOUT the object at `key`, or `undefined` where there is none. A refusal is
 * thrown: read as "none", a lock out of reach was no lock, and `delete()` took the bytes it held.
 */
const recordAt = (root: string, key: string, relative: string): Promise<string | undefined> =>
  Bun.file(`${root}/${relative}`)
    .text()
    .catch((error: unknown) =>
      // A directory in its place is another key's: `a.json/b` keeps its own record under `a`'s path.
      isNowhere(error) || stringField(error, 'code') === 'EISDIR'
        ? undefined
        : refusedRead(root, key, 'local', relative)(error),
    );

const jsonOf = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** The sidecar as recorded, for a reader. One that does not parse describes nothing. */
async function readSidecar(root: string, key: string): Promise<Sidecar | undefined> {
  const text = await recordAt(root, key, sidecarPathOf(key));
  return text === undefined ? undefined : parseSidecar(jsonOf(text));
}

/**
 * The lock on record, whole even while the pair is in doubt: a torn write never unlocks an object.
 * A sidecar nobody can parse may hold one, so it refuses as one nobody can read does.
 */
export async function readLock(root: string, key: string): Promise<ObjectLock> {
  const text = await recordAt(root, key, sidecarPathOf(key));
  if (text === undefined) return lockOfSidecar(undefined);
  const lock = recordedLock(jsonOf(text));
  if (lock !== undefined) return lock;
  const at = renderFixShellArg(`${root}/${sidecarPathOf(key)}`, '<the sidecar>');
  throw readFailed(
    'local',
    key,
    'its sidecar does not parse, and may hold a lock',
    `cat ${at}   # put the file back from a copy, or remove it where the object was never locked`,
  );
}

/** The etag a write in flight — or one that died — announced before it moved anything. */
const pendingEtag = async (root: string, key: string): Promise<string | undefined> =>
  (await recordAt(root, key, pendingPathOf(key)))?.trim();

/**
 * The whole object, buffered — `get()`'s one read. `disk` is the name `defineStorage` registered,
 * because a not-found `fix:` is `disk('<it>').list(…)`; `local` only for a driver nobody named.
 */
export async function readObjectBytes(
  root: string,
  key: string,
  disk = 'local',
): Promise<Uint8Array> {
  return Bun.file(`${root}/${key}`)
    .arrayBuffer()
    .then((buffer) => new Uint8Array(buffer), refusedRead(root, key, disk));
}

/** `readObjectBytes` for the inclusive window `[first, last]` — `Bun.file().slice()`, one read. */
export async function readObjectRange(
  root: string,
  key: string,
  disk: string,
  [first, last]: readonly [number, number],
): Promise<Uint8Array> {
  return Bun.file(`${root}/${key}`)
    .slice(first, last + 1)
    .arrayBuffer()
    .then((buffer) => new Uint8Array(buffer), refusedRead(root, key, disk));
}

/** `etagOf`, streamed: a copy or a `stat()` must settle a doubt without buffering the object. */
export async function etagOfFile(root: string, key: string, disk = 'local'): Promise<string> {
  const hasher = new Bun.CryptoHasher('sha256');
  try {
    for await (const chunk of Bun.file(`${root}/${key}`).stream()) hasher.update(chunk);
  } catch (error) {
    return refusedRead(root, key, disk)(error);
  }
  return hasher.digest('hex').slice(0, 32);
}

/**
 * One object's facts, or `undefined` when there are no bytes at the key — the bytes file is what
 * makes an object exist, so a sidecar alone (a fresh write that died early) is nothing at all.
 *
 * The sidecar is TRUSTED unless the pending marker names its etag: that is the one state in which
 * the sidecar is the new write's and the bytes may still be the old object's. Then, and for an
 * object with no sidecar, the answer depends on `trueEtag`:
 * - absent (a listing, which never reads bytes): no content type, `etag: ''` — "cannot know";
 * - given: the bytes decide. A match keeps the sidecar; a mismatch drops every field it claimed
 *   and reports the bytes' own etag.
 *
 * No path here answers a type or an etag the bytes were not checked against while in doubt.
 */
export async function headObject(
  root: string,
  key: string,
  trueEtag?: () => string | Promise<string>,
): Promise<StorageListEntry | undefined> {
  const stats = await objectAt(root, key);
  if (stats === undefined) return undefined;
  const recorded = await readSidecar(root, key);
  const inDoubt = recorded !== undefined && (await pendingEtag(root, key)) === recorded.etag;
  let sidecar = recorded;
  let etag = recorded?.etag ?? '';
  if (recorded === undefined || inDoubt) {
    etag = trueEtag === undefined ? '' : await trueEtag();
    if (recorded?.etag !== etag) sidecar = undefined;
  }
  return {
    key,
    size: stats.size,
    etag,
    // The recorded instant when the sidecar is trusted, the file's mtime otherwise: one source per
    // object, and the one `put()`/`copy()` returned — on the disk's injected clock.
    lastModified: new Date(sidecar?.lastModified ?? stats.mtimeMs),
    // `''` is an older write's, of a browser's file of no known type: it says nothing here either.
    ...(sidecar?.contentType ? { contentType: sidecar.contentType } : {}),
    ...(sidecar?.cacheControl === undefined ? {} : { cacheControl: sidecar.cacheControl }),
    ...(sidecar?.metadata === undefined ? {} : { metadata: sidecar.metadata }),
  };
}
