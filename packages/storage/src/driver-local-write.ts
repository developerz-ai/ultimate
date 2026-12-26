// Single responsibility: how the local disk WRITES one object — the bytes, the sidecar and a
// pending marker, staged under `.meta/.tmp/` and renamed into place in the one order whose every
// crash point reads as absent, whole or untyped; refused by code when the disk says no.

// why: Bun has no `rename` and no `mkdir` — `Bun.write` creates parents and replaces in place,
// which is exactly the non-atomic write this file exists to stop. Delete both the day Bun ships them.
import { mkdir, rename } from 'node:fs/promises';
import { assert, renderFixShellArg, stringField } from '@ultimat3/core';
import type { PutOptions } from './driver';
import { objectAt } from './driver-local-object';
import type { Sidecar } from './driver-local-sidecar';
import { isStorageError, keyConflict, putFailed } from './errors';
import { destinationTaken } from './errors-promote';
import { META_DIR } from './path';

/**
 * A file under one root (or a byte array in a Map) is not encrypted at rest by the disk, and
 * recording the request would answer a security review with a field the disk never honoured — so
 * the option is refused as every other put option a disk cannot take is (`assertPutOptions`,
 * `X_INVARIANT`), on the local AND the memory disk. The s3 disk sends it
 * (`x-amz-server-side-encryption`, `driver-s3-sse.ts`).
 */
export function refuseUnsupportedPut(driver: string, putOptions?: PutOptions): void {
  assert(
    putOptions?.serverSideEncryption === undefined,
    `put() on the ${driver} disk was given serverSideEncryption, and this disk stores plain bytes — it cannot encrypt one object at rest`,
    `put(key, body) without serverSideEncryption on the ${driver} disk — or put to an s3Driver({ bucket }) disk, which sends it as x-amz-server-side-encryption; encrypt the volume itself (LUKS/FileVault) for a local root`,
  );
}

/** Inside `.meta/`, so the listing's one filter already keeps a staged file out of the keys. */
export const STAGING_DIR = `${META_DIR}/.tmp`;

export const sidecarPathOf = (key: string): string => `${META_DIR}/${key}.json`;
/** Beside the sidecar, and never one itself: a sidecar's name ends in `.json`. */
export const pendingPathOf = (key: string): string => `${META_DIR}/${key}.json.pending`;

const codeOf = (error: unknown): string | undefined => stringField(error, 'code');
/** `mkdir -p` through a file, a rename onto a directory, a write under a file. */
const isPathConflict = (error: unknown): boolean =>
  ['ENOTDIR', 'EEXIST', 'EISDIR', 'ENOTEMPTY'].includes(codeOf(error) ?? '');
const isAbsent = (error: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes(codeOf(error) ?? '');

/** The object KEY a path inside the root stands for — a sidecar's path names its object. */
const keyAt = (relative: string): string =>
  relative.startsWith(`${META_DIR}/`)
    ? relative.slice(META_DIR.length + 1).replace(/\.json(\.pending)?$/, '')
    : relative;

/** The first ancestor of `relative` that is a FILE: the stored object standing where a directory must be. */
async function fileInTheWay(root: string, relative: string): Promise<string | undefined> {
  const segments = relative.split('/').slice(0, -1);
  for (let depth = 1; depth <= segments.length; depth += 1) {
    const ancestor = segments.slice(0, depth).join('/');
    if ((await objectAt(root, ancestor)) !== undefined) return keyAt(ancestor);
  }
  // Nothing INSIDE the root is in the way: the root itself is the problem, and that is the
  // disk refusing the write, not two keys colliding.
  return undefined;
}

/**
 * Make `relative` writable as a FILE, or refuse. Runs for both of an object's paths BEFORE either
 * is touched: the sidecar tree collides where the object tree does not (`a` and `a.json/b`), and a
 * put() that wrote its bytes and then failed on its sidecar left an object nobody had recorded.
 */
async function claim(write: ObjectWrite, relative: string): Promise<void> {
  const { root, key } = write;
  const target = `${root}/${relative}`;
  try {
    await mkdir(target.slice(0, target.lastIndexOf('/')), { recursive: true });
  } catch (error) {
    const blocking = isPathConflict(error) ? await fileInTheWay(root, relative) : undefined;
    throw blocking === undefined ? error : keyConflict(write.disk, key, blocking);
  }
  let directory = false;
  try {
    directory = (await Bun.file(target).stat()).isDirectory();
  } catch (error) {
    if (!isAbsent(error)) throw error;
  }
  // The keys in the way live UNDER this path: `<key>/…`, or `<key>.json/…` in the sidecar tree.
  const beneath = relative.startsWith(`${META_DIR}/`)
    ? relative.slice(META_DIR.length + 1)
    : relative;
  if (directory) throw keyConflict(write.disk, key, `${beneath}/`);
}

const discard = async (path: string): Promise<void> => {
  await Bun.file(path)
    .delete()
    .catch(() => undefined);
};

export interface ObjectWrite {
  readonly root: string;
  readonly key: string;
  /** The name the disk was REGISTERED under — what a refusal's `disk('…')` call must name. */
  readonly disk: string;
  /**
   * A `BunFile` is a `Blob`: a copy hands the source file over and no byte crosses the heap. A
   * `stagedAt` is a file `putStream` already wrote under `STAGING_DIR`, renamed rather than copied.
   */
  readonly body: Uint8Array | Blob | { readonly stagedAt: string };
  /** `etag` MUST be the body's own: it is what the pending marker announces. */
  readonly sidecar: Sidecar;
  /** A copy that may not replace. Asked once the bytes are staged, so no transfer widens the gap. */
  readonly ifAbsent?: boolean | undefined;
}

/** The four mutations a commit makes, in order — the seam a crash test dies at. */
export interface WriteSteps {
  rename(from: string, to: string): Promise<void>;
  unlink(path: string): Promise<void>;
}

const REAL_STEPS: WriteSteps = {
  rename: (from, to) => rename(from, to),
  unlink: async (path) => {
    await Bun.file(path).delete();
  },
};

/**
 * Stage three files, then four steps: (1) rename the pending MARKER, which holds the new etag;
 * (2) rename the sidecar; (3) rename the bytes; (4) remove the marker. Each rename replaces a
 * directory entry whole, so no reader ever opens half a file.
 *
 * The order is chosen by what a crash leaves (`driver-local-crash.test.ts` dies at every step):
 * - before (3), a FRESH key has no bytes file and so no object — absent, never half-present;
 * - before (2), an overwrite still has the previous sidecar over the previous bytes — whole;
 * - between (2) and (3), the new sidecar sits over the OLD bytes, and the marker naming that
 *   sidecar's etag is what tells `headObject` not to believe it;
 * - between (3) and (4) the pair is whole and still marked, so a read re-checks it and a listing
 *   reports it untyped until the next put.
 * Bytes-first has no such table: its torn overwrite is new bytes under the old type, undetectable.
 */
async function commit(write: ObjectWrite, steps: WriteSteps): Promise<void> {
  const sidecarPath = sidecarPathOf(write.key);
  const pendingPath = pendingPathOf(write.key);
  await claim(write, write.key);
  await claim(write, sidecarPath);
  await claim(write, pendingPath);
  const staged = `${write.root}/${STAGING_DIR}/${crypto.randomUUID()}`;
  // A second writer can make the colliding key between `claim` and the rename; only a RENAME's
  // refusal is that, never a failed staging write.
  const settle = async (suffix: string, relative: string): Promise<void> => {
    await steps.rename(`${staged}.${suffix}`, `${write.root}/${relative}`).catch((error) => {
      throw isPathConflict(error) ? keyConflict(write.disk, write.key, write.key) : error;
    });
  };
  try {
    if (write.body instanceof Uint8Array || write.body instanceof Blob) {
      await Bun.write(`${staged}.object`, write.body);
    } else {
      await rename(write.body.stagedAt, `${staged}.object`);
    }
    await Bun.write(`${staged}.sidecar`, JSON.stringify(write.sidecar));
    await Bun.write(`${staged}.pending`, write.sidecar.etag);
    if (write.ifAbsent === true && (await objectAt(write.root, write.key)) !== undefined) {
      throw destinationTaken(write.key);
    }
    await settle('pending', pendingPath);
    await settle('sidecar', sidecarPath);
    await settle('object', write.key);
  } catch (error) {
    for (const suffix of ['object', 'sidecar', 'pending']) await discard(`${staged}.${suffix}`);
    throw error;
  }
  // The object is COMMITTED: all three renames landed. A marker that will not clear is not a
  // failed put — reporting one told the caller to retry a write every reader can already see.
  // What it leaves is exactly the crash-at-step-4 state, which `headObject` re-checks.
  await steps.unlink(`${write.root}/${pendingPath}`).catch(() => undefined);
}

/**
 * The local write, coded. Whatever the filesystem refuses with — `EACCES`, `ENOSPC`, `EROFS`, a
 * root that is a file — leaves here as `X_STORAGE_PUT_FAILED` carrying the errno, where it used to
 * be the bare `Error` out of `Bun.write`. A refusal this package already named passes through.
 */
export async function commitObject(
  write: ObjectWrite,
  steps: WriteSteps = REAL_STEPS,
): Promise<void> {
  try {
    await commit(write, steps);
  } catch (error) {
    if (isStorageError(error)) throw error;
    const at = renderFixShellArg(write.root, '<the disk root>');
    throw putFailed(write.disk, write.key, error, `ls -ld ${at} && df -h ${at}`);
  }
}

/** Runs `task` after every earlier task queued under the same key has settled. */
export type KeyedQueue = <T>(key: string, task: () => Promise<T>) => Promise<T>;

/**
 * `task` holding BOTH keys' turns — what a copy needs: the measured source must be the source it
 * then reads, and the destination must be its alone. Taken in key order, so two crossing copies
 * (`a → b`, `b → a`) never each hold the turn the other waits on; one key is taken once, since a
 * queue's second turn on a key it already holds would wait on itself.
 */
export const inTurnOfBoth = <T>(
  queue: KeyedQueue,
  one: string,
  other: string,
  task: () => Promise<T>,
): Promise<T> => {
  if (one === other) return queue(one, task);
  const [first, second] = one < other ? [one, other] : [other, one];
  return queue(first, () => queue(second, task));
};

/**
 * One writer — or one reader — per key at a time, inside this process. An object is two files, so
 * two unserialised `put()`s of one key interleaved their four writes and left one's bytes under the
 * other's etag; a `get()` between a writer's two renames read the same mismatch.
 */
export function keyedQueue(): KeyedQueue {
  const tails = new Map<string, Promise<unknown>>();
  return async <T>(key: string, task: () => Promise<T>): Promise<T> => {
    const result = (tails.get(key) ?? Promise.resolve()).then(task, task);
    const tail = result.catch(() => undefined);
    tails.set(key, tail);
    try {
      return await result;
    } finally {
      // Only the LAST task clears the entry, or a Map of every key ever written is a leak.
      if (tails.get(key) === tail) tails.delete(key);
    }
  };
}
