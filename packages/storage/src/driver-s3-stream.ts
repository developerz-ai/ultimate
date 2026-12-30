// Single responsibility: one s3 object as the provider answers it: a signed HEAD for what it is, a
// signed GET for its bytes. Never the Bun client's reads: its `stat()` tells no metadata, and its
// bodies inflate a stored `Content-Encoding`, the uploader's word, past `maxGetBytes`.

import { pumpBounded } from './byte-pump';
import { DEFAULT_CONTENT_TYPE, type StorageObject } from './driver';
import { isAbsentObject } from './driver-s3-absent';
import { dated, type S3ClientLike } from './driver-s3-client';
import { type S3Refusal, type S3WireOptions, sendSigned } from './driver-s3-signed';
import type { ByteRange } from './range';

/** What a disk reads with. A `client` of the caller's own (a test's fake) answers for itself. */
export type S3ReadSource = S3WireOptions & { readonly client?: S3ClientLike | undefined };

export interface S3ReadDeps {
  /** The provider's refusal as the disk's coded read error (404 is not-found there). */
  readonly refused: (refusal: S3Refusal) => never;
  /** Another revision is at the key: the disk's `X_STORAGE_OBJECT_CHANGED`. */
  readonly changed: () => never;
}

const META = 'x-amz-meta-';

/** The WHOLE object, as one response describes it, never a second request's view. */
export function objectOf(key: string, size: number, headers: Headers): StorageObject {
  const modified = new Date(headers.get('last-modified') ?? '');
  const cacheControl = headers.get('cache-control');
  // A header name has no case, so a metadata name comes back lower-case whatever `put()` was told.
  const metadata: Record<string, string> = {};
  headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (lower.startsWith(META)) metadata[lower.slice(META.length)] = value;
  });
  return {
    key,
    size,
    contentType: headers.get('content-type') ?? DEFAULT_CONTENT_TYPE,
    etag: headers.get('etag') ?? '',
    // Omitted when the provider sent none, never epoch 0: `StorageListEntry.lastModified`.
    ...(Number.isFinite(modified.getTime()) ? { lastModified: modified } : {}),
    ...(cacheControl === null ? {} : { cacheControl }),
    ...(Object.keys(metadata).length === 0 ? {} : { metadata }),
  };
}

/** One HEAD, or `undefined` for nothing at the key. Any other refusal is `refused`'s to code. */
export async function headS3Object(
  source: S3ReadSource,
  key: string,
  refused: (refusal: S3Refusal) => never,
): Promise<StorageObject | undefined> {
  if (source.client !== undefined) {
    const file = source.client.file(key);
    if (!(await file.exists())) return undefined;
    const { size, type, etag, lastModified } = await file.stat();
    const contentType = type ?? DEFAULT_CONTENT_TYPE;
    return { key, size, contentType, etag: etag ?? '', ...dated(lastModified) };
  }
  const result = await sendSigned(source, { method: 'HEAD', key });
  if (!result.ok) return isAbsentObject(result.refusal) ? undefined : refused(result.refusal);
  const { headers, status } = result.response;
  const size = Number(headers.get('content-length') ?? Number.NaN);
  if (Number.isSafeInteger(size) && size >= 0) return objectOf(key, size, headers);
  // Never a size of 0 for one nobody said: `promoteAttachment` decides on this number.
  const message = 'the HEAD carried no Content-Length';
  return refused({ name: 'S3Error', code: 'UnreadableAnswer', message, statusCode: status });
}

export interface S3BodyRead {
  /** Sent as `If-Match`: the provider serves this revision or answers 412. Absent reads what is there. */
  readonly etag?: string | undefined;
  /** `[first, last]`, already clamped to the object. */
  readonly range?: ByteRange | undefined;
}

export async function streamS3Body(
  source: S3ReadSource,
  key: string,
  { etag, range }: S3BodyRead,
  deps: S3ReadDeps,
): Promise<ReadableStream<Uint8Array>> {
  // The client has no way to say `If-Match`, so a pinned read is signed whoever it is.
  if (source.client !== undefined && etag === undefined) {
    const file = source.client.file(key);
    return range === undefined ? file.stream() : file.slice(range[0], range[1] + 1).stream();
  }
  const result = await sendSigned(source, {
    method: 'GET',
    key,
    headers: {
      ...(etag === undefined ? {} : { 'if-match': etag }),
      ...(range === undefined ? {} : { range: `bytes=${range[0]}-${range[1]}` }),
    },
  });
  if (!result.ok) {
    return result.refusal.statusCode === 412 ? deps.changed() : deps.refused(result.refusal);
  }
  return result.response.body ?? new Blob([]).stream();
}

export interface S3BodyLimit {
  readonly driver: string;
  readonly maxBytes: number;
  readonly refuse: (total: number) => Error;
}

/**
 * The whole body in memory, under a ceiling of its own: the size the caller refused on is the
 * HEAD's, and an upload URL still valid can put a larger object there before this GET arrives.
 */
export async function readS3Body(
  source: S3ReadSource,
  key: string,
  limit: S3BodyLimit,
  deps: S3ReadDeps,
): Promise<Uint8Array> {
  if (source.client !== undefined) {
    return new Uint8Array(await source.client.file(key).arrayBuffer());
  }
  const chunks: Uint8Array[] = [];
  await pumpBounded(await streamS3Body(source, key, {}, deps), limit, (chunk) => {
    chunks.push(chunk);
  });
  return new Uint8Array(Bun.concatArrayBuffers(chunks));
}
