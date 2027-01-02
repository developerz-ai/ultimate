// Single responsibility: one s3 object as the provider answers it: a signed HEAD for what it is, a
// signed GET for its bytes. Never the Bun client's reads: its `stat()` tells no metadata, and its
// bodies inflate a stored `Content-Encoding`, the uploader's word, past `maxGetBytes`.

import { renderThrowable } from '@ultimat3/core';
import { pumpBounded } from './byte-pump';
import { DEFAULT_CONTENT_TYPE, type StorageObject, type StorageRead } from './driver';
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
  /** A ranged GET answered with something other than the window asked. */
  readonly unreadable: (key: string, why: string) => never;
  /** The disk's HEAD, for an answer that leaves the object's size unsaid: what is there by NOW. */
  readonly stat: (key: string) => Promise<StorageObject>;
  /** The range asked starts at or past the end of an object of `size` bytes. */
  readonly pastEnd: (size: number) => never;
}

const META = 'x-amz-meta-';

/** The WHOLE object, as one response describes it, never a second request's view. */
export function objectOf(key: string, size: number, headers: Headers): StorageObject {
  const modified = new Date(headers.get('last-modified') ?? '');
  const cacheControl = headers.get('cache-control');
  // A header name has no case, so a metadata name comes back lower-case whatever `put()` was told.
  // `fromEntries`: the name is whoever wrote the object's, and `__proto__` is a setter on an object.
  const metadata = Object.fromEntries(
    [...headers]
      .map(([name, value]) => [name.toLowerCase(), value] as const)
      .filter(([name]) => name.startsWith(META))
      .map(([name, value]) => [name.slice(META.length), value]),
  );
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
  /** `[first, last]` as asked: the answer says where the object ends, and no request before it. */
  readonly range?: ByteRange | undefined;
}

const CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+|\*)$/;

/** What a ranged GET was answered with: the window in the body, and the size of the whole object where it is said. */
export interface AnsweredRange {
  readonly window: ByteRange;
  readonly size?: number | undefined;
}

/**
 * The answer's own word for which bytes it holds, or `undefined`: a server may ignore `Range` and
 * send the whole object under a 200, whose first bytes are nobody's slice, and a window that runs
 * past the size said beside it is no window of that object.
 */
export function answeredRange(response: Response): AnsweredRange | undefined {
  const said = CONTENT_RANGE.exec(response.headers.get('content-range') ?? '');
  if (response.status !== 206 || said === null) return undefined;
  const [first, last] = [Number(said[1]), Number(said[2])];
  const size = said[3] === '*' ? undefined : Number(said[3]);
  if (first > last || (size !== undefined && last >= size)) return undefined;
  return { window: [first, last], size };
}

/** What a server that knows no ranges sent under a 200: the whole object's length, where it is said. */
const wholeLength = ({ status, headers }: Response): number =>
  status === 200 ? Number(headers.get('content-length') ?? Number.NaN) : Number.NaN;

/** Two answers that carry it are about the same bytes: an empty `ETag` says nothing, a weak one less. */
const isStrong = (etag: string | null): etag is string =>
  etag !== null && etag !== '' && !etag.startsWith('W/');

/**
 * The window the body holds of the one asked, or `undefined` where it is another's: the window asked,
 * or as much of it as the object has. The whole object under a 200 is one too, from its first byte to
 * no further than the last asked, as a player's first `bytes=0-` is. One cut short whose size is not
 * said is judged by a HEAD, and only by one of the same strong `ETag`: after an overwrite nobody can
 * say whether it was whole, and a part is never passed off as that.
 */
async function servedWindow(
  response: Response,
  [first, last]: ByteRange,
  stat: () => Promise<StorageObject>,
): Promise<ByteRange | undefined> {
  const whole = wholeLength(response);
  if (first === 0 && whole > 0 && whole <= last + 1) return [0, whole - 1];
  const answered = answeredRange(response);
  if (answered === undefined || answered.window[0] !== first) return undefined;
  const end = answered.window[1];
  if (end === last) return answered.window;
  // Cut short of what was asked: as it should be only where the object ends.
  if (end > last) return undefined;
  let { size } = answered;
  const etag = response.headers.get('etag');
  if (size === undefined && isStrong(etag)) {
    const there = await stat();
    if (there.etag === etag) size = there.size;
  }
  return end + 1 === size ? answered.window : undefined;
}

/** An answer with no status of its own to refuse it by, as the refusal the disk codes. */
const unreadableAnswer = (message: string, { status }: Response): S3Refusal => ({
  name: 'S3Error',
  code: 'UnreadableAnswer',
  message,
  statusCode: status,
});

/**
 * `body` handed over chunk by chunk, its failures coded: one that breaks off ends in `broke`'s error
 * and not in the transport's own. Counted against `expected` where a length was promised outside of
 * it: `Content-Range` is a promise, and a body that names no length may end early without a word, so
 * a slice that is not as long ends in `wrong`'s error, never as if whole.
 */
function checkedBody(
  body: ReadableStream<Uint8Array>,
  broke: (thrown: unknown) => never,
  counted?: { readonly expected: number; readonly wrong: (got: string) => never },
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let got = 0;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { done, value } = await reader.read().catch(broke);
        if (done) {
          return counted === undefined || got === counted.expected
            ? controller.close()
            : counted.wrong(`${got}B`);
        }
        got += value.byteLength;
        if (counted !== undefined && got > counted.expected) {
          await reader.cancel().catch(() => undefined);
          return counted.wrong(`${got}B or more`);
        }
        controller.enqueue(value);
      },
      cancel: (reason) => reader.cancel(reason),
    },
    // Nothing is read ahead of the caller: a slice may be a whole film.
    { highWaterMark: 0 },
  );
}

/** Whether a whole-object GET was answered with a part of it: the part is never the object. */
async function refusePart(response: Response, deps: Pick<S3ReadDeps, 'refused'>): Promise<void> {
  if (response.status !== 206) return;
  await discardBody(response);
  const said = response.headers.get('content-range') ?? 'no Content-Range';
  deps.refused(
    unreadableAnswer(`asked the whole object, answered a part of it: ${said}`, response),
  );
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
    const { refusal } = result;
    if (refusal.statusCode === 412) return deps.changed();
    if (refusal.statusCode === 416) {
      return deps.pastEnd(refusal.objectSize ?? (await deps.stat(key)).size);
    }
    return deps.refused(refusal);
  }
  const { response } = result;
  const body = response.body ?? new Blob([]).stream();
  const broke = (thrown: unknown): never =>
    deps.refused(
      unreadableAnswer(`the body broke off mid-read: ${renderThrowable(thrown)}`, response),
    );
  if (range === undefined) {
    await refusePart(response, deps);
    return checkedBody(body, broke);
  }
  const asked = `asked bytes ${range[0]}-${range[1]}`;
  // A lookup that fails is the read's own failure, and the answer it was for is still on the socket.
  const served = await servedWindow(response, range, () => deps.stat(key)).catch(
    async (failed: unknown) => {
      await discardBody(response);
      throw failed;
    },
  );
  if (served === undefined) {
    await discardBody(response);
    const whole = wholeLength(response);
    if (whole <= range[0]) return deps.pastEnd(whole);
    const said = response.headers.get('content-range') ?? 'no Content-Range';
    return deps.unreadable(key, `${asked}, answered ${response.status} with ${said}`);
  }
  const expected = served[1] - served[0] + 1;
  return checkedBody(body, broke, {
    expected,
    wrong: (got) => deps.unreadable(key, `${asked}, and of its ${expected}B the body held ${got}`),
  });
}

export interface S3BodyLimit {
  readonly driver: string;
  readonly maxBytes: number;
  readonly refuse: (total: number) => Error;
}

/** An answer refused before its body is read: the body is dropped, never left on the socket. */
export async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // A body that cannot be cancelled is already done: the refusal is the answer either way.
  }
}

const bytesOf = async (
  body: ReadableStream<Uint8Array>,
  limit: S3BodyLimit,
): Promise<Uint8Array> => {
  const chunks: Uint8Array[] = [];
  await pumpBounded(body, limit, (chunk) => {
    chunks.push(chunk);
  });
  return new Uint8Array(Bun.concatArrayBuffers(chunks));
};

/**
 * The whole object in memory: ONE signed GET, so the bytes and what is said of them are one revision's,
 * and an overwrite has no moment to come between. Too large on the answer's own length, it is refused
 * before a byte is read; the count holds an answer that names no length, and one that understates it.
 */
export async function readS3Object(
  source: S3ReadSource,
  key: string,
  limit: S3BodyLimit,
  deps: Pick<S3ReadDeps, 'refused'>,
): Promise<StorageRead | undefined> {
  if (source.client !== undefined) {
    const object = await headS3Object(source, key, deps.refused);
    if (object === undefined) return undefined;
    if (object.size > limit.maxBytes) throw limit.refuse(object.size);
    return { object, bytes: await bytesOf(source.client.file(key).stream(), limit) };
  }
  const result = await sendSigned(source, { method: 'GET', key });
  if (!result.ok) return isAbsentObject(result.refusal) ? undefined : deps.refused(result.refusal);
  const { response } = result;
  await refusePart(response, deps);
  const declared = Number(response.headers.get('content-length') ?? Number.NaN);
  if (declared > limit.maxBytes) {
    await discardBody(response);
    throw limit.refuse(declared);
  }
  const bytes = await bytesOf(response.body ?? new Blob([]).stream(), limit);
  if (Number.isSafeInteger(declared) && declared !== bytes.byteLength) {
    const message = `the GET promised ${declared}B, the body held ${bytes.byteLength}B`;
    return deps.refused(unreadableAnswer(message, response));
  }
  return { object: objectOf(key, bytes.byteLength, response.headers), bytes };
}
