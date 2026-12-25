// Single responsibility: what a copy asks of its two keys, answered one way by every disk: the
// source at one revision (`ifMatch`), a destination that holds nothing (`ifAbsent`), and one key
// named twice, which S3 refuses and a file system overwrites with itself.

import type { CopyOptions, StorageObject } from './driver';
import { destinationTaken, objectChanged } from './errors-promote';

/** The source, held to the revision the caller judged. */
export function assertCopySource(
  source: Pick<StorageObject, 'key' | 'etag'>,
  options: CopyOptions | undefined,
): void {
  if (options?.ifMatch !== undefined && source.etag !== options.ifMatch) {
    throw objectChanged(source.key, options.ifMatch, source.etag);
  }
}

/** `copy(key, key)`: nothing moves, so the object is answered as it is, lock and instant included. */
export function copiedOntoItself(
  object: StorageObject,
  options: CopyOptions | undefined,
): StorageObject {
  assertCopySource(object, options);
  if (options?.ifAbsent === true) throw destinationTaken(object.key);
  return object;
}
