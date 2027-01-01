// Single responsibility: fan out one notification to the selected devices of one person, then
// reconcile dead subscriptions and report which deliveries still need a retry.
//
// `webPush()` is the shape `@ultimat3/notify`'s `pushChannel({ pusher })` takes, declared there
// structurally (notify cannot import this package: same tier), so `notify(user, …)` reaches every
// subscription that user holds with no glue in the app.

import { abandonment, isUltimateError, logger, mapBounded } from '@ultimat3/core';
import type { PushPayload, PushSubscriptionRecord } from './push';
import { renderPushPayload, serializePushMessage, subscriptionState } from './push';
import { webPushRuntime } from './push-runtime';
import type { PushDelivery } from './push-send';
import { sendPushMessage } from './push-send';

/** What a notification says (catalog keys, never text) and how it travels. */
export interface PushNotification extends PushPayload, PushDelivery {}

export interface PushReport {
  readonly delivered: number;
  /** Rows deleted because the push service said 404/410 or the subscription had expired. */
  readonly removed: number;
  /** Refused for good (`X_PWA_PUSH_REJECTED`, a body too large, a malformed key) — logged. */
  readonly refused: number;
  /**
   * Every endpoint the call deleted, in endpoint order: the `removed` ones and any stored endpoint
   * no send can reach. Its length is the total of rows deleted. `pushToActor` always sets it (read
   * it as `report.removedEndpoints ?? []`); it is optional so that a `PushReport` an app built
   * before it existed still compiles.
   */
  readonly removedEndpoints?: readonly string[] | undefined;
}

export interface PushToActorOptions {
  /** Select endpoints from this actor's current subscriptions. Omit for all; `[]` selects none. */
  readonly onlyEndpoints?: readonly string[] | undefined;
  /**
   * Synchronously replace the caller's retry selection once the selected sends settle, even on
   * cancellation. Endpoints are in endpoint order; an empty list clears the previous selection.
   * Keep these capability URLs in trusted state. An unanswered POST may already have been accepted.
   */
  readonly onRetryEndpoints?: ((endpoints: readonly string[]) => void) | undefined;
}

const PUSH_FANOUT_WIDTH = 8;

type DeliveryOutcome =
  | { readonly kind: 'delivered' | 'dead' | 'refused' | 'unsendable' | 'pending' }
  | { readonly kind: 'retry' | 'unattempted'; readonly error: unknown };

/**
 * Send to the selected subscriptions of `actorId` with bounded concurrency. The first retryable
 * failure in endpoint order is rethrown after settlement; permanent refusals are counted.
 *
 * Dead rows are deleted AFTER the last send, never between sends: inside a transaction a delete
 * holds its row lock to the end, and a save of that endpoint would wait on every later request.
 * Each delete names the row as it was read (`removeExact`: actor, keys, expiry), so a browser that
 * re-subscribed meanwhile keeps its subscription; a store without `removeExact` is sent
 * `remove(endpoint, actorId)`, which spares another person's row but not a re-subscribe of the
 * same person. Inside one transaction, push to several people in a stable order (sorted ids), or
 * from a job, where none is open: two transactions deleting each other's rows in opposite orders
 * deadlock, and Postgres aborts one (`40P01`). A rethrown `X_PWA_PUSH_FAILED` carries no report: the rows were still deleted, so a
 * caller keeping rows beside subscriptions reconciles them by listing, outside the transaction.
 */
export async function pushToActor(
  actorId: string,
  notification: PushNotification,
  signal?: AbortSignal,
  options?: PushToActorOptions,
): Promise<PushReport> {
  const runtime = webPushRuntime('pushToActor');
  const { store } = runtime;
  const only = options?.onlyEndpoints === undefined ? undefined : new Set(options.onlyEndpoints);
  const subscriptions = (await store.listFor(actorId))
    .filter((row) => row.actorId === actorId && (only === undefined || only.has(row.endpoint)))
    .sort(byEndpoint);
  const cancellation = (): { readonly error: unknown } | undefined => {
    if (signal?.aborted) return { error: signal.reason };
    const reason = abandonment();
    return reason === undefined ? undefined : { error: reason };
  };

  // Passing the signal to mapBounded would discard results on abort, before active sends settle.
  const outcomes = await mapBounded(
    subscriptions,
    async (subscription): Promise<DeliveryOutcome> => {
      if (subscriptionState(subscription, null, runtime.clock) === 'expired') {
        return { kind: 'dead' };
      }
      if (cancellation() !== undefined) return { kind: 'pending' };
      let rendered: ReturnType<typeof renderPushPayload>;
      try {
        rendered = renderPushPayload(
          notification,
          subscription.locale,
          runtime.translate(subscription.locale),
        );
      } catch (error) {
        // Rendering never reached the sender, even if the translator threw a coded refusal.
        return { kind: 'unattempted', error };
      }
      for (const warning of rendered.warnings) logger.warn('pwa.push.render', { warning });
      if (cancellation() !== undefined) return { kind: 'pending' };
      try {
        const outcome = await sendPushMessage({
          target: subscription,
          plaintext: new TextEncoder().encode(serializePushMessage(rendered)),
          vapid: runtime.signer,
          delivery: notification,
          fetch: runtime.fetch,
          clock: runtime.clock,
          signal,
          pushHosts: runtime.pushHosts,
        });
        return { kind: outcome.kind === 'gone' ? 'dead' : 'delivered' };
      } catch (error) {
        const cancelled = cancellation();
        if (cancelled !== undefined && error === cancelled.error) return { kind: 'pending' };
        if (isUltimateError(error)) {
          switch (error.code) {
            case 'X_PWA_PUSH_FAILED':
              return { kind: 'retry', error };
            case 'X_PWA_PUSH_SUBSCRIPTION_INVALID':
            case 'X_PWA_PUSH_HOST_UNLISTED':
              logger.error('pwa.push.refused', { code: error.code, fix: error.fix });
              return { kind: 'unsendable' };
            case 'X_PWA_PUSH_REJECTED': // A 401/403 can be our token's fault, so keep the row.
            case 'X_PWA_PUSH_PAYLOAD_TOO_LARGE':
              logger.error('pwa.push.refused', { code: error.code, fix: error.fix });
              return { kind: 'refused' };
          }
        }
        if (cancelled !== undefined) return { kind: 'pending' };
        throw error;
      }
    },
    { width: PUSH_FANOUT_WIDTH, settle: 'all' },
  );

  let delivered = 0;
  let removed = 0;
  let refused = 0;
  const removedEndpoints: string[] = [];
  const pending: string[] = [];
  const deletions: { readonly row: PushSubscriptionRecord; readonly dead: boolean }[] = [];
  let retry: { readonly error: unknown } | undefined;
  let unexpected: { readonly error: unknown } | undefined;
  for (const [index, outcome] of outcomes.entries()) {
    const row = subscriptions[index];
    if (row === undefined) continue;
    if (outcome.status === 'rejected') {
      unexpected ??= { error: outcome.reason };
      pending.push(row.endpoint);
      continue;
    }
    switch (outcome.value.kind) {
      case 'delivered':
        delivered += 1;
        break;
      case 'unsendable':
        refused += 1;
        deletions.push({ row, dead: false });
        break;
      case 'dead':
        deletions.push({ row, dead: true });
        break;
      case 'refused':
        refused += 1;
        break;
      case 'retry':
        retry ??= outcome.value;
        pending.push(row.endpoint);
        break;
      case 'unattempted':
        unexpected ??= outcome.value;
        pending.push(row.endpoint);
        break;
      case 'pending':
        pending.push(row.endpoint);
        break;
    }
  }

  const removeAsRead = (row: PushSubscriptionRecord): Promise<boolean> =>
    store.removeExact === undefined
      ? store.remove(row.endpoint, row.actorId)
      : store.removeExact(row);
  let cleanup: { readonly error: unknown } | undefined;
  // Serial deletes in endpoint order keep row lock order stable across concurrent senders.
  try {
    for (const { row, dead } of deletions) {
      if (!(await removeAsRead(row))) continue;
      removedEndpoints.push(row.endpoint);
      if (dead) removed += 1;
    }
  } catch (error) {
    cleanup = { error };
  }
  let observer: { readonly error: unknown } | undefined;
  try {
    options?.onRetryEndpoints?.(Object.freeze(pending));
  } catch (error) {
    observer = { error };
  }
  const primary =
    (pending.length > 0 ? cancellation() : undefined) ?? unexpected ?? retry ?? cleanup ?? observer;
  // Store and observer throws can contain capability URLs. Never log their text.
  if (cleanup !== undefined && primary !== cleanup)
    logger.error('pwa.push.cleanup', {
      code: isUltimateError(cleanup.error) ? cleanup.error.code : 'uncoded',
    });
  if (observer !== undefined && primary !== observer)
    logger.error('pwa.push.retry-observer', {
      code: isUltimateError(observer.error) ? observer.error.code : 'uncoded',
    });
  if (primary !== undefined) throw primary.error;
  return { delivered, removed, refused, removedEndpoints };
}

const byEndpoint = (a: PushSubscriptionRecord, b: PushSubscriptionRecord): number =>
  a.endpoint < b.endpoint ? -1 : a.endpoint > b.endpoint ? 1 : 0;

/** The structural shape `@ultimat3/notify`'s `Pusher` declares. */
export interface WebPusher {
  send(push: {
    readonly to: string;
    readonly message: PushNotification;
    readonly signal: AbortSignal;
  }): Promise<void>;
}

/**
 * The installed runtime as a notify pusher: `pushChannel({ pusher: webPush(), message })`. It
 * reads the runtime per send, so it can be declared at module scope before the boot installs one.
 */
export function webPush(): WebPusher {
  return {
    async send({ to, message, signal }) {
      await pushToActor(to, message, signal);
    },
  };
}
