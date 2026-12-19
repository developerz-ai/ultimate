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
   * What frames the timestamp in the signed content: the mac covers
   * `<before><timestamp><between><body>`. Default `{ before: '', between: '.' }`; Slack is
   * `{ before: 'v0:', between: ':' }`. Framing, never a callback: the verifier places the
   * timestamp itself, so no declaration can leave it out of the mac. Only with `timestampHeader`.
   */
  readonly signedFrame?: { readonly before?: string; readonly between?: string };
  readonly clock?: Clock;
  /** The app's half: the event this verified delivery is. */
  readonly event: DeliveryEvent<P>;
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
  if (timestampHeader === undefined && options.signedFrame !== undefined) {
    throw schemeConfigInvalid(
      'hmacSignature',
      'declares signedFrame and no timestampHeader, so there is no signed timestamp to frame',
      "hmacSignature({ …, timestampHeader: 'x-vendor-timestamp', signedFrame: { before: '', between: '.' } }) — or drop signedFrame when the vendor signs the body alone",
    );
  }
  const before = options.signedFrame?.before ?? '';
  const between = options.signedFrame?.between ?? '.';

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
    const content: HmacInput | readonly HmacInput[] =
      timestamp === undefined ? inbound.bytes : [`${before}${timestamp}${between}`, inbound.bytes];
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
