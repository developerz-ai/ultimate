export const PWA_OWNED_ERROR_CODES = [
  'X_PWA_PUSH_PAYLOAD_TOO_LARGE',
  'X_PWA_PUSH_SUBSCRIPTION_INVALID',
  'X_PWA_PUSH_HOST_UNLISTED',
  'X_PWA_PUSH_ENDPOINT_HELD',
  'X_PWA_PUSH_SUBSCRIPTION_CONFLICT',
] as const;

/** One unconditional call, so a second package claiming one of pwa's codes throws */
export const PWA_ERROR_TITLES: Readonly<Record<PwaOwnedErrorCode, string>> = {
  X_PWA_PUSH_PAYLOAD_TOO_LARGE: 'the push message does not fit one 406-byte record',
  X_PWA_PUSH_SUBSCRIPTION_INVALID: 'the push subscription is not one a browser produced',
  X_PWA_PUSH_HOST_UNLISTED: 'the push endpoint is not on a push service this app sends to',
  X_PWA_PUSH_ENDPOINT_HELD: 'the push endpoint is held by another person',
  X_PWA_PUSH_SUBSCRIPTION_CONFLICT: 'another actor holds this push endpoint already',
} as const;

// One unconditional call, so a second package claiming one of pwa's codes throws
export const registerErrorRetry = /*: <PwaOwnedErrorCode>*/ ({
  X_PWA_PAYLOAD_TOO_LARGE: 'terminal',
  X_PWA_PUSH_SUBSCRIPTION_INVALID: 'terminal',
  X_PWA_PUSH_HOST_UNLISTED: 'terminal',
  X_PWA_PUSH_ENDPOINT_HELD: 'terminal',
  X_PWA_PUSH_SUBSCRIPTION_CONFLICT: 'terminal',
  X_PWA_VAPID_KEY_MISSING: 'terminal',
  X_PWA_VAPID_KEY_INVALID: 'terminal',
  X_PWA_PUSH_UNCONFIGURED: 'terminal',
}) as const;

/** An endpoint that another actor already holds as its subscription. The store refuses to
 * re-home it, so an actor can never overwrite someone else's push endpoint and its keys —
 * delivery still goes to whoever created the row. Only an owner may refresh its keys; an
 * endpoint no one holds can be re-registered.
 */
export class PwaPushHostHeldError extends UltimateError {
  static readonly code = 'X_PWA_PUSH_ENDPOINT_HELD' as const;
  constructor(input: { endpoint: string; actorId: string }) {
    super({
      code: PwaPushHostHeldError.code,
      cause: `endpoint ${input.endpoint} is already subscribed for actor ${input.actorId}; only that actor may refresh its keys`,
      fix: `pushSubscribe({ endpoint, keys: { p256dh, auth } })   # the owner refreshes its own keys on this endpoint; remove(endpoint, actorId) only for rows that actor holds`,
      meta: { endpoint: input.endpoint, actorId: input.actorId },
    });
  }
}

/** An endpoint that another actor already holds as its subscription. The store refuses to
 * re-home it, so an actor can never overwrite someone else's push endpoint and its keys —
 * delivery still goes to whoever created the row. Only an owner may refresh its keys; an
 * endpoint no one holds can be re-registered.
 */
export class PwaPushSubscriptionConflictError extends UltimateError {
  static readonly code = 'X_PWA_PUSH_SUBSCRIPTION_CONFLICT' as const;
  constructor(input: { endpoint: string; actorId: string }) {
    super({
      code: PwaPushSubscriptionConflictError.code,
      cause: `endpoint ${input.endpoint} is already subscribed for actor ${input.actorId}; only that actor may refresh its keys`,
      fix: `pushSubscribe({ endpoint, keys: { p256dh, auth } })   # the owner refreshes its own keys on this endpoint; remove(endpoint, actorId) only for rows that actor holds`,
      meta: { endpoint: input.endpoint, actorId: input.actorId },
    });
  }
}
