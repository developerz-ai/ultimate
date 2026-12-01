// Single responsibility: one notification to EVERY device of one person. Renders the payload's
// catalog keys in each subscription's own locale, sends each one, deletes the dead, and reports
// the rest — throwing only when a retry could change the answer.
//
// `webPush()` is the shape `@ultimat3/notify`'s `pushChannel({ pusher })` takes, declared there
// structurally (notify cannot import this package: same tier), so `notify(user, …)` reaches every
// subscription that user holds with no glue in the app.

import { isUltimateError, logger, renderThrowable } from '@ultimat3/core';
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

/**
 * Every subscription of `actorId`, in endpoint order. A refusal that a retry cannot cure is logged
 * with its code and fix and counted; a failure a retry CAN cure (`X_PWA_PUSH_FAILED`) is rethrown
 * AFTER every other device was tried, so one flaky push service does not hold back the rest — and
 * on the retry the devices that did receive it get it again. A notification with a `tag` replaces
 * itself on those devices; one without shows twice, which is why a notifier should always set one.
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
): Promise<PushReport> {
  const runtime = webPushRuntime('pushToActor');
  const subscriptions = await runtime.store.listFor(actorId);
  let delivered = 0;
  let refused = 0;
  /** Dead as read — counted in `removed` — or unsendable, to delete once every send is done. */
  const dead = new Set<PushSubscriptionRecord>();
  const unsendable: PushSubscriptionRecord[] = [];
  const { store } = runtime;
  const removeAsRead = (row: PushSubscriptionRecord): Promise<boolean> =>
    store.removeExact === undefined
      ? store.remove(row.endpoint, row.actorId)
      : store.removeExact(row);
  const deleted = new Set<string>();
  let removed = 0;
  // One at a time, in endpoint order: the same lock order on every call, so two senders never
  // deadlock on each other's rows.
  const cleanUp = async (): Promise<void> => {
    for (const row of [...dead, ...unsendable].sort(byEndpoint)) {
      if (!(await removeAsRead(row))) continue;
      deleted.add(row.endpoint);
      if (dead.has(row)) removed += 1;
    }
  };
  let retry: unknown;
  try {
    for (const subscription of subscriptions) {
      if (subscriptionState(subscription, null, runtime.clock) === 'expired') {
        dead.add(subscription);
        continue;
      }
      const rendered = renderPushPayload(
        notification,
        subscription.locale,
        runtime.translate(subscription.locale),
      );
      for (const warning of rendered.warnings) logger.warn('pwa.push.render', { warning });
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
        if (outcome.kind === 'gone') dead.add(subscription);
        else delivered += 1;
      } catch (error) {
        if (isUltimateError(error) && error.code === 'X_PWA_PUSH_FAILED') {
          retry ??= error;
          continue;
        }
        if (!isUltimateError(error)) throw error;
        refused += 1;
        // A stored subscription no send will ever reach is deleted, so the next notification does
        // not pay for it again: a malformed key, a host this app does not send to. A 401/403 is NOT
        // one: it is what a push service answers a fault in OUR token (a `subject` it refuses, a
        // skewed clock) as well as a rotated key, and deleting on it unsubscribed every device a
        // send reached. Kept; a browser under an old key replaces its own (`subscribeToPush`).
        if (
          error.code === 'X_PWA_PUSH_SUBSCRIPTION_INVALID' ||
          error.code === 'X_PWA_PUSH_HOST_UNLISTED'
        ) {
          unsendable.push(subscription);
        }
        logger.error('pwa.push.refused', { code: error.code, cause: error.cause, fix: error.fix });
      }
    }
  } catch (error) {
    // An unexpected throw (a translator, the caller's abort) still deletes what was found dead,
    // as every row was deleted where it was found before cleanup moved after the sends. The
    // original error is the one rethrown; a cleanup failure beside it is logged, never masks it.
    await cleanUp().catch((cleanup: unknown) => {
      logger.error('pwa.push.cleanup', { detail: renderThrowable(cleanup) });
    });
    throw error;
  }
  await cleanUp();
  if (retry !== undefined) throw retry;
  // Filled in endpoint order by `cleanUp`, never re-read from `subscriptions`: a store may hand
  // back an array it mutates on delete.
  const removedEndpoints = [...deleted];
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
