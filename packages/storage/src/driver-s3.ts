// Single responsibility: the production disk over Bun's native S3 client. One driver covers AWS,
// Cloudflare R2 and any S3-compatible gateway — the difference is `endpoint`, `region` and
// `forcePathStyle`, nothing else.
//
// The client is built lazily on first use so importing this module never opens a socket, and
// credentials arrive as env var NAMES: a literal key in app.config.ts is a key in git.

import {
  type Clock,
  finiteCount,
  isUltimateError,
  type Page,
  pageOf,
  renderFixShellArg,
  systemClock,
} from '@ultimat3/core';
import { copiedOntoItself } from './copy-condition';
import {
  assertListOptions,
  assertPutOptions,
  type CopyOptions,
  contentTypeOf,
  type ListOptions,
  type PutOptions,
  resolveListLimit,
  type SignedUrlOptions,
  type StorageBody,
  type StorageDriver,
  type StorageListEntry,
  type StorageObject,
  type StorageRead,
  type StreamOptions,
  sha256Base64,
  toBytes,
} from './driver';
import { isAbsentObject } from './driver-s3-absent';
import { buildClient, dated, type S3ClientLike, type S3ListResultLike } from './driver-s3-client';
import { copyS3 } from './driver-s3-copy-parts';
import { needsSignedPut, readObjectLock, signedPut } from './driver-s3-lock';
import { s3Multipart } from './driver-s3-multipart-session';
import { s3SignedUrl } from './driver-s3-presign';
import { putS3Stream } from './driver-s3-put-stream';
import { readS3Range } from './driver-s3-range';
import { regionMismatch } from './driver-s3-region';
import { bunTypeOf, settleLostPut } from './driver-s3-settle';
import type { S3FetchLike, S3Refusal } from './driver-s3-signed';
import { headS3Object, readS3Object, streamS3Body } from './driver-s3-stream';
import {
  checksumMismatch,
  deleteFailed,
  getTooLarge,
  isStorageError,
  listFailed,
  objectNotFound,
  putFailed,
  readFailed,
} from './errors';
import { objectChanged } from './errors-promote';
import { revisionChanged } from './errors-stream';
import { assertObjectLockOptions, type ObjectLock } from './object-lock';
import { assertSafeKey } from './path';
import { assertPutStream, type PutStreamOptions } from './put-stream';
import {
  assertGetOptions,
  assertStreamRange,
  type ByteRange,
  type GetOptions,
  streamedRange,
} from './range';
import { DEFAULT_MAX_UPLOAD_BYTES } from './upload';

const DRIVER_NAME = 's3';

export interface S3DriverOptions {
  readonly bucket: string;
  /**
   * The region requests are signed for. Without a configured region, both transports infer it
   * from legacy AWS hosts such as `s3-eu-west-2.amazonaws.com`. Other endpoints such as R2 use
   * their usual defaults; a gateway that expects another region reports `X_CONFIG_INVALID`.
   */
  readonly region?: string | undefined;
  /** A self-hosted gateway: `http://localhost:9000`. R2: `https://<account>.r2.cloudflarestorage.com`. */
  readonly endpoint?: string | undefined;
  /** A gateway addressed by host and port needs `true`; AWS and R2 do not. */
  readonly forcePathStyle?: boolean | undefined;
  /** Env var NAME holding the key id. Default `S3_ACCESS_KEY_ID`. */
  readonly accessKeyIdEnv?: string | undefined;
  /** Env var NAME holding the secret. Default `S3_SECRET_ACCESS_KEY`. */
  readonly secretAccessKeyEnv?: string | undefined;
  readonly sessionTokenEnv?: string | undefined;
  /** Injected in tests; production reads `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  /**
   * Injected in tests; production constructs `Bun.S3Client`. One of your own answers `stat()` and
   * every unpinned read itself, so a fake needs no `fetch` beside it.
   */
  readonly client?: S3ClientLike | undefined;
  /**
   * Injected in tests; production uses the global `fetch`. Carries the SIGNED requests the Bun
   * client has no option for — a `put()` with `metadata`, `cacheControl`, `retention` or
   * `legalHold`, `retentionOf()`, every `stat()` and every body read — signed by core's
   * `signAwsRequest` against the same endpoint, region and credentials.
   */
  readonly fetch?: S3FetchLike | undefined;
  /** Signs the signed requests and screens a `retainUntil`. Default `systemClock`. */
  readonly clock?: Clock | undefined;
  /**
   * Ceiling on ONE server-side `put()`, because `put()` buffers the whole body. Defaults to the
   * upload policy's ceiling — the same number for the same fact. Raise it for a disk that really
   * does write large objects from the server; a user upload belongs on `grantUpload` instead,
   * and S3's single-PUT limit is 5GB regardless of what this says.
   */
  readonly maxPutBytes?: number | undefined;
  /**
   * Ceiling on ONE `get()`, because `get()` buffers the whole object — and a URL signed with no
   * `contentLength` bounds nothing it stored. Defaults to `maxPutBytes`; an object past it is read
   * with `stream()`.
   */
  readonly maxGetBytes?: number | undefined;
}

export function s3Driver(options: S3DriverOptions): StorageDriver {
  // `=== undefined`, never `??`: `??` coalesces on `null` too, so an explicitly blanked key in a
  // decoded JSON config took the default instead of the refusal `finiteCount` is here to raise.
  const maxPutBytes = finiteCount(
    'the s3 driver',
    'maxPutBytes',
    options.maxPutBytes === undefined ? DEFAULT_MAX_UPLOAD_BYTES : options.maxPutBytes,
    1,
  );
  const maxGetBytes = finiteCount(
    'the s3 driver',
    'maxGetBytes',
    options.maxGetBytes === undefined ? maxPutBytes : options.maxGetBytes,
    1,
  );
  // The key `defineStorage` registered this disk under: a not-found `fix:` is `disk('<it>')…`,
  // and the driver kind there is `X_STORAGE_DISK_UNKNOWN` on any app that named its disk.
  let diskName = DRIVER_NAME;
  const clock = options.clock ?? systemClock;
  let client: S3ClientLike | undefined;
  const conn = (): S3ClientLike => {
    client ??= buildClient(options);
    return client;
  };

  /**
   * A refused request as the disk-misconfigured error, when the provider named its own repair (a
   * wrong region). Asked before any call's own verdict, so the fix an operator reads is the one
   * that works rather than one about a grant they already have. `misconfigured` is the same
   * question for a call with no verdict of its own: it rethrows whatever arrived.
   */
  const throwIfMisconfigured = (error: unknown): void => {
    const mismatch = regionMismatch(options.bucket, error);
    if (mismatch !== undefined) throw mismatch;
  };
  /**
   * A write the provider refused, coded: a denied `s3:PutObject`, a throttle, an expired
   * credential. The bare `S3Error` used to escape `put()` and `copy()` exactly as it once escaped
   * `list()` — no code, no fix, an anonymous 500.
   */
  const refusedWrite =
    (key: string) =>
    (error: unknown): never => {
      // A refusal this process already coded — a screened header, a missing credential — is its
      // own answer, never re-read as the provider refusing the write.
      if (isUltimateError(error)) throw error;
      throwIfMisconfigured(error);
      throw putFailed(
        DRIVER_NAME,
        key,
        error,
        `aws s3api get-bucket-policy --bucket ${renderFixShellArg(options.bucket, "'<bucket>'")}`,
      );
    };

  /**
   * A read the provider refused, coded — `refusedWrite`'s twin. A 404 is "not found" wherever it
   * arrives: an object deleted between `exists()` and the read is absent, not unreadable.
   */
  const refusedRead =
    (key: string) =>
    (error: unknown): never => {
      if (isStorageError(error)) throw error;
      if (isAbsentObject(error)) throw objectNotFound(diskName, key);
      throwIfMisconfigured(error);
      throw readFailed(
        DRIVER_NAME,
        key,
        error,
        `aws s3api head-object --bucket ${renderFixShellArg(options.bucket, "'<bucket>'")} --key ${renderFixShellArg(key, "'<key>'")}`,
      );
    };
  const present = (key: string): Promise<boolean> =>
    conn().file(key).exists().catch(refusedRead(key));

  /** The disk's one HEAD, `undefined` for nothing there: `stat()`, and what a lost write is settled by. */
  const statOf = (key: string): Promise<StorageObject | undefined> =>
    headS3Object(options, key, refusedRead(key)).catch(refusedRead(key));
  /** For an object that has to be there: just written, or about to be read. */
  const statObject = async (key: string): Promise<StorageObject> => {
    const object = await statOf(key);
    if (object === undefined) throw objectNotFound(diskName, key);
    return object;
  };

  /** A ranged GET answered with other bytes than it asked for, or with no word on which they are. */
  const unreadable = (key: string, why: string): never => {
    throw readFailed(
      DRIVER_NAME,
      key,
      why,
      `aws s3api get-object --bucket ${renderFixShellArg(options.bucket, "'<bucket>'")} --key ${renderFixShellArg(key, "'<key>'")} --range bytes=0-0 /dev/null   # what the provider answers a ranged GET`,
    );
  };

  /** What a body read is refused as: by the provider, as another revision's, as other bytes. */
  const answers = (key: string, etag = '') => ({
    refused: (refusal: S3Refusal): never => refusedRead(key)(refusal),
    changed: (): never => {
      throw revisionChanged(diskName, key, etag);
    },
    unreadable,
  });

  /** The `.catch` of a single PUT. */
  const lostPut = (key: string, bytes: Uint8Array, attributes: PutOptions | undefined) =>
    settleLostPut(statOf, { driver: DRIVER_NAME, key, bytes, attributes }, refusedWrite(key));

  const disk: StorageDriver = {
    name: DRIVER_NAME,
    registerAs(name: string): void {
      diskName = name;
    },

    async put(key: string, body: StorageBody, putOptions?: PutOptions): Promise<StorageObject> {
      const safe = assertSafeKey(key);
      assertPutOptions(DRIVER_NAME, putOptions);
      assertObjectLockOptions(DRIVER_NAME, putOptions, clock);
      // Buffered on purpose: size and checksum must be known before the object exists — so this
      // path is for objects that FIT IN MEMORY, and `maxPutBytes` is what makes that a contract
      // rather than a hope. User uploads never come through here: they go direct to the bucket
      // via `grantUpload`, which is the architecture, not a later optimisation.
      const bytes = await toBytes(body, { driver: DRIVER_NAME, key: safe, maxBytes: maxPutBytes });
      const claimed = putOptions?.checksum;
      if (claimed !== undefined) {
        const actual = sha256Base64(bytes);
        if (claimed !== actual) throw checksumMismatch(safe, claimed, actual);
      }
      if (putOptions !== undefined && needsSignedPut(putOptions)) {
        // Off the Bun client only for what it cannot send: `S3File.write` takes a type, an ACL and
        // a storage class and no header. One request either way — never a PUT then a second call.
        const refusal = await signedPut(options, safe, bytes, putOptions).catch(
          lostPut(safe, bytes, putOptions),
        );
        if (refusal !== undefined) refusedWrite(safe)(refusal);
        // Stored — the PUT succeeded with them — so reported, as the local disk reports its own.
        return {
          ...(await statObject(safe)),
          ...(putOptions.cacheControl === undefined
            ? {}
            : { cacheControl: putOptions.cacheControl }),
          ...(putOptions.metadata === undefined ? {} : { metadata: { ...putOptions.metadata } }),
        };
      }
      await conn()
        .file(safe)
        .write(bytes, { type: contentTypeOf(putOptions) })
        .catch(lostPut(safe, bytes, { ...putOptions, contentType: bunTypeOf(putOptions) }));
      return statObject(safe);
    },

    async putStream(
      key: string,
      body: ReadableStream<Uint8Array>,
      streamOptions: PutStreamOptions,
    ): Promise<StorageObject> {
      const safe = assertSafeKey(key);
      const maxBytes = assertPutStream(DRIVER_NAME, body, streamOptions);
      await putS3Stream(options, {
        key: safe,
        body,
        options: streamOptions,
        maxBytes,
        driver: DRIVER_NAME,
        refused: refusedWrite(safe),
        stat: statOf,
      }).catch(refusedWrite(safe));
      return {
        ...(await statObject(safe)),
        ...(streamOptions.cacheControl === undefined
          ? {}
          : { cacheControl: streamOptions.cacheControl }),
        ...(streamOptions.metadata === undefined
          ? {}
          : { metadata: { ...streamOptions.metadata } }),
      };
    },

    async stat(key: string): Promise<StorageObject | undefined> {
      return statOf(assertSafeKey(key));
    },

    async get(key: string, getOptions?: GetOptions): Promise<StorageRead> {
      const safe = assertSafeKey(key);
      assertGetOptions(DRIVER_NAME, getOptions);
      const range = getOptions?.range;
      // ONE signed GET, bytes and description from the same response (`driver-s3-range.ts`).
      if (range !== undefined) {
        return readS3Range(options, safe, range, {
          driver: DRIVER_NAME,
          maxGetBytes,
          refused: (key, refusal) => refusedRead(key)(refusal),
          sizeOf: async (key) => {
            return (await statObject(key)).size;
          },
          unreadable,
        });
      }
      // The ceiling is the whole point: a client PUT straight into the bucket is bounded by nothing
      // on this disk, so buffering whatever is there was heap growth the uploader chose.
      const refuse = (total: number) => getTooLarge(DRIVER_NAME, safe, total, maxGetBytes);
      const limit = { driver: DRIVER_NAME, maxBytes: maxGetBytes, refuse };
      const read = await readS3Object(options, safe, limit, answers(safe)).catch(refusedRead(safe));
      if (read === undefined) throw objectNotFound(diskName, safe);
      return read;
    },

    async stream(key: string, streamOptions?: StreamOptions): Promise<ReadableStream<Uint8Array>> {
      const safe = assertSafeKey(key);
      const etag = streamOptions?.etag;
      // An injected client has no refusal to read: an absent key there is an empty stream.
      if (options.client !== undefined && etag === undefined) await statObject(safe);
      return streamS3Body(options, safe, { etag }, answers(safe, etag)).catch(refusedRead(safe));
    },

    async streamRange(
      key: string,
      range: ByteRange,
      streamOptions?: StreamOptions,
    ): Promise<ReadableStream<Uint8Array>> {
      const safe = assertSafeKey(key);
      assertStreamRange(DRIVER_NAME, range);
      // The HEAD first: past the end, Bun's slice raises from inside the stream, after a caller has
      // already answered 206. Refused here it is still a status.
      const { size } = await statObject(safe);
      const [first, last] = streamedRange(DRIVER_NAME, safe, range, size);
      const etag = streamOptions?.etag;
      return streamS3Body(options, safe, { etag, range: [first, last] }, answers(safe, etag)).catch(
        refusedRead(safe),
      );
    },

    /**
     * Bytes from one key to another, server-side: ONE signed CopyObject (directive COPY), so the
     * source's type, `Cache-Control` and `x-amz-meta-*` travel as on the local and memory disks.
     * Past CopyObject's 5 GiB ceiling, a multipart UploadPartCopy carrying the same headers.
     */
    async copy(from: string, to: string, copyOptions?: CopyOptions): Promise<StorageObject> {
      const source = assertSafeKey(from);
      const destination = assertSafeKey(to);
      const found = await statOf(source);
      if (found === undefined) throw objectNotFound(diskName, source);
      // S3 refuses a key copied onto itself (`InvalidRequest`); there is nothing to send.
      if (source === destination) return copiedOntoItself(found, copyOptions);
      const { ifMatch, ifAbsent } = copyOptions ?? {};
      await copyS3(
        options,
        { source, destination, ifMatch, ifAbsent, found, stat: statOf },
        (refusal) => {
          if (refusal.statusCode === 404 && refusal.code !== 'NoSuchUpload') {
            throw objectNotFound(diskName, source);
          }
          if (refusal.statusCode === 412) {
            throw objectChanged(source, ifMatch ?? found.etag, 'another');
          }
          return refusedWrite(destination)(refusal);
        },
      ).catch(refusedWrite(destination));
      return statObject(destination);
    },

    async delete(key: string): Promise<void> {
      const safe = assertSafeKey(key);
      try {
        await conn().file(safe).delete();
      } catch (error) {
        // Idempotent means an ABSENT key, and nothing else. AWS answers DELETE on a missing key
        // with 204, so this branch is for the providers that do not.
        if (isAbsentObject(error)) return;
        throwIfMisconfigured(error);
        throw deleteFailed(
          DRIVER_NAME,
          safe,
          error,
          // `isSafeKey` admits `$(…)`, a backtick and `;` — legal key bytes, live shell syntax.
          // Never a delete-object to "reproduce" it: run with a credential that CAN delete, it
          // deletes a real object. The grant is the fix, and it changes no data.
          `{ "Effect": "Allow", "Action": "s3:DeleteObject", "Resource": "arn:aws:s3:::${options.bucket}/*" }   // add to the app's role: the provider refused the delete the cause names`,
        );
      }
    },

    async exists(key: string): Promise<boolean> {
      return present(assertSafeKey(key));
    },

    /** Signed `GET ?retention` and `?legal-hold`, in parallel. A bucket with no lock reports none. */
    async retentionOf(key: string): Promise<ObjectLock> {
      const safe = assertSafeKey(key);
      const read = await readObjectLock(options, safe).catch(refusedRead(safe));
      if (read.kind === 'lock') return read.lock;
      if (isAbsentObject(read.refusal)) throw objectNotFound(diskName, safe);
      throwIfMisconfigured(read.refusal);
      throw readFailed(
        DRIVER_NAME,
        safe,
        read.refusal,
        `aws s3api get-object-retention --bucket ${renderFixShellArg(options.bucket, "'<bucket>'")} --key ${renderFixShellArg(safe, "'<key>'")}   # reproduces the refusal; grant s3:GetObjectRetention and s3:GetObjectLegalHold to the app's role`,
      );
    },

    async list(listOptions?: ListOptions): Promise<Page<StorageListEntry>> {
      const prefix = listOptions?.prefix ?? '';
      // Refused at the seam both drivers share, before the provider is asked: `maxKeys: 0` used to
      // go straight through, while the local disk answered a complete-looking empty page.
      assertListOptions(listOptions);
      const maxKeys = resolveListLimit(listOptions?.limit);
      // `conn()` OUTSIDE the try: a missing credential or an absent `Bun.S3Client` is this disk
      // misconfigured, and it already answers with its own code and its own fix.
      const client = conn();
      let result: S3ListResultLike;
      try {
        result = await client.list({
          maxKeys,
          ...(listOptions?.prefix === undefined ? {} : { prefix: listOptions.prefix }),
          ...(typeof listOptions?.cursor === 'string'
            ? { continuationToken: listOptions.cursor }
            : {}),
        });
      } catch (error) {
        // A bare `S3Error` used to escape here, uncoded: no `X_*`, no `fix`, no `--json` shape, and
        // `@ultimat3/http`'s error map has nothing to turn it into but a 500. A denied
        // `s3:ListBucket` is the commonest one and reads to an operator as an app crash.
        throwIfMisconfigured(error);
        throw listFailed(
          DRIVER_NAME,
          prefix,
          error,
          // Two whole lines rather than a ternary INSIDE one: each substitution is then a screen
          // the fix-shell-arg guard can read as one.
          prefix === ''
            ? `grant s3:ListBucket on this bucket to the app's role, then reproduce with the provider's own words: aws s3api list-objects-v2 --bucket ${renderFixShellArg(options.bucket, "'<bucket>'")}`
            : `grant s3:ListBucket on this bucket to the app's role, then reproduce with the provider's own words: aws s3api list-objects-v2 --bucket ${renderFixShellArg(options.bucket, "'<bucket>'")} --prefix ${renderFixShellArg(prefix, "'<prefix>'")}`,
        );
      }
      const objects: StorageListEntry[] = [];
      for (const entry of result.contents ?? []) {
        if (entry.key === undefined) continue;
        // No `contentType`. ListObjectsV2 does not return one, and reading it for real would
        // cost one HeadObject per listed row — which is what `list()` exists to avoid. It used
        // to report `application/octet-stream`, indistinguishable from an object that really is
        // one, while the local driver reported the truth from its sidecar: a caller filtering a
        // listing by content type got everything on `local` and nothing on `s3`. Absent now.
        objects.push({
          key: entry.key,
          size: entry.size ?? 0,
          etag: entry.eTag ?? '',
          ...dated(entry.lastModified),
        });
      }
      // `IsTruncated` decides and `NextContinuationToken` is the cursor: a token beside
      // `IsTruncated: false` is not a next page, and a truncated answer with no token has none to
      // offer — both are the last page, never a cursor that fetches an empty one.
      return pageOf(
        objects,
        result.isTruncated === true ? (result.nextContinuationToken ?? null) : null,
      );
    },

    /** Both presigners, one rule: `driver-s3-presign.ts`. */
    async signedUrl(key: string, urlOptions?: SignedUrlOptions): Promise<string> {
      return s3SignedUrl(options, (safe) => conn().file(safe), key, urlOptions);
    },
  };
  // Attached in place: the capability presigns and stats through the disk it belongs to.
  return Object.assign(disk, {
    multipart: s3Multipart({ wire: options, driver: disk, refusedWrite }),
  });
}
