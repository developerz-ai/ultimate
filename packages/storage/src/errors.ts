// The X_* codes owned by @ultimat3/storage. Every `fix` is an exact edit or command: a
// rejected upload must tell the caller which constraint fired and where that constraint is
// configured, or the caller retries the same bytes forever.

import {
  registerErrorCodes,
  renderFixLiteral,
  renderThrowable,
  UltimateError,
} from '@ultimat3/core';

/** Codes this package declares and owns. */
export const STORAGE_OWNED_ERROR_CODES = [
  'X_STORAGE_DISK_UNKNOWN',
  'X_STORAGE_NOT_FOUND',
  'X_STORAGE_PATH_UNSAFE',
  'X_STORAGE_TOO_LARGE',
  'X_STORAGE_TYPE_REJECTED',
  'X_STORAGE_CHECKSUM_MISMATCH',
  'X_STORAGE_URL_INVALID',
  'X_STORAGE_URL_EXPIRED',
  'X_STORAGE_URL_UNVERIFIABLE',
  'X_STORAGE_ORG_MISMATCH',
  'X_STORAGE_UPLOAD_FAILED',
  'X_STORAGE_DELETE_FAILED',
  'X_STORAGE_LIST_FAILED',
  'X_STORAGE_QUARANTINED',
  'X_STORAGE_NOT_PENDING',
  'X_STORAGE_KEY_CONFLICT',
  'X_STORAGE_PUT_FAILED',
  'X_STORAGE_READ_FAILED',
  'X_STORAGE_OBJECT_LOCKED',
  'X_STORAGE_KEY_UNSHARED',
  'X_STORAGE_ALREADY_PROMOTED',
  'X_STORAGE_RANGE_UNSATISFIABLE',
  'X_STORAGE_OBJECT_CHANGED',
  'X_STORAGE_UPLOAD_SIZE_UNDECLARED',
  'X_STORAGE_WRITE_OUTCOME_UNKNOWN',
  'X_STORAGE_MULTIPART_UNSUPPORTED',
  'X_STORAGE_UPLOAD_UNKNOWN',
  'X_STORAGE_PARTS_INVALID',
  'X_STORAGE_UPLOAD_INFECTED',
  'X_STORAGE_SCAN_UNAVAILABLE',
  'X_STORAGE_TARGET_UNSCANNED',
] as const;

/**
 * `X_NOT_IMPLEMENTED` is `@ultimat3/core`'s, and this package keeps no title for it — one code, one
 * owner, one title, or the two copies drift apart in silence. No shipped driver raises it any more
 * (`serverSideEncryption` is sent by s3 and refused as `X_INVARIANT` by local/memory, 2026-11); it
 * stays in the list because `StorageErrorCode` is public, and narrowing it is a break.
 * `X_IMAGE_UNSUPPORTED` / `X_IMAGE_DECODE_FAILED` are core's too and surface unwrapped (`image.ts`).
 * `X_ENV_MISSING` is core's for the same reason: an unset `STORAGE_SIGNING_SECRET` outside
 * development is a missing environment variable, not a storage concept needing its own code.
 */
export const STORAGE_BORROWED_ERROR_CODES = ['X_NOT_IMPLEMENTED', 'X_ENV_MISSING'] as const;

/** Every code storage can throw through `StorageError`: the owned ones plus the borrowed one. */
export const STORAGE_ERROR_CODES = [
  ...STORAGE_OWNED_ERROR_CODES,
  ...STORAGE_BORROWED_ERROR_CODES,
] as const;

export type StorageOwnedErrorCode = (typeof STORAGE_OWNED_ERROR_CODES)[number];
export type StorageErrorCode = (typeof STORAGE_ERROR_CODES)[number];

export const STORAGE_ERROR_TITLES: Readonly<Record<StorageOwnedErrorCode, string>> = {
  X_STORAGE_DISK_UNKNOWN: 'no disk with that name is configured',
  X_STORAGE_NOT_FOUND: 'no object at that key',
  X_STORAGE_PATH_UNSAFE: 'object key escapes its prefix',
  X_STORAGE_TOO_LARGE: 'payload exceeds the upload size limit',
  X_STORAGE_TYPE_REJECTED: 'content type is not allowed for this upload',
  X_STORAGE_CHECKSUM_MISMATCH: 'bytes do not match the declared checksum',
  X_STORAGE_URL_INVALID: 'signed URL does not match its signature',
  X_STORAGE_URL_EXPIRED: 'signed URL is past its expiry',
  X_STORAGE_URL_UNVERIFIABLE: 'no way to verify a signed URL for this disk',
  X_STORAGE_ORG_MISMATCH: 'object key belongs to another org',
  X_STORAGE_UPLOAD_FAILED: 'the signed upload was refused',
  X_STORAGE_DELETE_FAILED: 'the object could not be deleted',
  X_STORAGE_LIST_FAILED: 'the objects could not be listed',
  X_STORAGE_QUARANTINED: 'the object is still in quarantine',
  X_STORAGE_NOT_PENDING: 'the key is not a pending upload',
  X_STORAGE_KEY_CONFLICT: 'the key collides with another key on a local or memory disk',
  X_STORAGE_PUT_FAILED: 'the object could not be written',
  X_STORAGE_READ_FAILED: 'the object could not be read',
  X_STORAGE_OBJECT_LOCKED: 'the object is under retention or a legal hold',
  X_STORAGE_KEY_UNSHARED: 'object key is outside every tenant and every shared prefix',
  X_STORAGE_ALREADY_PROMOTED: 'the upload was already promoted onto its row',
  X_STORAGE_RANGE_UNSATISFIABLE: 'the requested byte range starts past the end of the object',
  X_STORAGE_OBJECT_CHANGED: 'the object changed while it was being promoted',
  X_STORAGE_UPLOAD_SIZE_UNDECLARED: 'an upload grant was asked for without the size of the file',
  X_STORAGE_WRITE_OUTCOME_UNKNOWN:
    'a write was sent and its answer lost, and the disk could not say whether it landed',
  X_STORAGE_MULTIPART_UNSUPPORTED: 'this disk cannot take an upload in parts',
  X_STORAGE_UPLOAD_UNKNOWN: 'no open multipart upload has that id',
  X_STORAGE_PARTS_INVALID: 'the parts named do not match the parts stored',
  X_STORAGE_UPLOAD_INFECTED: 'the upload scanner found malware in the file',
  X_STORAGE_SCAN_UNAVAILABLE: 'the upload scanner could not give a verdict',
  X_STORAGE_TARGET_UNSCANNED: 'a targeted upload grant would bypass the upload scanner',
};

// One unconditional call, so a second package claiming one of storage's codes throws
// X_ERROR_CODE_DUPLICATE instead of losing silently to whichever module imported first.
registerErrorCodes(
  Object.fromEntries(
    Object.entries(STORAGE_ERROR_TITLES).map(([code, title]) => [code, { title }]),
  ),
  { owner: 'framework' },
);

export interface StorageErrorInit {
  readonly code: StorageErrorCode;
  readonly cause: string;
  readonly fix: string;
  readonly meta?: Readonly<Record<string, unknown>> | undefined;
}

export class StorageError extends UltimateError {
  override readonly name = 'StorageError';

  constructor(init: StorageErrorInit) {
    super({
      code: init.code,
      cause: init.cause,
      fix: init.fix,
      meta: init.meta,
    });
  }
}

export function isStorageError(value: unknown): value is StorageError {
  return value instanceof StorageError;
}

export const diskUnknown = (name: string, configured: readonly string[]): StorageError =>
  new StorageError({
    code: 'X_STORAGE_DISK_UNKNOWN',
    cause: `no disk named "${name}" (configured: ${
      configured.length > 0 ? configured.join(', ') : 'none'
    })`,
    fix: `disk('${configured[0] ?? 'local'}')   // a configured disk — or declare "${name}" in defineStorage({ disks }) in app.config.ts`,
    meta: { name, configured },
  });

/**
 * The `fix` is the shipped API call, not a CLI invocation: `x storage ls` is not in the command
 * registry, so following it lands on `X_CLI_UNKNOWN_COMMAND` — an instruction that costs the
 * reader a round-trip and teaches them a command that does not exist.
 */
export const objectNotFound = (disk: string, key: string): StorageError =>
  new StorageError({
    code: 'X_STORAGE_NOT_FOUND',
    cause: `disk "${disk}" has no object at "${key}"`,
    fix: `disk('${disk}').list({ prefix: '${key.split('/').slice(0, -1).join('/')}' })`,
    meta: { disk, key },
  });

export const pathUnsafe = (key: string, reason: string): StorageError =>
  new StorageError({
    code: 'X_STORAGE_PATH_UNSAFE',
    cause: `key ${JSON.stringify(key)} ${reason}`,
    fix: 'scopedKey(orgId, ...parts)   // builds the key relative, with forward slashes and no ".."',
    meta: { key, reason },
  });

export const tooLarge = (key: string, bytes: number, maxBytes: number): StorageError =>
  new StorageError({
    code: 'X_STORAGE_TOO_LARGE',
    cause: `"${key}" is ${bytes}B, over the policy limit of ${maxBytes}B`,
    fix: `uploadPolicy({ maxBytes: ${bytes} })   // a higher limit in the upload policy — or compress the file first`,
    meta: { key, bytes, maxBytes },
  });

/**
 * The SERVER-side `put()` ceiling — a different fact from the policy limit `tooLarge` reports.
 * `put()` buffers, so a body past the ceiling is heap growth whose size the sender chooses: the
 * pod is OOM-killed and the caller sees a dropped connection instead of a refusal. Same CODE as
 * the policy limit, because it is the same answer to the same question (413, "too big"), and a
 * different `fix`, because raising `uploadPolicy` does not raise this one.
 *
 * `bytes` is what the disk had measured when it stopped, which for a stream is a floor rather
 * than the body's real length — the point of stopping is not reading the rest.
 */
export const putTooLarge = (
  disk: string,
  key: string,
  bytes: number,
  maxBytes: number,
): StorageError =>
  new StorageError({
    code: 'X_STORAGE_TOO_LARGE',
    cause: `"${key}" measured ${bytes}B against the ${disk} disk's put ceiling of ${maxBytes}B, and put() buffers the whole body`,
    fix:
      `grantUpload({ disk, orgId, request })   // send it direct instead of put() — or raise the ceiling: ` +
      (disk === 's3'
        ? `s3Driver({ bucket, maxPutBytes: ${bytes} })`
        : disk === 'memory'
          ? `memoryStorageDriver({ maxPutBytes: ${bytes} })`
          : `localDriver({ root, maxPutBytes: ${bytes} })`),
    meta: { disk, key, bytes, maxBytes },
  });

/**
 * The SERVER-side `get()` ceiling — `putTooLarge`'s twin. `get()` buffers the whole object, and an
 * object's size is not this process's to choose: a presigned PUT lands in the bucket unmeasured,
 * so a later `get()` of it was heap growth the uploader picked.
 */
export const getTooLarge = (
  disk: string,
  key: string,
  bytes: number,
  maxBytes: number,
): StorageError =>
  new StorageError({
    code: 'X_STORAGE_TOO_LARGE',
    cause: `"${key}" is ${bytes}B against the ${disk} disk's get ceiling of ${maxBytes}B, and get() buffers the whole object`,
    fix:
      `await disk.stream(${renderFixLiteral(key, "'<key>'")})   # unbuffered; or a window with get(key, { range }), or raise the ceiling: ` +
      (disk === 's3'
        ? `s3Driver({ bucket, maxGetBytes: ${bytes} })`
        : disk === 'memory'
          ? `memoryStorageDriver({ maxGetBytes: ${bytes} })`
          : `localDriver({ root, maxGetBytes: ${bytes} })`),
    meta: { disk, key, bytes, maxBytes },
  });

/**
 * The local disk stores an object as a FILE at its key, so a key cannot also be the directory of
 * another: `put('a')` then `put('a/b')`, or the reverse, or the same pair one tree over in the
 * sidecars (`a` and `a.json/b`). It surfaced as a bare `ENOTDIR` / `EISDIR`. S3 holds both —
 * this is the local disk's own limit, refused by name rather than hidden, and the memory disk
 * emulates it (`driver-memory-conflict.ts`) because a test's disk stands in for the dev disk.
 *
 * The `fix` lists what is in the way: the remedy is storing one of the two under another key, and
 * which one is only decidable by a reader who can see both.
 */
export const keyConflict = (disk: string, key: string, blocking: string): StorageError =>
  new StorageError({
    code: 'X_STORAGE_KEY_CONFLICT',
    cause: `the "${disk}" disk stores keys as POSIX paths (a local disk, or the memory disk standing in for one) and cannot store "${key}": "${blocking}" is already on it, and a POSIX path is a file or a directory, never both — so one key cannot be a path prefix of another here. Store one of the two under a different key; an s3 disk holds both`,
    // The REGISTERED name, never the driver kind: `disk('local')` on a disk registered as
    // `uploads` lists another disk, or answers X_STORAGE_DISK_UNKNOWN.
    fix: `disk(${renderFixLiteral(disk, "'local'")}).list({ prefix: ${renderFixLiteral(blocking, "'a/'")} })`,
    meta: { disk, key, blocking },
  });

/** The declared type is not on the allowlist at all. */
export const contentTypeNotAllowed = (
  key: string,
  declared: string,
  allowed: readonly string[],
): StorageError =>
  new StorageError({
    code: 'X_STORAGE_TYPE_REJECTED',
    cause: `"${key}" declares ${declared}, which is not in the policy allowlist (${allowed.join(', ')})`,
    fix: `uploadPolicy({ allowedContentTypes: [...allowed, ${renderFixLiteral(declared, "'<type>'")}] })   // or upload one of: ${allowed.join(', ')}`,
    meta: { key, declared, allowed },
  });

/** The bytes say one thing and the client said another — the bytes win. */
export const contentTypeMismatch = (key: string, declared: string, sniffed: string): StorageError =>
  new StorageError({
    code: 'X_STORAGE_TYPE_REJECTED',
    cause: `"${key}" declares ${declared} but its magic bytes are ${sniffed}`,
    fix: `validateUpload({ key, declaredContentType: ${renderFixLiteral(sniffed, "'<sniffed type>'")}, bytes }, policy)   // re-upload declaring what the bytes are — or upload a genuine ${declared} file`,
    meta: { key, declared, sniffed },
  });

/**
 * The bytes match NO rule at all, under a type a signature could have confirmed. Its own
 * constructor rather than `contentTypeMismatch` with a placeholder, because that error's `fix:`
 * offers the sniffed type as the one to re-declare and here there is no such type — the whole
 * finding is that nothing recognised these bytes. Same shipped code: what a client retries on is
 * unchanged.
 *
 * The `fix:` names the CALL and the key, never "upload a genuine file". There is exactly one
 * remedy — re-run the same validation over different bytes — and the reader's problem is which
 * bytes, so the line has to name the operation it is re-running and the object it is re-running it
 * for. `upload a genuine <type> file` restated the type the caller had already declared and gave a
 * CLI, an MCP tool or an agent nothing to do.
 */
export const contentTypeUnrecognised = (key: string, declared: string): StorageError =>
  new StorageError({
    code: 'X_STORAGE_TYPE_REJECTED',
    cause: `"${key}" declares ${declared}, and its first bytes match no known signature — every ${declared} carries one`,
    fix: `validateUpload({ key: ${renderFixLiteral(key, "'<key>'")}, declaredContentType: ${renderFixLiteral(declared, "'<type>'")}, bytes }, policy)   // re-sent with the bytes of a real ${declared}: the ones sent open with no ${declared} signature, so they are another format or truncated`,
    meta: { key, declared },
  });

/**
 * The XML twin of `contentTypeUnrecognised`: no signature names an XML type, so "matches no known
 * signature" would be false here. The finding is that the bytes are not UTF-8 text — UTF-16, a
 * legacy charset, a control byte — so the screen for script-carrying markup never saw what a
 * browser would decode. Same shipped code: what a client retries on is unchanged.
 */
export const xmlBodyUnreadable = (key: string, declared: string): StorageError =>
  new StorageError({
    code: 'X_STORAGE_TYPE_REJECTED',
    cause: `"${key}" declares ${declared}, and its bytes are not readable UTF-8 text, so they cannot be screened for the script a browser would run from them`,
    fix: `validateUpload({ key: ${renderFixLiteral(key, "'a/data.xml'")}, declaredContentType: ${renderFixLiteral(declared, "'application/xml'")}, bytes: new TextEncoder().encode(text) }, policy) — where text is the document decoded from its own charset (iconv -f UTF-16 -t UTF-8), with no byte-order mark and no control characters`,
    meta: { key, declared },
  });

export const checksumMismatch = (key: string, declared: string, actual: string): StorageError =>
  new StorageError({
    code: 'X_STORAGE_CHECKSUM_MISMATCH',
    cause: `"${key}" declared sha256 ${declared} but the bytes hash to ${actual}`,
    fix: 'checksum: sha256Base64(bytes)   // over the exact bytes you send — or omit checksum and let the driver hash',
    meta: { key, declared, actual },
  });

/**
 * A signed request that does not match what was signed — a tampered constraint, a URL outside
 * the mounted base, a method the grant never covered, a header the signature contradicts.
 * ONE code for all of them on purpose: telling a forger which half of the tuple they got wrong
 * is an oracle, and `meta.reason` is there for the server's own log.
 */
export const signedUrlRejected = (reason: string, detail: string): StorageError =>
  new StorageError({
    code: 'X_STORAGE_URL_INVALID',
    cause: `the signed request was rejected as ${reason}: ${detail}`,
    fix: 'grantUpload({ disk, orgId, request })   // mint a fresh one and send it unedited — every constraint is inside the signature',
    meta: { reason, detail },
  });

export const signedUrlExpired = (key: string, detail: string): StorageError =>
  new StorageError({
    code: 'X_STORAGE_URL_EXPIRED',
    cause: `the signed request for "${key}" ${detail}`,
    fix: 'grantUpload({ disk, orgId, request, expiresInMs })   // again — a longer expiresInMs widens the window the signature grants',
    meta: { key, detail },
  });

/**
 * A delete the provider REFUSED — a denied `s3:DeleteObject`, a throttle, an expired credential,
 * a read-only mount. Deleting an absent key stays idempotent and never reaches here; everything
 * else does, because the alternative shipped for a year: `.catch(() => undefined)` turned 200
 * denied deletes into 200 successes, and an erasure sweep reported data gone that was still there.
 *
 * The `fix` is the driver's, not this factory's: the executable command that reproduces the
 * refusal with the provider's own words differs per disk, and a generic one is a round trip.
 */
export const deleteFailed = (
  disk: string,
  key: string,
  error: unknown,
  fix: string,
): StorageError => {
  const reason = renderThrowable(error);
  return new StorageError({
    code: 'X_STORAGE_DELETE_FAILED',
    cause: `disk "${disk}" refused DELETE "${key}": ${reason}`,
    fix,
    meta: { disk, key, reason },
  });
};

/**
 * A write the disk REFUSED — `deleteFailed`'s twin for `put()` and `copy()`. The local disk's
 * `EACCES` / `ENOSPC` / `EROFS` left as a bare filesystem `Error`, and a provider's refused PUT as
 * a bare `S3Error`: no code, no fix, nothing for the http error map to render but an anonymous 500.
 * The `fix` is the driver's, for `deleteFailed`'s reason.
 */
export const putFailed = (disk: string, key: string, error: unknown, fix: string): StorageError => {
  const reason = renderThrowable(error);
  return new StorageError({
    code: 'X_STORAGE_PUT_FAILED',
    cause: `disk "${disk}" refused to write "${key}": ${reason}`,
    fix,
    meta: { disk, key, reason },
  });
};

/**
 * A read the disk REFUSED — `putFailed`'s read-side twin, for `get`, `stat`, `exists`, `stream` and
 * the read half of `copy`. A denied `s3:GetObject`, a throttle, `EACCES`, `EIO`. An object that is
 * simply absent is `objectNotFound`, never this: "not there" and "could not look" need opposite
 * answers from a caller. The `fix` is the driver's, for `deleteFailed`'s reason.
 */
export const readFailed = (
  disk: string,
  key: string,
  error: unknown,
  fix: string,
): StorageError => {
  const reason = renderThrowable(error);
  return new StorageError({
    code: 'X_STORAGE_READ_FAILED',
    cause: `disk "${disk}" refused to read "${key}": ${reason}`,
    fix,
    meta: { disk, key, reason },
  });
};

/**
 * A listing the disk REFUSED — a denied `s3:ListBucket`, a throttle, an expired credential, a root
 * this process cannot read. Exactly `deleteFailed`'s shape and for exactly its reason: an empty
 * page and an unreadable one are indistinguishable to a caller, and `sweepOrphans` walks `list()`,
 * so a swallowed refusal reports "no orphans" for a prefix nothing could see — the false-erasure
 * report the `delete()` fix already closed one call to the left.
 *
 * A root that does not exist yet is NOT this: a disk nobody has written to is honestly empty, and
 * both drivers answer it with an empty page.
 *
 * The `fix` is the driver's, for `deleteFailed`'s reason: the command that reproduces the refusal
 * with the disk's own words differs per driver, and a generic one costs a round trip.
 */
export const listFailed = (
  disk: string,
  prefix: string,
  error: unknown,
  fix: string,
): StorageError => {
  const reason = renderThrowable(error);
  return new StorageError({
    code: 'X_STORAGE_LIST_FAILED',
    cause: `disk "${disk}" refused to list "${prefix === '' ? '(the whole disk)' : prefix}": ${reason}`,
    fix,
    meta: { disk, prefix, reason },
  });
};

/** The key is well-formed and unforged, and still belongs to somebody else. */
export const orgMismatch = (key: string, orgId: string): StorageError =>
  new StorageError({
    code: 'X_STORAGE_ORG_MISMATCH',
    cause: `key "${key}" is not inside org "${orgId}"`,
    fix: `scopedKey(${renderFixLiteral(orgId, 'orgId')}, ...parts)   // and pass the ACTOR's org as orgId — never one read off the request`,
    meta: { key, orgId },
  });

/**
 * A served read of a key no tenant owns and no `defineStorage({ shared })` prefix covers. 404 for
 * the reason `orgMismatch` is: the refusal is decided from the key alone, before any disk is read,
 * so it says nothing about whether an object is there.
 */
export const keyUnshared = (disk: string, key: string): StorageError =>
  new StorageError({
    code: 'X_STORAGE_KEY_UNSHARED',
    cause: `key "${key}" on disk "${disk}" is outside every org/<id>/ prefix and every prefix defineStorage({ shared }) lists for "${disk}"`,
    // Never derived from the refused key: its own top segment is often the very data the refusal
    // protects (`db-export/`), and a fix line is pasted as written.
    fix: `scopedKey(orgId, ...parts)   # a tenant's object; for one EVERY reader may have, list a prefix you choose: defineStorage({ disks, shared: { ${disk}: ['brand/'] } })`,
    meta: { disk, key },
  });

/** The client half: the disk answered the presigned PUT with something other than 2xx. */
export const uploadFailed = (path: string, status: number, detail: string): StorageError =>
  new StorageError({
    code: 'X_STORAGE_UPLOAD_FAILED',
    cause: `PUT ${path} answered ${status}: ${detail === '' ? 'no body' : detail}`,
    fix: 'await uploadFile({ file, grant })   // again, for a fresh grant; a 4xx here is the constraint named in the body, not a transport fault',
    meta: { path, status, detail },
  });

/**
 * The local disk fell back to the shipped dev signing key outside development.
 *
 * That literal is published in this repo, so anyone holding it can mint a signed `PUT` for any
 * key — including another org's — with `maxBytes` and `contentType` of their choosing, and
 * `acceptSignedUpload` trusts the signed constraints over the app's `uploadPolicy`. A 200KB
 * avatar grant becomes an unlimited upload of any type. Refused at construction, not at the
 * first `signedUrl()`: a process that cannot sign safely must not finish booting.
 */
/**
 * Neither half of the verification seam was available: no `secret:` in the call, and a disk that
 * cannot verify what it signed. Its own condition rather than a signature failure, because the two
 * need opposite edits — a mismatch is a forged or stale URL and this is a route that was never
 * handed a way to check one, and reporting it as `X_STORAGE_URL_INVALID` sent an operator looking
 * for an attacker.
 */
export const signedUrlUnverifiable = (diskName: string): StorageError =>
  new StorageError({
    code: 'X_STORAGE_URL_UNVERIFIABLE',
    cause: `the "${diskName}" disk was asked to verify a signed URL with no secret in the call, and its driver implements no verifySigned()`,
    fix: 'await acceptSignedUpload({ ...input, secret })   // or a driver that signs its own URLs (localDriver) — a provider-signed disk (s3) verifies at the provider and never reaches this path',
    meta: { disk: diskName },
  });

export const signingSecretMissing = (environment: string, disk = 'local'): StorageError =>
  new StorageError({
    code: 'X_ENV_MISSING',
    // The environment names what `resolveEnvironment()` resolved, which may have come from
    // NODE_ENV — naming ULTIMATE_ENV here reported a variable the process never set.
    cause: `the ${disk} disk has no usable signing secret (no signingSecret option, and STORAGE_SIGNING_SECRET is unset, empty or the published development key) and the resolved environment is "${environment}", so it would sign URLs with the shipped development key`,
    fix: 'export STORAGE_SIGNING_SECRET="$(openssl rand -hex 32)"',
    meta: { key: 'STORAGE_SIGNING_SECRET', environment },
  });
