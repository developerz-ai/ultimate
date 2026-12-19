// Single responsibility: prove a Resend webhook came from Resend. Resend signs with Svix, which IS
// the Standard Webhooks symmetric scheme under `svix-*` header names — so the mac and the window are
// `@ultimat3/jobs`' `standardWebhooks()`, one implementation.
//
// This file keeps only what is Resend's: the secret's shape refused at boot, the header shapes,
// and the `X_MAIL_EVENT_UNVERIFIED` reasons (`unsigned`, `signature`, `stale`) a refusal is
// reported as.

import { type Clock, ConfigInvalidError, isUltimateError } from '@ultimat3/core';
import { standardWebhooks } from '@ultimat3/jobs';
import { deliveryEventUnverified } from './delivery-event-errors';

/** Svix's own default, and the replay bound every Svix sender already assumes. */
export const DEFAULT_SVIX_TOLERANCE_MS = 300_000;

/** Svix's `whsec_` prefix. Stripped by pattern: the prefix is public, the rest is the key. */
const SECRET_PREFIX = /^whsec_/;
/** Svix ids are `msg_<base62>`; a bound keeps a pathological header out of the mac input. */
const SVIX_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SVIX_TIMESTAMP = /^\d{1,12}$/;

export interface SvixHeaders {
  readonly id: string | null;
  readonly timestamp: string | null;
  readonly signature: string | null;
}

/** The key bytes of a `whsec_<base64>` secret — synchronous, so a bad one is refused at construction. */
export function svixSecretBytes(secret: string): Uint8Array<ArrayBuffer> {
  const encoded = secret.replace(SECRET_PREFIX, '');
  let bytes: Uint8Array<ArrayBuffer> | undefined;
  try {
    bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
  } catch {
    bytes = undefined;
  }
  if (bytes === undefined || bytes.byteLength < 16) {
    throw new ConfigInvalidError({
      cause:
        'the Resend webhook secret is not a whsec_<base64> signing secret of at least 16 bytes',
      fix: "resendEventReceiver({ secret: env.RESEND_WEBHOOK_SECRET }) — with the endpoint's whsec_ signing secret from https://resend.com/webhooks",
    });
  }
  return bytes;
}

/** The key bytes behind each key `svixKey` built — the mac takes the bytes, the callers hold the key. */
const keyBytes = new WeakMap<CryptoKey, Uint8Array<ArrayBuffer>>();

export async function svixKey(bytes: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  // A copy taken before the await: the caller's buffer is theirs to clear, the key's bytes are not.
  const own = bytes.slice();
  const key = await crypto.subtle.importKey('raw', own, { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  keyBytes.set(key, own);
  return key;
}

const SVIX_HEADERS = { id: 'svix-id', timestamp: 'svix-timestamp', signature: 'svix-signature' };

function base64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export interface SvixVerifyOptions {
  readonly key: CryptoKey;
  readonly toleranceMs: number;
  readonly clock?: Clock | undefined;
}

/** Resolves when the delivery is authentic and fresh; rejects `X_MAIL_EVENT_UNVERIFIED` otherwise. */
export async function verifySvix(
  headers: SvixHeaders,
  body: string,
  options: SvixVerifyOptions,
): Promise<{ readonly eventId: string }> {
  const { id, timestamp, signature } = headers;
  if (id === null || timestamp === null || signature === null) {
    throw deliveryEventUnverified('resend', 'unsigned');
  }
  if (!SVIX_ID.test(id) || !SVIX_TIMESTAMP.test(timestamp)) {
    throw deliveryEventUnverified('resend', 'signature');
  }
  const bytes = keyBytes.get(options.key);
  if (bytes === undefined) {
    throw new ConfigInvalidError({
      cause:
        'verifySvix was handed a CryptoKey svixKey() did not build, so its key bytes are unknown',
      fix: 'svixKey(svixSecretBytes(options.secret))   // pass this as key: the one way a Resend receiver builds its key',
    });
  }
  const verify = standardWebhooks({
    secret: base64(bytes),
    headerNames: SVIX_HEADERS,
    toleranceSeconds: options.toleranceMs / 1_000,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    event: (delivery) => ({ eventId: delivery.id ?? id, payload: null }),
  });
  const url = new URL('https://resend.invalid/webhook');
  const encoded = new TextEncoder().encode(body);
  const request = new Headers({
    'svix-id': id,
    'svix-timestamp': timestamp,
    'svix-signature': signature,
  });
  try {
    const event = await verify({
      bytes: encoded,
      headers: request,
      params: {},
      url,
      request: () => new Request(url, { method: 'POST', headers: request, body: encoded }),
    });
    return { eventId: 'eventId' in event ? event.eventId : id };
  } catch (error) {
    // The scheme's http codes, in this package's words: a forgery or a replay, never a 401 shape.
    if (isUltimateError(error) && error.code === 'X_WEBHOOK_SIGNATURE_STALE') {
      throw deliveryEventUnverified('resend', 'stale');
    }
    if (isUltimateError(error) && error.code === 'X_WEBHOOK_SIGNATURE_INVALID') {
      throw deliveryEventUnverified('resend', 'signature');
    }
    throw error;
  }
}
