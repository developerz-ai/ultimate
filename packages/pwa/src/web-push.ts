// Single responsibility: one notification to EVERY device of one person. Renders the payload's
// catalog keys in each subscription's own locale, sends each one, deletes the dead, and reports
// the rest — throwing only when a retry could change the answer.
//\n// `webPush()` is the shape `@ultimat3/notify`'s `pushChannel({ pusher })` takes, declared there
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

/** PushReport represents the result of a `pushToActor` delivery. */
export interface PushReport {
  readonly delivered: number;
  /** Rows deleted because the push service said 404/410 or the subscription had expired. */
  readonly removed: number;
  /** Refused for good (`X_PWA_PUSH_REJECTED`, a body too large, a malformed key) — logged. */
  readonly refused: number;
  /**\n   * Every endpoint the call deleted, in endpoint order: the `removed` ones and any stored endpoint\n   * no send can reach. Its length is the total of rows deleted. `pushToActor` always sets it (read\n   * it as `report.removedEndpoints ?? []`); it is optional so that a `PushReport` an app built\n   * before it existed still compiles.\n   */\n  readonly removedEndpoints?: readonly string[] | undefined;
}

/**\n * Every subscription of `actorId`, in endpoint order. A refusal that a retry cannot cure is logged\n * with its code and fix and counted; a failure a retry CAN cure (`X_PWA_PUSH_FAILED`) is rethrown\n * AFTER every other device was tried, so one flaky push service does not hold back the rest — and\n * on the retry the devices that did receive it get it again. A notification with a `tag` replaces\n * itself on those devices; one without shows twice, which is why a notifier should always set one.\n *\n * Dead rows are deleted AFTER the last send, never between sends: inside a transaction a delete\n * holds its row lock to the end, and a save of that endpoint would wait on every later request.\n * Each delete names the row as it was read (`removeExact`: actor, keys, expiry), so a browser that\n * re-subscribed meanwhile keeps its subscription; a store without `removeExact` is sent\n * `remove(endpoint, actorId)`, which spares another person's row but not a re-subscribe of the\n * same person. Inside one transaction, push to several people in a stable order (sorted ids), or\n * from a job, where none is open: two transactions deleting each other's rows in opposite orders\n * deadlock, and Postgres aborts one (`40P01`). A rethrown `X_PWA_PUSH_FAILED` carries no report: the rows were still deleted, so a\n * caller keeping rows beside subscriptions reconciles them by listing, outside the transaction.\n */\nexport async function pushToActor(\n  actorId: string,\n  notification: PushNotification,\n  signal?: AbortSignal,\n): Promise<PushReport> {\n  const runtime = webPushRuntime('pushToActor');\n  const subscriptions = await runtime.store.listFor(actorId);\n  let delivered = 0;\n  let refused = 0;\n  let retry: unknown;\n  for (const subscription of subscriptions) {\n    if (subscriptionState(subscription, null, runtime.clock) === 'expired') {\n      if (await runtime.store.remove(subscription.endpoint)) removed += 1;\n      continue;\n    }\n    const rendered = renderPushPayload(\n      notification,\n      subscription.locale,\n      runtime.translate(subscription.locale),\n    );\n    for (const warning of rendered.warnings) logger.warn('pwa.push.render', { warning });\n    try {\n      const outcome = await sendPushMessage({\n        target: subscription,\n        plaintext: new TextEncoder().encode(serializePushMessage(rendered)),\n        vapid: runtime.signer,\n        delivery: notification,\n        fetch: runtime.fetch,\n        clock: runtime.clock,\n        signal,\n        pushHosts: runtime.pushHosts,\n      });\n      if (outcome.kind === 'gone') {\n        // Only remove what the keys still match: a refreshed subscription survives a 404/410 on an\n        // older row it replaced — its keys differ from the message this deliver tried. Reading\n        // before deleting keeps `removed` counting endpoints actually removed, never a row this\n        // send did not touch.\n        const held = await runtime.store.get(subscription.endpoint);\n        if (\n          held !== undefined &&\n          held.keys.p256dh === subscription.keys.p256dh &&\n          held.keys.auth === subscription.keys.auth &&\n          (await runtime.store.remove(subscription.endpoint))\n        ) {\n          removed += 1;\n        }\n      } else {\n        delivered += 1;\n      }\n    } catch (error) {\n      if (isUltimateError(error) && error.code === 'X_PWA_PUSH_FAILED') {\n        retry ??= error;\n        continue;\n      }\n      const rendered = renderPushPayload(\n        notification,\n        subscription.locale,\n        runtime.translate(subscription.locale),\n      );
