// Single responsibility: the s3 disk's SIGNED requests — the ones `Bun.S3Client` has no option for
// (`x-amz-meta-*`, `Cache-Control`, object lock, a ranged GET read off its own `Content-Range`) —
// built, signed through core's one SigV4 signer and sent with `fetch`.
//
// The endpoint, the addressing style, the region and the credentials are read from the SAME
// `S3DriverOptions` the Bun client is built from, so the two transports of one disk cannot point at
// two buckets.

import {
  type AwsCredentials,
  type Clock,
  ConfigInvalidError,
  EnvMissingError,
  presignAwsUrl,
  renderFixShellArg,
  signAwsRequest,
  systemClock,
  trimTrailingSlashes,
} from '@ultimat3/core';
import { ambientProxyFor } from '@ultimat3/core/outbound';
import type { SignedPart } from './signed-url';

/** The slice of `fetch` this file uses; injected in tests so no socket is ever opened. */
export type S3FetchLike = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body?: Uint8Array<ArrayBuffer> | undefined;
    /** The app-wide egress proxy (`outbound.proxy`), when this endpoint takes it. */
    readonly proxy?: string | undefined;
    /** Bun's own `fetch` option: the body as it was sent, whatever its `Content-Encoding`. */
    readonly decompress?: boolean | undefined;
  },
) => Promise<Response>;

/** Structurally `S3DriverOptions`, so the driver passes its own options through unchanged. */
export interface S3WireOptions {
  readonly bucket: string;
  readonly region?: string | undefined;
  readonly endpoint?: string | undefined;
  readonly forcePathStyle?: boolean | undefined;
  readonly accessKeyIdEnv?: string | undefined;
  readonly secretAccessKeyEnv?: string | undefined;
  readonly sessionTokenEnv?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly fetch?: S3FetchLike | undefined;
  readonly clock?: Clock | undefined;
}

/**
 * What a provider's refusal is read as — the `code`/`message`/`statusCode` triple `Bun.S3Client`'s
 * `S3Error` carries, so `regionMismatch` and `isAbsentObject` classify a signed request's failure
 * exactly as they classify the Bun client's. A plain object: it is never thrown bare, only handed
 * to a coded factory.
 */
export interface S3Refusal {
  readonly name: 'S3Error';
  readonly code: string;
  readonly message: string;
  readonly statusCode: number;
  /** How long the object is, where a 416 says it. */
  readonly objectSize?: number | undefined;
}

export interface S3SignedRequest {
  readonly method: 'GET' | 'HEAD' | 'PUT' | 'POST' | 'DELETE';
  readonly key: string;
  /** A sub-resource such as `retention` — sent and signed as `?retention=`. */
  readonly subresource?: string | undefined;
  /** Query parameters of a multipart call, signed. An empty value is sent as `uploads=`. */
  readonly query?: Readonly<Record<string, string>> | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body?: Uint8Array | undefined;
}

export type S3SignedResult =
  | { readonly ok: true; readonly response: Response }
  | { readonly ok: false; readonly refusal: S3Refusal };

/** One credential reader for both transports: an unset or empty variable is `X_ENV_MISSING`. */
export function requireEnv(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  partner: string,
): string {
  const value = env[name];
  if (value === undefined || value === '') {
    throw new EnvMissingError({
      cause: `${name} is not set, so the s3 disk cannot authenticate`,
      fix: `export ${renderFixShellArg(name, '<the variable cause names>')}='<value>' ${renderFixShellArg(partner, '<its partner>')}='<value>'   # or both in .env or the container's secret store, then re-run`,
      meta: { missing: name },
    });
  }
  return value;
}

/** Where a disk's requests go, and as whom beyond the key pair — resolved ONCE for both transports. */
export interface S3Target {
  readonly endpoint?: string | undefined;
  readonly region?: string | undefined;
  readonly sessionToken?: string | undefined;
}

/** The first of `names` set to something other than `''` — Bun's reading of an unset variable. */
const firstSet = (
  env: Readonly<Record<string, string | undefined>>,
  names: readonly string[],
): string | undefined => {
  for (const name of names) {
    const value = env[name];
    if (value !== undefined && value !== '') return value;
  }
  return undefined;
};

// Older Bun versions do not infer these regions. Supply them to both transports, without
// treating other hyphenated services (such as s3-accelerate) as regional endpoints.
const AWS_LEGACY_REGIONAL_HOST = /(?:^|\.)s3-([a-z]{2}(?:-[a-z]+)+-[0-9]+)\.amazonaws\.com$/;

function legacyAwsRegion(endpoint: string | undefined): string | undefined {
  if (endpoint === undefined || !URL.canParse(endpoint)) return undefined;
  const host = new URL(endpoint).hostname.replace(/\.$/, '');
  return AWS_LEGACY_REGIONAL_HOST.exec(host)?.[1];
}

/**
 * Bun's own defaults, restated so the signed path cannot target another place: an option wins,
 * then `S3_*`, then `AWS_*` — `S3_ENDPOINT`/`AWS_ENDPOINT`, `S3_REGION`/`AWS_REGION`,
 * `S3_SESSION_TOKEN`/`AWS_SESSION_TOKEN` (measured on Bun 1.4.2, and its `S3Options` docs). Read
 * from `options.env ?? process.env`, and `buildClient` hands the result to Bun explicitly, so an
 * injected table governs both transports. Infer legacy AWS regions after configuration, so both
 * transports sign alike across Bun versions. A `sessionTokenEnv` names the one variable to read.
 */
export function resolveS3Target(options: S3WireOptions): S3Target {
  const env = options.env ?? process.env;
  const tokenVar = options.sessionTokenEnv;
  const endpoint = options.endpoint ?? firstSet(env, ['S3_ENDPOINT', 'AWS_ENDPOINT']);
  const region =
    options.region ?? firstSet(env, ['S3_REGION', 'AWS_REGION']) ?? legacyAwsRegion(endpoint);
  const sessionToken =
    tokenVar === undefined
      ? firstSet(env, ['S3_SESSION_TOKEN', 'AWS_SESSION_TOKEN'])
      : firstSet(env, [tokenVar]);
  return {
    ...(endpoint === undefined ? {} : { endpoint }),
    ...(region === undefined ? {} : { region }),
    ...(sessionToken === undefined ? {} : { sessionToken }),
  };
}

/**
 * A PUT URL that signs its `content-length`, which is what `Bun.S3Client.presign` has no option for.
 * The provider recomputes the signature from the header the browser really sent, so the only body
 * this URL lands is one of exactly `contentLength` bytes. A browser sets that header itself.
 */
export async function presignBoundPut(
  options: S3WireOptions,
  key: string,
  contentLength: number,
  expiresInSeconds: number,
  part?: SignedPart | undefined,
): Promise<string> {
  const url = s3ObjectUrl(options, key);
  // A part of an open upload: S3's own UploadPart, its two parameters inside the signature.
  if (part !== undefined) {
    url.searchParams.set('partNumber', String(part.partNumber));
    url.searchParams.set('uploadId', part.uploadId);
  }
  const presigned = await presignAwsUrl({
    method: 'PUT',
    url,
    expiresInSeconds,
    headers: { 'content-length': String(contentLength) },
    credentials: s3Credentials(options),
    region: signingRegion(options),
    service: 's3',
    clock: options.clock ?? systemClock,
  });
  return presigned.url;
}

/** The labels between `s3.` and `.amazonaws.com` of an AWS host: its region, or none. */
const AWS_HOST = /(?:^|\.)s3\.(?:(.+)\.)?amazonaws\.com$/i;
const REGION = /^[a-z0-9-]{1,64}$/;

/**
 * A configured or legacy AWS region is already shared with `Bun.S3Client` by `resolveS3Target`.
 * Otherwise follow Bun's defaults, measured on Bun 1.4.4: no endpoint is `us-east-1`; an AWS host
 * `s3.<region>.amazonaws.com` is that region, bare `s3.amazonaws.com` is `us-east-1`; any other host
 * is `auto` (R2, a gateway). One deviation: Bun reads `s3.dualstack.<region>` as the whole
 * `dualstack.<region>`, which is no region, and this reads the region.
 */
export function signingRegion(options: S3WireOptions): string {
  const { region, endpoint } = resolveS3Target(options);
  if (region !== undefined) return region;
  if (endpoint === undefined) return 'us-east-1';
  const host = URL.canParse(endpoint) ? new URL(endpoint).hostname : '';
  const match = AWS_HOST.exec(host);
  if (match === null) return 'auto';
  const named = match[1];
  if (named === undefined) return 'us-east-1';
  const last = named.split('.').at(-1) ?? '';
  return REGION.test(named) ? named : REGION.test(last) ? last : 'auto';
}

/** Read lazily, at the first signed request — importing or constructing the disk reads nothing. */
export function s3Credentials(options: S3WireOptions): AwsCredentials {
  const env = options.env ?? process.env;
  const idVar = options.accessKeyIdEnv ?? 'S3_ACCESS_KEY_ID';
  const secretVar = options.secretAccessKeyEnv ?? 'S3_SECRET_ACCESS_KEY';
  const { sessionToken } = resolveS3Target(options);
  return {
    accessKeyId: requireEnv(env, idVar, secretVar),
    secretAccessKey: requireEnv(env, secretVar, idVar),
    ...(sessionToken === undefined || sessionToken === '' ? {} : { sessionToken }),
  };
}

/**
 * The bucket's virtual-hosted origin: the bucket goes in front of the endpoint's host, unless the
 * endpoint already names it (`https://media.acct.r2…` stays). ONE builder — `clientTarget` hands
 * it to Bun, `s3ObjectUrl` signs for it — so the two transports cannot address two hosts.
 */
export function bucketHost(endpoint: string, bucket: string): string {
  const base = new URL(endpoint);
  if (base.host.startsWith(`${bucket}.`)) return endpoint;
  return `${base.protocol}//${bucket}.${base.host}`;
}

/**
 * Bun's addressing, restated: path style unless `forcePathStyle` is EXPLICITLY false (Bun's own
 * `virtualHostedStyle` defaults to false), and AWS's regional endpoint when none is configured.
 */
export function s3ObjectUrl(options: S3WireOptions, key: string): URL {
  const target = resolveS3Target(options);
  const endpoint = target.endpoint ?? `https://s3.${target.region ?? 'us-east-1'}.amazonaws.com`;
  const base = new URL(endpoint);
  const path = key.split('/').map(encodeURIComponent).join('/');
  if (options.forcePathStyle === false) {
    const host = new URL(bucketHost(endpoint, options.bucket));
    return new URL(`${host.protocol}//${host.host}/${path}`);
  }
  const prefix = trimTrailingSlashes(base.pathname);
  return new URL(
    `${base.protocol}//${base.host}${prefix}/${encodeURIComponent(options.bucket)}/${path}`,
  );
}

// Uncapped: a key is up to 1,024 bytes and S3 escapes it (`&` is `&amp;`), so a 512-character
// cap dropped a long key's session from `listS3Uploads` and ended its paging at a long
// `NextKeyMarker`. `[^<]*` stops at the next tag, so the match stays linear with no cap.
const XML_FIELD = (name: string): RegExp => new RegExp(`<${name}>([^<]*)</${name}>`);

/** The first `<name>…</name>` of an S3 XML answer — the shapes read here are flat and fixed. */
export function xmlField(xml: string, name: string): string | undefined {
  return XML_FIELD(name).exec(xml)?.[1]?.trim();
}

/** The size a 416 gives: in HTTP's `Content-Range`, or in S3's own element, which AWS sends instead. */
function unsatisfiedSize({ status, headers }: Response, body: string): number | undefined {
  if (status !== 416) return undefined;
  const said = headers.get('content-range') ?? xmlField(body, 'ActualObjectSize') ?? '';
  const size = /^(?:bytes \*\/)?(\d+)$/.exec(said)?.[1];
  return size === undefined ? undefined : Number(size);
}

/** A non-2xx answer as the refusal it is. A HEAD-style empty body still has its status. */
async function refusalOf(response: Response): Promise<S3Refusal> {
  const body = await response.text().catch(() => '');
  const objectSize = unsatisfiedSize(response, body);
  return {
    name: 'S3Error',
    code: xmlField(body, 'Code') ?? `HTTP${response.status}`,
    message: xmlField(body, 'Message') ?? response.statusText,
    statusCode: response.status,
    ...(objectSize === undefined ? {} : { objectSize }),
  };
}

/**
 * Sign and send one request. Resolves with the response or the provider's refusal — never throws
 * for an answer the provider gave, so each caller decides what a refusal means for ITS call. A
 * request with no answer at all (DNS, reset) rejects with whatever `fetch` raised.
 */
export async function sendSigned(
  options: S3WireOptions,
  request: S3SignedRequest,
): Promise<S3SignedResult> {
  // The Bun client's own refusal, for the transport beside it: one disk, one rule.
  if (options.bucket === '') {
    throw new ConfigInvalidError({
      cause: 's3 disk was defined without a bucket',
      fix: "s3Driver({ bucket: 'my-bucket' })   # storage.disks.<name> in app.config.ts",
    });
  }
  const url = s3ObjectUrl(options, request.key);
  if (request.subresource !== undefined) url.search = `${request.subresource}=`;
  for (const [name, value] of Object.entries(request.query ?? {})) {
    url.searchParams.set(name, value);
  }
  const signed = await signAwsRequest({
    method: request.method,
    url,
    headers: request.headers ?? {},
    // The body is in memory and bounded by `maxPutBytes`, so it is hashed and the provider can
    // refuse a body that changed in flight; a read has none.
    payload: { body: request.body ?? new Uint8Array() },
    credentials: s3Credentials(options),
    region: signingRegion(options),
    service: 's3',
    clock: options.clock ?? systemClock,
  });
  const send = options.fetch ?? fetch;
  const body = request.body;
  // Not `outbound()` (the provider's XML refusals, streamed bodies), so the app-wide egress proxy
  // is asked here; an in-cluster endpoint named in `outbound.direct`, or loopback, stays direct.
  const proxy = ambientProxyFor(signed.url);
  const response = await send(signed.url, {
    method: signed.method,
    headers: signed.headers,
    // An object's `Content-Encoding` is the uploader's word: inflated here, 200 bytes are as many
    // gigabytes as they name. It also asks for no coding, so nothing on the way adds one.
    decompress: false,
    ...(proxy === undefined ? {} : { proxy }),
    // `fetch` takes an ArrayBuffer-backed view; only a view over shared memory is copied.
    ...(body === undefined
      ? {}
      : {
          body:
            body.buffer instanceof ArrayBuffer
              ? new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
              : new Uint8Array(body),
        }),
  });
  return response.ok ? { ok: true, response } : { ok: false, refusal: await refusalOf(response) };
}
