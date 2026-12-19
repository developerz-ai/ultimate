// `standardWebhooks({ secret })`: the Standard Webhooks symmetric scheme (standardwebhooks.com,
// the one Svix senders use) as a `verify` for `webhookReceiver()`. Only `v1` is read — asymmetric
// `v2a` is not shipped. The signed `webhook-id` is the default eventId, so a captured signature
// never replays under a fresh id.
//
// `webhook-signature` is a space list of
// `v1,<base64 HMAC-SHA256(key, "<webhook-id>.<webhook-timestamp>.<body>")>`; the key is the base64
// after `whsec_`.

import type { Clock } from '@ultimat3/core';
import { hmac, timingSafeEqual } from '@ultimat3/core';
import { HttpError } from '@ultimat3/http';
import type { JsonValue } from '@ultimat3/schema';
import type { ReceivedEvent } from './webhook-receiver-types';
import type { DeliveryEvent, SchemeVerify, SignedDelivery } from './webhook-schemes';
import {
  assertFresh,
  schemeConfigInvalid,
  schemeInvalid,
  schemeSecrets,
  schemeTolerance,
  signedDelivery,
  TIMESTAMP_SECONDS,
} from './webhook-schemes';

export interface StandardWebhooksOptions<P extends JsonValue> {
  /** `whsec_<base64>` (the prefix optional), or the list a rotation keeps live. */
  readonly secret: string | readonly string[];
  /**
   * The three header names. Default `webhook-id` / `webhook-timestamp` / `webhook-signature`, the
   * spec's; a Svix sender writes `svix-id` / `svix-timestamp` / `svix-signature`.
   */
  readonly headerNames?: StandardWebhookHeaders;
  /** The replay window, either way, in seconds (fractions allowed). Default 300 — the reference libraries' own. */
  readonly toleranceSeconds?: number;
  readonly clock?: Clock;
  /**
   * The app's half. Default: `eventId` the signed `webhook-id`, `payload` the JSON body, `topic`
   * its `type` when a string. A receiver with an org tenant maps its own, naming `orgId`.
   */
  readonly event?: DeliveryEvent<P>;
}

export interface StandardWebhookHeaders {
  readonly id: string;
  readonly timestamp: string;
  readonly signature: string;
}

const SPEC_HEADERS: StandardWebhookHeaders = {
  id: 'webhook-id',
  timestamp: 'webhook-timestamp',
  signature: 'webhook-signature',
};

const SECRET_PREFIX = 'whsec_';

/** The key bytes of one secret, refused at construction when there are none to key a mac with. */
function keyOf(secret: string): Uint8Array {
  const trimmed = secret.trim();
  const encoded = trimmed.startsWith(SECRET_PREFIX) ? trimmed.slice(SECRET_PREFIX.length) : trimmed;
  let key: Uint8Array | undefined;
  try {
    key = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
  } catch {
    key = undefined;
  }
  if (key !== undefined && key.byteLength > 0) return key;
  throw schemeConfigInvalid(
    'standardWebhooks',
    'was given a secret that is not whsec_<base64> with at least one byte of key',
    "standardWebhooks({ secret: process.env.VENDOR_WEBHOOK_SECRET ?? '' }) with VENDOR_WEBHOOK_SECRET the endpoint's whsec_ signing secret, copied whole from the sender dashboard",
  );
}

/** The default mapping — only for a JSON body, the only kind the spec's payloads are. */
function defaultEvent(delivery: SignedDelivery): ReceivedEvent<JsonValue> {
  const { json } = delivery;
  if (json === undefined) {
    throw new HttpError({
      code: 'X_BODY_INVALID',
      cause: `${delivery.inbound.url.pathname} verified a Standard Webhooks delivery whose body is not JSON`,
      fix: 'standardWebhooks({ secret, event: (delivery) => ({ eventId: delivery.id ?? "", payload: delivery.text }) }) — map a non-JSON body yourself',
    });
  }
  // `Array.isArray` does not narrow a READONLY array out of the union, so the object is named.
  const type =
    typeof json === 'object' && json !== null && !Array.isArray(json)
      ? (json as { readonly [key: string]: JsonValue })['type']
      : undefined;
  return {
    eventId: delivery.id ?? '',
    topic: typeof type === 'string' ? type : undefined,
    payload: json,
  };
}

/**
 * A typed payload takes an `event` that builds it: the default mapping answers whatever JSON the
 * sender signed, so without one the payload is `JsonValue` — never a `P` nothing checked.
 */
export function standardWebhooks(
  options: StandardWebhooksOptions<JsonValue> & { readonly event?: undefined },
): SchemeVerify<JsonValue>;
export function standardWebhooks<P extends JsonValue>(
  options: StandardWebhooksOptions<P> & { readonly event: DeliveryEvent<P> },
): SchemeVerify<P>;
export function standardWebhooks<P extends JsonValue>(
  options: StandardWebhooksOptions<P>,
): SchemeVerify<P> | SchemeVerify<JsonValue> {
  const keys = schemeSecrets('standardWebhooks', options.secret).map(keyOf);
  const tolerance = schemeTolerance('standardWebhooks', options.toleranceSeconds);
  const event: DeliveryEvent<P> | DeliveryEvent<JsonValue> = options.event ?? defaultEvent;
  const names = options.headerNames ?? SPEC_HEADERS;

  return async (inbound) => {
    const id = inbound.headers.get(names.id) ?? '';
    const timestamp = inbound.headers.get(names.timestamp) ?? '';
    const signature = inbound.headers.get(names.signature) ?? '';
    if (id === '' || signature === '' || !TIMESTAMP_SECONDS.test(timestamp)) {
      throw schemeInvalid(
        'standardWebhooks',
        inbound,
        `${names.id}, ${names.timestamp} (unix seconds) and ${names.signature} are each required`,
      );
    }
    const given = signature
      .split(' ')
      .filter((entry) => entry.startsWith('v1,'))
      .map((entry) => entry.slice(3));
    let matched = false;
    // Every key against every listed mac, no early exit: where a match sits leaks nothing.
    for (const key of keys) {
      const expected = hmac('sha256', key, [`${id}.${timestamp}.`, inbound.bytes], 'base64');
      for (const candidate of given) if (timingSafeEqual(expected, candidate)) matched = true;
    }
    if (!matched) {
      throw schemeInvalid(
        'standardWebhooks',
        inbound,
        `no v1 signature matches under the ${keys.length} configured secret(s)`,
      );
    }
    const timestampSeconds = Number(timestamp);
    assertFresh('standardWebhooks', inbound, timestampSeconds, tolerance, options.clock);
    return event(signedDelivery(inbound, { timestampSeconds, id }));
  };
}
