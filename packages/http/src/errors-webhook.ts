// What an inbound webhook is refused with: a signature that is wrong, one that is too old, and a
// receiver that holds no secret. The base class and every other code of this package: `errors.ts`.

import { HttpError } from './errors';

/**
 * The inbound delivery is not signed by the holder of this route's secret — a wrong secret, a
 * body something rewrote in transit, or a header this format does not define.
 *
 * 401 rather than 400: the request is well formed and carried a CREDENTIAL, and the credential is
 * what failed. Rather than 403, which means an authenticated caller was refused, and there is no
 * authenticated caller here. `reason` names only what the framework chose — never the signature
 * that arrived, never the secret, and never the body — because a `cause` reaches both the caller
 * and the log store, and a credential in either is a leak wearing a diagnostic's clothes.
 */
export const webhookSignatureInvalid = (
  pathname: string,
  reason: string,
  via: WebhookVerifier = 'verifyWebhookSignature',
): HttpError =>
  new HttpError({
    code: 'X_WEBHOOK_SIGNATURE_INVALID',
    cause: `${pathname} refused an inbound webhook: ${reason}`,
    fix:
      via === 'verifyBodyHmac'
        ? 'verifyBodyHmac({ bytes, secret, given, encoding, prefix }) — compare encoding and prefix with the vendor docs, sign over the exact bytes the vendor names, and re-read the secret from the vendor dashboard'
        : 'verifyWebhookSignature(request, { secret })   // the secret this endpoint was registered under — re-read it from your sender dashboard, and sign each delivery with it',
  });

/** The two inbound checks, named so a refusal's `fix:` is the call its caller made. */
export type WebhookVerifier = 'verifyWebhookSignature' | 'verifyBodyHmac';

/**
 * Signed correctly, and outside the replay window. Its own code because the repair is a different
 * one: a sender's clock, or a delivery being replayed off a capture. Same 401 — the credential is
 * a TIMESTAMPED one, and this is the expiry half of it.
 */
export const webhookSignatureStale = (
  pathname: string,
  skewMs: number,
  toleranceMs: number,
): HttpError =>
  new HttpError({
    code: 'X_WEBHOOK_SIGNATURE_STALE',
    cause: `${pathname} received a valid signature ${skewMs}ms from this clock, and the window is ${toleranceMs}ms`,
    fix: 'verifyWebhookSignature(request, { secret, toleranceMs: 600_000 })   // if the sender queues deliveries for longer than that — otherwise sync the sending host clock with NTP',
    meta: { skewMs, toleranceMs },
  });

/**
 * The receiver holds no secret. Not a weak key — NO key: an HMAC under '' is a mac anyone can
 * compute, so verifying against it accepts every forged delivery. `X_CONFIG_INVALID` because the
 * repair is the route's configuration and nothing a sender does can fix it. `shape` is `typeof`
 * or "an empty string" — never the value, which is a credential when it is one.
 */
export const webhookSecretMissing = (
  shape: string,
  via: WebhookVerifier = 'verifyWebhookSignature',
): HttpError =>
  new HttpError({
    code: 'X_CONFIG_INVALID',
    cause: `${via} was given ${shape} as its secret, and a mac under an empty key is one anyone can compute — every forged delivery would verify`,
    fix:
      via === 'verifyBodyHmac'
        ? "verifyBodyHmac({ bytes, secret: process.env.VENDOR_WEBHOOK_SECRET ?? '', given, encoding }) in the receiver's verify, with VENDOR_WEBHOOK_SECRET set on the web role to the signing secret the vendor shows — an unset variable is then refused here rather than verified against"
        : "verifyWebhookSignature(request, { secret: process.env.WEBHOOK_SECRET ?? '' }) in the receiver's verify, with WEBHOOK_SECRET set in the deployment environment to the signing secret the sender shows for this endpoint — an unset variable is then refused here rather than verified against",
    meta: { option: 'webhook secret' },
  });
