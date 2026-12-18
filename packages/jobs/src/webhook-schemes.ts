// What the signature-scheme helpers (`hmacSignature`, `standardWebhooks`) share: the verified
// delivery an app maps to its event, the refusals (the http codes every inbound check already
// answers — `X_WEBHOOK_SIGNATURE_INVALID`/`_STALE`, 401), and the window. Mac before window, so
// STALE always means authentic. No header, mac or secret ever reaches a cause.

import type { Clock } from '@ultimat3/core';
import { ConfigInvalidError, liveClock } from '@ultimat3/core';
import { HttpError } from '@ultimat3/http';
import type { JsonValue } from '@ultimat3/schema';
import type { ReceivedEvent, WebhookAnswer, WebhookInbound } from './webhook-receiver-types';

/** The replay window every sender in the wild assumes: five minutes, either direction. */
export const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;

/** A delivery whose signature checked out — everything here is safe to read an event from. */
export interface SignedDelivery {
  /** The bytes the mac covers, exactly as sent. */
  readonly bytes: Uint8Array;
  /** The bytes as strict UTF-8, or `null` when they are not. */
  readonly text: string | null;
  /** `text` parsed as JSON, or `undefined` when it is not JSON. */
  readonly json: JsonValue | undefined;
  /** The signed timestamp (unix seconds), when the scheme carries one. */
  readonly timestampSeconds: number | undefined;
  /** The signed message id (`webhook-id`), when the scheme carries one. */
  readonly id: string | undefined;
  readonly inbound: WebhookInbound;
}

/** The app's half: which event a verified delivery is — its id, org, topic and payload. */
export type DeliveryEvent<P extends JsonValue> = (
  delivery: SignedDelivery,
) => ReceivedEvent<P> | WebhookAnswer | Promise<ReceivedEvent<P> | WebhookAnswer>;

/** What a helper returns: a `verify` for `webhookReceiver({ verify })`, or to call inside one. */
export type SchemeVerify<P extends JsonValue> = (
  inbound: WebhookInbound,
) => Promise<ReceivedEvent<P> | WebhookAnswer>;

export type WebhookScheme = 'hmacSignature' | 'standardWebhooks';

export const schemeInvalid = (scheme: WebhookScheme, inbound: WebhookInbound, reason: string) =>
  new HttpError({
    code: 'X_WEBHOOK_SIGNATURE_INVALID',
    cause: `${inbound.url.pathname} refused an inbound webhook (${scheme}): ${reason}`,
    fix:
      scheme === 'standardWebhooks'
        ? "standardWebhooks({ secret: process.env.VENDOR_WEBHOOK_SECRET ?? '' }) — the endpoint's whsec_ signing secret, re-read from the sender dashboard"
        : 'hmacSignature({ header, secret, algorithm, encoding, prefix }) — compare header, algorithm, encoding, prefix and signedContent with the vendor docs, and re-read the secret from the vendor dashboard',
  });

const stale = (
  scheme: WebhookScheme,
  inbound: WebhookInbound,
  skewMs: number,
  toleranceMs: number,
) =>
  new HttpError({
    code: 'X_WEBHOOK_SIGNATURE_STALE',
    cause: `${inbound.url.pathname} received a valid ${scheme} signature ${skewMs}ms from this clock, and the window is ${toleranceMs}ms`,
    fix: `${scheme}({ …, toleranceSeconds: ${(toleranceMs / 1_000) * 2} }) if the sender queues deliveries for longer — otherwise sync the sending host clock with NTP`,
    meta: { skewMs, toleranceMs },
  });

/** Refused where the helper is written: nothing a sender does can repair a configuration. */
export const schemeConfigInvalid = (scheme: WebhookScheme, cause: string, fix: string) =>
  new ConfigInvalidError({ cause: `${scheme}() ${cause}`, fix, meta: { option: scheme } });

/** Every secret non-empty, at least one — `[current, process.env.OLD]` with OLD unset is refused. */
export function schemeSecrets(scheme: WebhookScheme, secret: unknown): readonly string[] {
  const list: readonly unknown[] = Array.isArray(secret) ? secret : [secret];
  if (list.length > 0 && list.every((entry) => typeof entry === 'string' && entry.length > 0)) {
    return list as readonly string[];
  }
  throw schemeConfigInvalid(
    scheme,
    'was given no usable secret (empty, unset, or an empty list) — a mac under an empty key is one anyone can compute',
    `${scheme}({ secret: process.env.VENDOR_WEBHOOK_SECRET ?? '', … }) with VENDOR_WEBHOOK_SECRET set on the web role to the signing secret the vendor shows`,
  );
}

/** The window, screened at construction: a NaN tolerance would not widen the window, it removes it. */
export function schemeTolerance(scheme: WebhookScheme, seconds: number | undefined): number {
  const value = seconds ?? DEFAULT_WEBHOOK_TOLERANCE_SECONDS;
  if (Number.isFinite(value) && value >= 0) return value;
  throw schemeConfigInvalid(
    scheme,
    'toleranceSeconds is not a finite number of seconds, zero or more',
    `${scheme}({ …, toleranceSeconds: ${DEFAULT_WEBHOOK_TOLERANCE_SECONDS} })`,
  );
}

/** Unix seconds as a sender writes them: digits only, so `1e9` or `-1` never reads as a time. */
export const TIMESTAMP_SECONDS = /^\d{1,12}$/;

/**
 * Called only AFTER the mac matched. Both directions: a clock ahead doubles the replay window.
 * Held in milliseconds, as `verifyWebhookSignature` holds it: a whole-second floor of "now" would
 * stretch the window by up to a second.
 */
export function assertFresh(
  scheme: WebhookScheme,
  inbound: WebhookInbound,
  timestampSeconds: number,
  toleranceSeconds: number,
  clock: Clock | undefined,
): void {
  const skewMs = Math.abs((clock ?? liveClock).now().getTime() - timestampSeconds * 1_000);
  if (skewMs > toleranceSeconds * 1_000) {
    throw stale(scheme, inbound, skewMs, toleranceSeconds * 1_000);
  }
}

/** `fatal`: invalid UTF-8 is `null` text, never replacement characters an id could be read from. */
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function signedDelivery(
  inbound: WebhookInbound,
  facts: { readonly timestampSeconds?: number; readonly id?: string },
): SignedDelivery {
  let text: string | null;
  try {
    text = strictUtf8.decode(inbound.bytes);
  } catch {
    text = null;
  }
  let json: JsonValue | undefined;
  try {
    // JSON.parse only ever builds JSON values: the declared type is the parse's own result.
    json = text === null ? undefined : (JSON.parse(text) as JsonValue);
  } catch {
    json = undefined;
  }
  return {
    bytes: inbound.bytes,
    text,
    json,
    timestampSeconds: facts.timestampSeconds,
    id: facts.id,
    inbound,
  };
}
