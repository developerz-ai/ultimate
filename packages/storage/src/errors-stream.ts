// The refusals of the streaming calls and of a size a grant was not told. Registered with the rest
// of the package's codes in `errors.ts`; each `fix:` names the call that goes next, because these
// calls have their own option where `put()`'s refusal names the disk's ceiling.

import { describeValue, renderFixLiteral, renderThrowable } from '@ultimat3/core';
import { StorageError } from './errors';

const keyArg = (key: string): string => renderFixLiteral(key, "'<key>'");

/** A `putStream` body past the call's own `maxBytes`. Counted, so `bytes` is how far it had got. */
export const streamTooLarge = (
  disk: string,
  key: string,
  bytes: number,
  maxBytes: number,
): StorageError =>
  new StorageError({
    code: 'X_STORAGE_TOO_LARGE',
    cause: `the stream for "${key}" passed its maxBytes of ${maxBytes}B at ${bytes}B on the ${disk} disk, so the write was abandoned and nothing was stored`,
    fix: `await disk.putStream(${keyArg(key)}, stream, { maxBytes: ${bytes * 2} })   # a higher maxBytes on the call, if a body this large is meant`,
    meta: { disk, key, bytes, maxBytes },
  });

/**
 * A streamed read pinned to a revision the key no longer holds: written between the `stat()` whose
 * etag, size and type a response was built on and the read of its bytes. Same code as a promotion
 * that met another revision, for the same reason.
 */
export const revisionChanged = (disk: string, key: string, expected: string): StorageError =>
  new StorageError({
    code: 'X_STORAGE_OBJECT_CHANGED',
    cause: `"${key}" on the ${disk} disk was overwritten after it was described as ${expected}, so its bytes are another revision's and were not served`,
    fix: `const object = await disk.stat(${keyArg(key)}); await disk.stream(${keyArg(key)}, { etag: object.etag })   # describe it again, then read that revision`,
    meta: { disk, key, expected },
  });

/** `rangeUnsatisfiable` for a call that holds no size: the next step is learning it. */
export const streamRangeUnsatisfiable = (
  disk: string,
  key: string,
  range: readonly [number, number],
  size: number,
): StorageError =>
  new StorageError({
    code: 'X_STORAGE_RANGE_UNSATISFIABLE',
    cause: `streamRange() asked "${key}" for bytes ${range[0]}-${range[1]}, and the object on the ${disk} disk is ${size}B, so its first byte is past the end`,
    fix: `const { size } = await disk.stat(${keyArg(key)})   # the object's size now; any first byte below it is a window`,
    meta: { disk, key, first: range[0], last: range[1], size },
  });

/**
 * A grant with nothing to bind. A presign has one way to hold a size, the exact `Content-Length`
 * inside the signature, so "any size up to the policy" is a URL that bounds nothing.
 */
export const uploadSizeUndeclared = (key: string, size: unknown): StorageError =>
  new StorageError({
    code: 'X_STORAGE_UPLOAD_SIZE_UNDECLARED',
    cause: `the upload for "${key}" declared its size as ${describeValue(size)}, not a whole byte count of at least 1, so the URL could not bind one`,
    fix: 'grantUpload({ disk, orgId, request: { filename, contentType, size: file.size } })',
    meta: { key },
  });

/**
 * A write that got no answer, and nothing could settle what it did. Never `putFailed`: that says the
 * key is as it was, and the object may be the one sent. `X_DB_COMMIT_UNKNOWN`'s idea. `sent` is what
 * the caller compares a later `stat()` with, before it writes again over what may be a newer object.
 */
export const writeOutcomeUnknown = (
  disk: string,
  key: string,
  lost: unknown,
  sent: { readonly size: number; readonly etag: string | undefined },
): StorageError => {
  const reason = renderThrowable(lost);
  const landed =
    sent.etag === undefined
      ? 'An object of meta.sentSize there may be it: its etag cannot be known, so compare the bytes'
      : 'meta.sentSize and meta.sentEtag there: it landed';
  return new StorageError({
    code: 'X_STORAGE_WRITE_OUTCOME_UNKNOWN',
    cause: `the write of "${key}" on the ${disk} disk got no answer (${reason}), and what is at the key now does not say whether it landed`,
    fix: `await disk.stat(${keyArg(key)})   # ${landed}. Nothing there, or your older object: write it again. Anything else is a newer write, leave it`,
    meta: {
      disk,
      key,
      reason,
      sentSize: sent.size,
      ...(sent.etag === undefined ? {} : { sentEtag: sent.etag }),
    },
  });
};
