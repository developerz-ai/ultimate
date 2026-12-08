// Web Push at boot: `pwa.push` read off the one config, the VAPID pair resolved from the boot's
// environment (refused before any service starts), and the runtime installed over the boot's own
// client, joining the open transaction — so `pushSubscribe()`, `pushUnsubscribe()` and `webPush()`
// work in every role with no line of app wiring, and a deploy with no keys never boots.
//
// `@ultimat3/pwa` behind `await import()`: an app with push off — most of them — loads none of it
// into a worker or a migrate pod (`serve-graph.test.ts`), exactly as the nats client is opened.

import type { SessionStore } from '@ultimat3/auth';
import { postgresAuthAdapter } from '@ultimat3/auth';
import type { AppConfig } from '@ultimat3/core';
import { logger, PWA_PUSH_FIX, pushWired } from '@ultimat3/core';
import type { DbClient } from '@ultimat3/db';
import { baseClient, currentTx, dbExecutor } from '@ultimat3/db';
import type { PushSubscriptionStore, ResolvedVapidKeys } from '@ultimat3/pwa';
import type { Env } from './runtime-bindings';

/** `pwa.vapid.subject` when this app's boot owes a push runtime, else `undefined`. */
export function pushSubjectOf(config: AppConfig | undefined): string | undefined {
  const pwa = config?.pwa;
  if (pwa === undefined || !pushWired(pwa)) return undefined;
  // `pushWired` checked the block is there; `defineConfig` checked its subject is one a push
  // service takes (`pwaPushIssues`).
  return pwa.vapid?.subject;
}

export interface PushSelection {
  readonly subject: string;
  readonly resolved: ResolvedVapidKeys;
  /** `pwa.vapid.pushHosts`: push services beyond the built-in list. */
  readonly pushHosts: readonly string[];
}

/**
 * Pure apart from the key check — reads env, dials nothing — so it runs BEFORE the queue, beside
 * the mail driver's selection: a deploy missing `ULTIMATE_VAPID_PRIVATE_KEY` fails on the spot
 * with `X_PWA_VAPID_KEY_MISSING`, not after PGlite started, and never on the first push nobody got.
 */
export async function selectWebPush(
  config: AppConfig | undefined,
  env: Env,
): Promise<PushSelection | undefined> {
  const subject = pushSubjectOf(config);
  if (subject === undefined) {
    const pwa = config?.pwa;
    // Accepted for 26.0.0's sake, and never silent: the app asked for push and gets none.
    if (pwa?.enabled === true && pwa.push) {
      logger.warn('pwa.push unwired', {
        cause:
          'pwa.push is true and pwa.vapid is unset, so no push runtime, handler or key is wired',
        fix: PWA_PUSH_FIX,
      });
    }
    return undefined;
  }
  const { resolveVapidKeys } = await import('@ultimat3/pwa');
  return {
    subject,
    resolved: await resolveVapidKeys(env),
    pushHosts: config?.pwa.vapid?.pushHosts ?? [],
  };
}

/**
 * The open transaction when it was opened on this boot's database — `baseClient()`, read per call:
 * the ambient client `startDb` installed, the replicated pair when a standby is configured — else
 * `client`. A transaction on another database (`withTransaction(fn, { client: shard })`) has no
 * `x_push_subscriptions`, and a row saved there would be one this store never lists.
 */
function bootTxOr(client: DbClient): DbClient {
  const tx = currentTx();
  return tx !== undefined && tx.origin === baseClient() ? tx : client;
}

/**
 * Install the runtime over the boot's client; answers its release. `store` is `runtime.ts`'s
 * `pushSubscriptionStore` port; omitted, the Postgres store on the OPEN TRANSACTION's connection
 * (`bootTxOr`), as the outbox beside it: a subscription saved by an action whose
 * transaction rolls back is gone with the rows the app wrote beside it, and a send's 404/410
 * removal inside a job's transaction commits with the job's own writes. Outside a transaction,
 * the boot's pool.
 */
export async function installAppWebPush(
  selection: PushSelection,
  client: DbClient,
  store?: PushSubscriptionStore,
  sessionStore?: SessionStore,
): Promise<() => void> {
  const { installWebPush, postgresPushSubscriptionStore } = await import('@ultimat3/pwa');
  // The boot's auth adapter reads the ambient `db()` per call, so one built here sees the same
  // sessions as the app; the optional argument lets a caller supply its own.
  const sessions = sessionStore ?? postgresAuthAdapter();
  if (selection.resolved.source === 'development') {
    // Said once per boot: a reader seeing pushes arrive locally must know they are signed with a
    // pair printed in the framework's source, which no deploy accepts.
    logger.info('pwa.push development keys', {
      cause: 'ULTIMATE_VAPID_PUBLIC_KEY and ULTIMATE_VAPID_PRIVATE_KEY are unset',
      fix: 'x vapid create   # before the first deploy; a deployed boot refuses the development pair',
    });
  }
  return installWebPush({
    store: store ?? postgresPushSubscriptionStore({ executor: dbExecutor(() => bootTxOr(client)) }),
    keys: selection.resolved.keys,
    subject: selection.subject,
    pushHosts: selection.pushHosts,
    sessionStore: sessions,
  });
}
