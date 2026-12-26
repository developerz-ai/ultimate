// Single responsibility: the local disk's ONE question, "is there an object at this key?", and what
// tells a path that is not there from one the OS refused. Asked with `stat()` and never `exists()`,
// which answers `false` for a refusal too: an object nobody may read was reported as never written.

import { renderFixShellArg, stringField } from '@ultimat3/core';
import { isNowhere } from './driver-local-remove';
import { isStorageError, objectNotFound, readFailed } from './errors';

/** What `stat()` says of the bytes file. */
type ObjectStats = Awaited<ReturnType<ReturnType<typeof Bun.file>['stat']>>;

/**
 * A read the OS refused, coded: `EACCES`, `EIO`. A file that is simply gone — deleted between the
 * look and the read, or a directory by now, for `a/b` where `a` was — is "not found", as it would
 * have been one call earlier. `at` is the file the read was of, where that is not the object's own.
 */
export const refusedRead =
  (root: string, key: string, disk: string, at = key) =>
  (error: unknown): never => {
    if (isStorageError(error)) throw error;
    throw isNowhere(error) || (at === key && stringField(error, 'code') === 'EISDIR')
      ? objectNotFound(disk, key)
      : readFailed(
          'local',
          key,
          error,
          `ls -l ${renderFixShellArg(`${root}/${at}`, '<the object file>')}`,
        );
  };

/** The object's file at `key`, or `undefined` where there is none; `X_STORAGE_READ_FAILED` where nobody can say. */
export async function objectAt(root: string, key: string): Promise<ObjectStats | undefined> {
  const stats = await Bun.file(`${root}/${key}`)
    .stat()
    .catch((error: unknown) =>
      isNowhere(error) ? undefined : refusedRead(root, key, 'local')(error),
    );
  return stats?.isFile() ? stats : undefined;
}

/** `objectAt` for a call that has nothing to answer without one. */
export async function requireObject(root: string, key: string, disk: string): Promise<ObjectStats> {
  const stats = await objectAt(root, key);
  if (stats === undefined) throw objectNotFound(disk, key);
  return stats;
}
