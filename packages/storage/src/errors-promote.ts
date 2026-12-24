// The refusals of the pending → attached move (`promoteAttachment`): a key that is not a pending
// upload, one an earlier call already moved, and one that changed while it was moved. A scanner's
// refusals are `errors-scan.ts`'s.
// Their codes are registered with the rest of the package's in `errors.ts`.

import { renderFixLiteral } from '@ultimat3/core';
import { StorageError } from './errors';

/**
 * A key inside the org and outside its `pending/` prefix — most often another row's attached key
 * a client sent back. Promotion copies then deletes, so accepting it moved the victim's file onto
 * this row and removed it from theirs.
 */
export const notPending = (key: string, orgId: string): StorageError =>
  new StorageError({
    code: 'X_STORAGE_NOT_PENDING',
    cause: `"${key}" is not under org "${orgId}"'s pending/ prefix, so it is not an upload waiting for a row — it may already belong to one`,
    fix: 'promoteAttachment({ disk, key: pendingKey(orgId, name), orgId, target })   // promote the key grantUpload returned with no target',
    meta: { key, orgId },
  });

/**
 * The pending key is gone and the attached one is there: an earlier call moved these bytes. Never
 * answered as a success — only the call that moved them may hand them back, because a caller's
 * cleanup of its own failed write deletes whatever key it was handed, and this one is a row's.
 */
export const alreadyPromoted = (key: string, attachedKey: string, orgId: string): StorageError =>
  new StorageError({
    code: 'X_STORAGE_ALREADY_PROMOTED',
    cause: `"${key}" was already promoted to "${attachedKey}" by an earlier call (a retried or doubled confirm), so this call moved nothing`,
    fix: `await disk.stat('${attachedKey}') answers the moved object: answer the row that references that key if one exists, write it with that key if none does, and never delete the key on a failure of your own`,
    meta: { key, attachedKey, orgId },
  });

/**
 * The object is no longer the revision that was judged. A presigned PUT stays valid until it
 * expires, so an uploader can overwrite between the sniff and the copy, and what would land on the
 * row's key is bytes nothing looked at.
 */
export const objectChanged = (key: string, expected: string, actual: string): StorageError =>
  new StorageError({
    code: 'X_STORAGE_OBJECT_CHANGED',
    cause: `"${key}" changed while it was being promoted: it was judged at ${expected} and is now ${actual}`,
    fix: `promoteAttachment({ disk, key: ${renderFixLiteral(key, "'<pending key>'")}, orgId, target, policy }) once the upload has finished: it reads the object again`,
    meta: { key, expected, actual },
  });

/**
 * The row's key holds another file, attached after this upload began: two uploads under one name,
 * which only an app that names them itself can have. Confirming again answers the same. "Began",
 * because that is all the dates prove: AWS dates an upload in parts by its start.
 */
export const attachedByAnother = (key: string, attachedKey: string): StorageError =>
  new StorageError({
    code: 'X_STORAGE_OBJECT_CHANGED',
    cause: `"${attachedKey}" was given another file after the upload of "${key}" began, or in the same second, so this upload was not attached: neither file was touched`,
    fix: 'grantUpload({ disk, orgId, request, policy })   # a name of its own for every upload; send the file again under it, and confirm that key',
    meta: { key, attachedKey },
  });

/** `copy(…, { ifAbsent: true })` onto a key that holds an object, or that another write just took. */
export const destinationTaken = (key: string): StorageError =>
  new StorageError({
    code: 'X_STORAGE_OBJECT_CHANGED',
    cause: `"${key}" already holds an object, and the copy asked for a key that holds none`,
    fix: `await disk.stat(${renderFixLiteral(key, "'<key>'")})   # the object there now; copy without ifAbsent to replace it`,
    meta: { key },
  });
