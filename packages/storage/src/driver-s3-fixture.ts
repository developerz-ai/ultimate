// The in-memory `Bun.S3Client` stand-in the s3 driver's tests drive, and the helpers that read
// its answers. Shared rather than copied because `driver-s3.test.ts` (reads, copies, listings,
// credentials) and `driver-s3-put.test.ts` (everything `put()` refuses) must exercise the SAME
// fake — two fakes drifting apart would be two providers, agreeing only by construction.

import type { S3ClientLike, S3FileLike, S3ListResultLike, S3StatLike } from './driver-s3-client';
import {
  copyObjectAnswer,
  headAnswer,
  partCopyBytes,
  recordedHeaders,
  xmlError,
} from './driver-s3-copy-fixture';
import type { S3FetchLike } from './driver-s3-signed';
import { isStorageError, objectNotFound } from './errors';

/** The driver's private `DRIVER_NAME`; the fake reports failures against the same disk. */
export const FAKE_DISK = 's3';

export interface FakeObject {
  bytes: Uint8Array;
  type?: string | undefined;
  etag?: string | undefined;
  lastModified?: string | Date | undefined;
}

/** One signed request the driver sent past the Bun client, exactly as it went on the wire. */
export interface SignedCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: Uint8Array | undefined;
}

/** The lock the fake provider recorded from a PUT's `x-amz-object-lock-*` headers. */
export interface FakeLock {
  mode?: string | undefined;
  retainUntil?: string | undefined;
  legalHold?: string | undefined;
}

/** Credentials the signed path reads; the Bun client is injected and never asks. */
/** The provider's etag: the one recorded, else one derived from the bytes — a new object, a new etag. */
export const fakeEtagOf = (entry: FakeObject): string =>
  entry.etag ?? `"${new Bun.CryptoHasher('md5').update(entry.bytes).digest('hex')}"`;

const md5Of = (bytes: Uint8Array): string =>
  new Bun.CryptoHasher('md5').update(bytes).digest('hex');

export const FAKE_ENV = { S3_ACCESS_KEY_ID: 'fake-id', S3_SECRET_ACCESS_KEY: 'fake-secret' };

export interface PresignCall {
  key: string;
  options: {
    method?: string | undefined;
    expiresIn?: number | undefined;
    type?: string | undefined;
  };
}

export interface ListCall {
  prefix?: string | undefined;
  maxKeys?: number | undefined;
  continuationToken?: string | undefined;
}

/**
 * What Bun hands back when the SERVICE refuses: an ordinary `Error` named `S3Error`, carrying the
 * provider's own code and status. The driver must read those structurally, because nothing in the
 * type system says a caught value has them. Bun gives a connection that died the same name, with a
 * `code` of its own (`ConnectionClosed`): `driver-s3-lost-answer.test.ts` proves it on a socket.
 */
export function s3Error(code: string, statusCode: number, key: string): Error {
  return Object.assign(new Error(`${code}: the fake provider refused ${key}`), {
    name: 'S3Error',
    code,
    statusCode,
    path: key,
  });
}

/** In-memory stand-in for `Bun.S3Client`, driven through `S3ClientLike` — no socket, ever. */
export class FakeS3Client implements S3ClientLike {
  readonly store = new Map<string, FakeObject>();
  readonly fileCalls: string[] = [];
  readonly presignCalls: PresignCall[] = [];
  readonly listCalls: ListCall[] = [];
  /** Runs as a ranged GET arrives, before it is answered: a write racing the read. */
  beforeRangeRead: ((key: string) => void) | undefined;
  /** A 206 whose body breaks mid-read (a reset connection): headers arrive, the bytes never do. */
  breakRangeBody = false;
  listResult: S3ListResultLike = { contents: [] };
  /** A provider REFUSAL (403/503/reset) — the failure `delete()` must surface, not swallow. */
  failDeleteFor: string | undefined;
  /** A provider "there is nothing there" — the one failure `delete()` may call success. */
  absentDeleteFor: string | undefined;
  /**
   * A refused LISTING — a denied `s3:ListBucket`, a throttle, an expired credential. There is no
   * "absent" counterpart: a prefix with no keys is an empty page, never a rejection, so every
   * failure `list()` can meet is one it must surface.
   */
  failListWith: Error | undefined;

  /** A refused READ — a denied `s3:GetObject`, a throttle. Raised by `exists`, `stat` and the body read. */
  failReadWith: Error | undefined;
  /** A refused HEAD only, so a test can let the write through and fail the stat that follows it. */
  failStatWith: Error | undefined;
  /** Narrows `failStatWith` to ONE key — a copy's destination, whose source must still stat. */
  failStatFor: string | undefined;
  /** A refused BODY read only: `exists()` and the HEAD succeed, and the GET itself is refused. */
  failBodyWith: Error | undefined;

  /** A refused WRITE — a denied `s3:PutObject`, a throttle. `put()` and `copy()` both write. */
  failWriteWith: Error | undefined;

  /** A refused UploadPart / CreateMultipartUpload, and a Complete refused with 200 and `<Error>`. */
  failPartWith: Error | undefined;
  failCreateWith: Error | undefined;
  failCompleteWith: Error | undefined;
  /**
   * The answer to one kind of request lost on the wire: `-before` it reached the provider, `-after`
   * the provider acted on it. `afterLostAnswer` runs in between, for a write racing the recovery.
   */
  loseAnswerOf:
    | 'complete-before'
    | 'complete-after'
    | 'put-before'
    | 'put-after'
    | 'write-before'
    | 'write-after'
    | 'abort-before'
    | undefined;
  afterLostAnswer: (() => void) | undefined;
  /** A Create answered with no `<UploadId>`, a part with no `ETag`: answers with nothing to go on. */
  createAnswersNoId = false;
  partAnswersNoEtag = false;
  /** Multipart uploads opened and neither completed nor aborted: what would go on billing. */
  private readonly uploads = new Map<
    string,
    { key: string; type: string | undefined; parts: Map<number, Uint8Array> }
  >();
  /** What a ListMultipartUploads reports as every open upload's `Initiated`. */
  uploadsInitiated = '2026-07-26T12:00:00.000Z';
  openUploads(): readonly string[] {
    return [...this.uploads.keys()];
  }

  /** Every signed request, in order — what `put()` with headers and `retentionOf()` sent. */
  readonly signedCalls: SignedCall[] = [];
  /** Per-key lock, as recorded from the signed PUT's headers. */
  readonly locks = new Map<string, FakeLock>();
  /** Per-key user metadata and cache-control, as recorded from the signed PUT's headers. */
  readonly headersOf = new Map<string, Readonly<Record<string, string>>>();
  /** The etag rule the copy answers compare an `if-match` against. */
  readonly etagOf = fakeEtagOf;
  /** A bucket created WITHOUT Object Lock: every `?retention` read is `InvalidRequest`. */
  lockDisabled = false;
  /** A refused lock READ — a denied `s3:GetObjectRetention`. */
  failLockReadWith: Error | undefined;

  /**
   * The provider's HTTP face for the signed path, path-style (`/<bucket>/<key>`). Answers with S3's
   * own XML error shapes, so the driver's classification of a refusal is what is under test.
   */
  readonly fetch: S3FetchLike = async (url, init) => {
    const parsed = new URL(url);
    const kind =
      init.method === 'POST' && parsed.searchParams.has('uploadId')
        ? 'complete'
        : init.method === 'PUT' &&
            parsed.search === '' &&
            init.headers['x-amz-copy-source'] === undefined
          ? 'put'
          : init.method === 'DELETE' && parsed.searchParams.has('uploadId')
            ? 'abort'
            : undefined;
    const lost = this.loseAnswerOf;
    if (kind !== undefined && lost?.startsWith(kind) === true) {
      this.loseAnswerOf = undefined;
      if (lost.endsWith('-after')) {
        await this.fetch(url, init);
        this.afterLostAnswer?.();
      }
      throw new TypeError('The socket connection was closed unexpectedly');
    }
    this.signedCalls.push({
      method: init.method,
      url: parsed,
      headers: init.headers,
      body: init.body,
    });
    // Virtual-hosted (`b.<host>/<key>`) or path style (`<host>/b/<key>`) — both are the provider's.
    const virtual = parsed.hostname.startsWith('b.');
    const segments = parsed.pathname.split('/').slice(virtual ? 1 : 2);
    const key = segments.map(decodeURIComponent).join('/');
    const asXml = (error: Error): Response => {
      const fields = error as Error & { code?: string; statusCode?: number };
      return xmlError(fields.code ?? 'InternalError', error.message, fields.statusCode ?? 500);
    };
    const multipart = this.multipartAnswer(parsed, key, init);
    if (multipart !== undefined) return multipart;
    if (init.method === 'HEAD') return headAnswer(this, key, init.headers);
    if (init.method === 'GET' && parsed.search === '') return this.objectGet(key, init.headers);
    if (init.method === 'PUT') {
      if (this.failWriteWith !== undefined) return asXml(this.failWriteWith);
      const headers = init.headers;
      if (headers['x-amz-copy-source'] !== undefined) return copyObjectAnswer(this, key, headers);
      const stored = init.body ?? new Uint8Array();
      this.store.set(key, {
        bytes: stored,
        type: headers['content-type'],
        etag: `"${md5Of(stored)}"`,
      });
      this.headersOf.set(key, headers);
      this.locks.set(key, {
        mode: headers['x-amz-object-lock-mode'],
        retainUntil: headers['x-amz-object-lock-retain-until-date'],
        legalHold: headers['x-amz-object-lock-legal-hold'],
      });
      return new Response(null, { status: 200 });
    }
    if (this.failLockReadWith !== undefined) return asXml(this.failLockReadWith);
    if (!this.store.has(key))
      return xmlError('NoSuchKey', 'The specified key does not exist.', 404);
    if (this.lockDisabled) {
      return xmlError('InvalidRequest', 'Bucket is missing Object Lock Configuration', 400);
    }
    const lock = this.locks.get(key);
    const none = xmlError(
      'NoSuchObjectLockConfiguration',
      'The specified object does not have a ObjectLock configuration',
      404,
    );
    if (parsed.search === '?retention=') {
      if (lock?.mode === undefined) return none;
      return new Response(
        `<Retention><Mode>${lock.mode}</Mode><RetainUntilDate>${lock.retainUntil}</RetainUntilDate></Retention>`,
      );
    }
    if (lock?.legalHold === undefined) return none;
    return new Response(`<LegalHold><Status>${lock.legalHold}</Status></LegalHold>`);
  };

  /** The multipart calls, or `undefined` for a request that is not one. Answers S3's own shapes. */
  private multipartAnswer(
    url: URL,
    key: string,
    init: Parameters<S3FetchLike>[1],
  ): Response | undefined {
    const refusal = (error: Error): Response => {
      const fields = error as Error & { code?: string; statusCode?: number };
      return xmlError(fields.code ?? 'InternalError', error.message, fields.statusCode ?? 500);
    };
    if (init.method === 'POST' && url.searchParams.has('uploads')) {
      if (this.failCreateWith !== undefined) return refusal(this.failCreateWith);
      if (this.createAnswersNoId) return new Response('<InitiateMultipartUploadResult/>');
      const uploadId = `upload-${this.uploads.size + 1}`;
      this.uploads.set(uploadId, { key, type: init.headers['content-type'], parts: new Map() });
      this.headersOf.set(key, init.headers);
      return new Response(
        `<InitiateMultipartUploadResult><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`,
      );
    }
    if (init.method === 'GET' && url.searchParams.has('uploads')) {
      const prefix = url.searchParams.get('prefix') ?? '';
      const open = [...this.uploads].filter(([, upload]) => upload.key.startsWith(prefix));
      return new Response(
        `<ListMultipartUploadsResult><IsTruncated>false</IsTruncated>${open
          .map(([id, { key }]) => `<Upload><Key>${key}</Key><UploadId>${id}</UploadId>`)
          .map((row) => `${row}<Initiated>${this.uploadsInitiated}</Initiated></Upload>`)
          .join('')}</ListMultipartUploadsResult>`,
      );
    }
    const uploadId = url.searchParams.get('uploadId');
    if (uploadId === null) return undefined;
    const upload = this.uploads.get(uploadId);
    if (upload === undefined) return xmlError('NoSuchUpload', 'The upload does not exist', 404);
    if (init.method === 'GET') {
      const rows = [...upload.parts].sort(([a], [b]) => a - b);
      const part = ([n, bytes]: [number, Uint8Array]): string =>
        `<Part><PartNumber>${n}</PartNumber><ETag>&quot;${md5Of(bytes)}&quot;</ETag><Size>${bytes.byteLength}</Size></Part>`;
      return new Response(`<ListPartsResult>${rows.map(part).join('')}</ListPartsResult>`);
    }
    if (init.method === 'DELETE') {
      this.uploads.delete(uploadId);
      return new Response(null, { status: 204 });
    }
    if (init.method === 'PUT') {
      if (this.failPartWith !== undefined) return refusal(this.failPartWith);
      if (this.partAnswersNoEtag) return new Response(null, { status: 200 });
      const number = Number(url.searchParams.get('partNumber'));
      const plain = init.headers['x-amz-copy-source'] === undefined;
      const bytes = plain ? (init.body ?? new Uint8Array()) : partCopyBytes(this, init.headers);
      if (bytes instanceof Response) return bytes;
      upload.parts.set(number, bytes);
      // UploadPartCopy answers its etag in the body, UploadPart in a header.
      return plain
        ? new Response(null, { status: 200, headers: { etag: `"${md5Of(bytes)}"` } })
        : new Response(`<CopyPartResult><ETag>&quot;${md5Of(bytes)}&quot;</ETag></CopyPartResult>`);
    }
    if (this.failCompleteWith !== undefined) {
      // What S3 really does: the 200 is already sent when the Complete fails.
      return new Response(`<Error><Code>InternalError</Code><Message>failed</Message></Error>`);
    }
    const numbers = [...upload.parts.keys()].sort((a, b) => a - b);
    const bytes = new Uint8Array(
      numbers.reduce((total, n) => total + (upload.parts.get(n)?.byteLength ?? 0), 0),
    );
    let offset = 0;
    for (const n of numbers) {
      const part = upload.parts.get(n) ?? new Uint8Array();
      bytes.set(part, offset);
      offset += part.byteLength;
    }
    // S3's multipart etag: the MD5 of the parts' binary MD5s, then `-<count>`.
    const digests = numbers.map((n) =>
      Uint8Array.fromHex(md5Of(upload.parts.get(n) ?? new Uint8Array())),
    );
    const etag = `"${md5Of(new Uint8Array(Bun.concatArrayBuffers(digests)))}-${numbers.length}"`;
    this.store.set(key, { bytes, type: upload.type, etag });
    this.uploads.delete(uploadId);
    return new Response('<CompleteMultipartUploadResult></CompleteMultipartUploadResult>');
  }

  /** A signed GET: `If-Match` first (412 for another revision), then ranged or whole. */
  private objectGet(key: string, headers: Readonly<Record<string, string>>): Response {
    const entry = this.store.get(key);
    const ifMatch = headers['if-match'];
    if (entry !== undefined && ifMatch !== undefined && fakeEtagOf(entry) !== ifMatch) {
      return xmlError('PreconditionFailed', 'At least one precondition failed', 412);
    }
    const range = headers['range'];
    if (range !== undefined) return this.rangedGet(key, range);
    if (entry === undefined) return xmlError('NoSuchKey', 'The specified key does not exist.', 404);
    // What a HEAD says of it: S3 answers both with the same headers.
    return new Response(entry.bytes.slice(), { headers: headAnswer(this, key, {}).headers });
  }

  /**
   * A GET with `Range: bytes=a-b`, answered as S3 answers one: 206 with `Content-Range` (the window,
   * clamped, and the total size), the object's `ETag` and type — or 416 past the end, 404 absent.
   */
  private rangedGet(key: string, header: string): Response {
    this.beforeRangeRead?.(key);
    if (this.failReadWith !== undefined) {
      const fields = this.failReadWith as Error & { code?: string; statusCode?: number };
      return xmlError(
        fields.code ?? 'InternalError',
        this.failReadWith.message,
        fields.statusCode ?? 500,
      );
    }
    const entry = this.store.get(key);
    if (entry === undefined) return xmlError('NoSuchKey', 'The specified key does not exist.', 404);
    const [, from = '0', to = ''] = /^bytes=(\d+)-(\d*)$/.exec(header) ?? [];
    const size = entry.bytes.byteLength;
    const start = Number(from);
    if (start >= size)
      return xmlError('InvalidRange', 'The requested range is not satisfiable', 416);
    const end = Math.min(to === '' ? size - 1 : Number(to), size - 1);
    const body = this.breakRangeBody
      ? new ReadableStream<Uint8Array>({
          pull: (controller) => controller.error(new TypeError('socket connection was reset')),
        })
      : entry.bytes.slice(start, end + 1);
    return new Response(body, {
      status: 206,
      headers: {
        ...recordedHeaders(this, key),
        'content-range': `bytes ${start}-${end}/${size}`,
        'content-type': entry.type ?? 'application/octet-stream',
        etag: fakeEtagOf(entry),
      },
    });
  }

  /** Which key each handed-out `S3FileLike` stands for, so `write(sourceFile)` can read it. */
  private readonly fileKeys = new WeakMap<object, string>();

  /** The bytes behind an `S3FileLike` passed as `write`'s data, or `undefined` for raw bytes. */
  sourceOf(data: unknown): Uint8Array | undefined {
    if (typeof data !== 'object' || data === null) return undefined;
    const sourceKey = this.fileKeys.get(data);
    return sourceKey === undefined ? undefined : this.store.get(sourceKey)?.bytes;
  }

  file(key: string): S3FileLike {
    this.fileCalls.push(key);
    const store = this.store;
    const client = this;
    const handle: S3FileLike = {
      async write(data, options) {
        // `copy()` hands the SOURCE S3File to write(), exactly as Bun's own union allows, so the
        // fake has to read one back out of its store rather than assume bytes.
        if (client.failWriteWith !== undefined) throw client.failWriteWith;
        const lost = client.loseAnswerOf;
        if (lost === 'write-before') {
          client.loseAnswerOf = undefined;
          throw s3Error('ConnectionClosed', 0, key);
        }
        const source = client.sourceOf(data);
        const bytes =
          source !== undefined
            ? source
            : data instanceof Uint8Array
              ? data
              : new Uint8Array(await (data as Blob).arrayBuffer());
        // Bun respells the type on the wire, a charset on text among it: `bunTypeOf`.
        const type = options?.type && Bun.file('/', { type: options.type }).type;
        store.set(key, { bytes, type, etag: `"${md5Of(bytes)}"` });
        if (lost === 'write-after') {
          client.loseAnswerOf = undefined;
          throw s3Error('ConnectionClosed', 0, key);
        }
        return bytes.byteLength;
      },
      async arrayBuffer() {
        if (client.failReadWith !== undefined) throw client.failReadWith;
        if (client.failBodyWith !== undefined) throw client.failBodyWith;
        const entry = store.get(key);
        // Reads the way the provider does: a GET on a key that is not there is a 404, and the
        // driver is expected to have gated it behind exists() before ever getting here.
        if (entry === undefined) throw objectNotFound(FAKE_DISK, key);
        return new Uint8Array(entry.bytes).buffer;
      },
      async exists() {
        if (client.failReadWith !== undefined) throw client.failReadWith;
        return store.has(key);
      },
      async delete() {
        // Shaped like the real thing: an `S3Error` is a plain Error with `name: 'S3Error'`, a
        // provider `code` and a status. Deliberately NOT a StorageError — the driver has to
        // classify a rejection it never authored, which is the only kind a provider hands back.
        if (client.absentDeleteFor === key) throw s3Error('NoSuchKey', 404, key);
        if (client.failDeleteFor === key) throw s3Error('AccessDenied', 403, key);
        store.delete(key);
      },
      stream() {
        // Bun's raises the provider's refusal from the first read, an absent key's too (1.5.0, live).
        const refusal = client.failReadWith ?? client.failBodyWith;
        const bytes = store.get(key)?.bytes;
        return new ReadableStream<Uint8Array>({
          start(controller) {
            if (refusal !== undefined) return controller.error(refusal);
            if (bytes === undefined) return controller.error(objectNotFound(FAKE_DISK, key));
            controller.enqueue(bytes);
            controller.close();
          },
        });
      },
      slice(begin, end) {
        const window = store.get(key)?.bytes.slice(begin, end) ?? new Uint8Array();
        return { stream: () => new Blob([window]).stream() };
      },
      async stat(): Promise<S3StatLike> {
        if (client.failReadWith !== undefined) throw client.failReadWith;
        const statRefused = client.failStatFor === undefined || client.failStatFor === key;
        if (client.failStatWith !== undefined && statRefused) throw client.failStatWith;
        const entry = store.get(key);
        if (entry === undefined) throw objectNotFound(FAKE_DISK, key);
        return {
          size: entry.bytes.byteLength,
          type: entry.type,
          etag: entry.etag,
          lastModified: entry.lastModified,
        };
      },
      presign(options) {
        client.presignCalls.push({ key, options });
        return `https://fake.example/${key}?signed`;
      },
    };
    this.fileKeys.set(handle, key);
    return handle;
  }

  async list(input: ListCall): Promise<S3ListResultLike> {
    this.listCalls.push(input);
    if (this.failListWith !== undefined) throw this.failListWith;
    return this.listResult;
  }
}

export const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);
export const textOf = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

/** The error code a call answered with, or how it failed to answer with one. */
export function codeOf(caught: unknown): string {
  return isStorageError(caught) ? caught.code : `not-a-storage-error: ${String(caught)}`;
}

/** The thrown value itself, where the assertion is about its `cause`/`fix` and not just its code. */
export async function catchError(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
    return undefined;
  } catch (error) {
    return error;
  }
}
