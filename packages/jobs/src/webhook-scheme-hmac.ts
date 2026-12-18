// `hmacSignature({ header, secret, algorithm, encoding, … })`: the vendor-neutral HMAC scheme most
// webhook senders use (GitHub, Slack, Shopify-style), as a `verify` for `webhookReceiver()`. The
// event (id, org, payload) is the app's `event` mapping: no vendor's meaning ships (axiom 8).
//
// The mac is compared in constant time under every secret of a rotation list; with a timestamp
// header the timestamp is INSIDE the signed content and the window is checked after the mac.

import type { Clock, HmacAlgorithm, HmacInput } from '@ultimat3/core';
import { hmac, timingSafeEqual } from '@ultimat3/core';
import type { JsonValue } from '@ultimat3/schema';
import type { DeliveryEvent, SchemeVerify } from './webhook-schemes';
import {
  assertFresh,
  schemeConfigInvalid,
  schemeInvalid,
  schemeSecrets,
  schemeTolerance,
  signedDelivery,
  TIMESTAMP_SECONDS,
} from './webhook-schemes';

export interface HmacSignatureOptions<P extends JsonValue> {
  /** The header carrying the mac, e.g. `x-hub-signature-256`. */
  readonly header: string;
  /** The shared secret, or the list a rotation keeps live — any one verifies. */
  readonly secret: string | readonly string[];
  readonly algorithm: HmacAlgorithm;
  readonly encoding: 'hex' | 'base64';
  /** What precedes the mac in the header (`sha256=`, `v0=`). Compared, never stripped. */
  readonly prefix?: string;
  /** The header carrying the unix-seconds timestamp the mac covers. Unset: no window. */
  readonly timestampHeader?: string;
  /** The replay window, either way. Default 300. Only with `timestampHeader`. */
  readonly toleranceSeconds?: number;
  /**
   * What the mac covers, given the timestamp. Default with `timestampHeader`:
   * `<timestamp>.<body>`; without one the body alone (and this is never called). It must contain
   * the timestamp — probed at construction, `X_CONFIG_INVALID` otherwise.
   */
  readonly signedContent?: (parts: {
    readonly timestamp: string;
    readonly bytes: Uint8Array;
  }) => HmacInput | readonly HmacInput[];
  readonly clock?: Clock;
  /** The app's half: the event this verified delivery is. */
  readonly event: DeliveryEvent<P>;
}

type SignedContent = NonNullable<HmacSignatureOptions<JsonValue>['signedContent']>;

/** A timestamp no real delivery carries, so finding it in the output is the function using it. */
const PROBE_TIMESTAMP = '4102444800';

/**
 * The window holds only a timestamp the mac covers: one left out of `signedContent` is a header
 * the sender's attacker sets, so a captured delivery replays under any fresh one. Probed once, at
 * construction, on an empty body.
 */
function assertCoversTimestamp(signedContent: SignedContent, timestampHeader: string): void {
  const out = signedContent({ timestamp: PROBE_TIMESTAMP, bytes: new Uint8Array(0) });
  const parts: readonly HmacInput[] =
    typeof out === 'string' || out instanceof Uint8Array ? [out] : out;
  const text = parts
    .map((part) => (typeof part === 'string' ? part : new TextDecoder().decode(part)))
    .join('');
  if (text.includes(PROBE_TIMESTAMP)) return;
  throw schemeConfigInvalid(
    'hmacSignature',
    `declares timestampHeader ${timestampHeader} but its signedContent leaves the timestamp out of the mac, so a captured delivery replays under any fresh ${timestampHeader}`,
    "return the timestamp inside signedContent as text, e.g. signedContent: ({ timestamp, bytes }) => [timestamp, '.', bytes] (the check looks for its digits, so a vendor signing it only hashed or as binary is refused too: for one, drop timestampHeader and hold the window in your event mapping) — or drop timestampHeader when the vendor signs no timestamp",
  );
}

export function hmacSignature<P extends JsonValue = JsonValue>(
  options: HmacSignatureOptions<P>,
): SchemeVerify<P> {
  const secrets = schemeSecrets('hmacSignature', options.secret);
  const { timestampHeader } = options;
  if (timestampHeader === undefined && options.toleranceSeconds !== undefined) {
    throw schemeConfigInvalid(
      'hmacSignature',
      'declares toleranceSeconds and no timestampHeader, so there is no signed time to hold a window to',
      "hmacSignature({ …, timestampHeader: 'x-vendor-timestamp', toleranceSeconds: 300 }) — or drop toleranceSeconds when the vendor signs no timestamp",
    );
  }
  const tolerance = schemeTolerance('hmacSignature', options.toleranceSeconds);
  const prefix = options.prefix ?? '';
  const signedContent =
    options.signedContent ??
    ((parts: { readonly timestamp: string; readonly bytes: Uint8Array }) => [
      `${parts.timestamp}.`,
      parts.bytes,
    ]);

  if (timestampHeader !== undefined) assertCoversTimestamp(signedContent, timestampHeader);

  return async (inbound) => {
    const given = inbound.headers.get(options.header) ?? '';
    if (given === '') {
      throw schemeInvalid('hmacSignature', inbound, `the request carried no ${options.header}`);
    }
    let timestamp: string | undefined;
    if (timestampHeader !== undefined) {
      timestamp = inbound.headers.get(timestampHeader) ?? '';
      if (!TIMESTAMP_SECONDS.test(timestamp)) {
        throw schemeInvalid(
          'hmacSignature',
          inbound,
          `${timestampHeader} is not a unix timestamp in seconds`,
        );
      }
    }
    const content =
      timestamp === undefined ? inbound.bytes : signedContent({ timestamp, bytes: inbound.bytes });
    let matched = false;
    // Every secret is tried, even after a match: which one matched is not worth a timing signal.
    for (const secret of secrets) {
      const expected = `${prefix}${hmac(options.algorithm, secret, content, options.encoding)}`;
      if (timingSafeEqual(expected, given)) matched = true;
    }
    if (!matched) {
      throw schemeInvalid(
        'hmacSignature',
        inbound,
        `no ${options.encoding} ${options.algorithm} mac${prefix === '' ? '' : ` behind the "${prefix}" prefix`} under the ${secrets.length} configured secret(s) matches`,
      );
    }
    const timestampSeconds = timestamp === undefined ? undefined : Number(timestamp);
    if (timestampSeconds !== undefined) {
      assertFresh('hmacSignature', inbound, timestampSeconds, tolerance, options.clock);
    }
    return options.event(
      signedDelivery(inbound, timestampSeconds === undefined ? {} : { timestampSeconds }),
    );
  };
}
