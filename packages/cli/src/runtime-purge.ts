// The retention sweep this boot owns: the framework tables that grow with traffic, the `purge()`
// job that empties them and the `task` that fires it hourly.
//
// TWELVE TARGETS, `As of 2026-12-24` — `x_idempotency`, `x_rate_limit`, the `x_auth` limiter's
// table, `x_totp_steps`, `x_sessions` and `x_verifications` (expired rows), `x_notify_deliveries`, `x_notify_inbox`, `x_notify_digests`, `x_job_events`, `x_outbox`
// (published rows) and `x_jobs` (finished rows, with their `x_job_steps`). Counted nowhere in prose but here: this header said
// "three" for two releases after the notify tables joined the boot's DDL, which is how
// `x_notify_inbox` became the one framework table nothing swept — and `x_jobs` was the next one.
//
// WHY here and not in the packages that own the tables: `postgresIdempotencyStore` (tier 3),
// `postgresRateLimitStore` (tier 2) and `postgresAuthLimiter` (tier 2) cannot see each other and
// none of them may import `@ultimat3/jobs`. Boot is the one place that holds all three, which is
// the same reason it is boot that applies their DDL and installs them.
//
// WHY they had no caller at all until now: each store shipped a `purgeExpired()` documented as
// "an app runs this from a `task`" — and a task only ENQUEUES, so there was no job for one to
// enqueue and no app wrote either half. `x_rate_limit` takes one upsert per HTTP request the web
// role serves, assets included, so every deployment the framework produces was accumulating a row
// per source address forever.

import type { PostgresIdempotencyStore } from '@ultimat3/action';
import type { PostgresTotpReplayGuard } from '@ultimat3/auth';
import { purgeAuthLimits } from '@ultimat3/auth';
import type { AppConfig, PgExecutor } from '@ultimat3/core';
import { failureFields, logger } from '@ultimat3/core';
import type { DbClient } from '@ultimat3/db';
import type { PostgresRateLimitStore } from '@ultimat3/http';
import type { EventBus, JobHandle, LeaseStore, PurgeInput, PurgeTarget } from '@ultimat3/jobs';
import {
  DEFAULT_PURGE_CRON,
  eventsPurgeTarget,
  getJob,
  getTask,
  purge,
  task,
} from '@ultimat3/jobs';
import { purgeNotifyDeliveries, purgeNotifyDigests, purgeNotifyInbox } from '@ultimat3/notify';
import type { InboxRetention } from './runtime-notify-retention';
import { NO_INBOX_RETENTION } from './runtime-notify-retention';

/** The durable queue key. Pinned, like every framework-owned job name — rows carry it. */
export const PURGE_JOB_NAME = 'x.purge';
/** The scheduler's key for the same sweep: `lastFiredAt` and the occurrence lock read it. */
export const PURGE_TASK_NAME = 'x.purge.hourly';
/** Held by whoever swept last, for as long as that pass stands: `runtime-purge-fallback.ts`. */
export const SWEEP_LEASE_KEY = 'x.purge.sweep';
/**
 * How long a finished JOB pass stands for. Three of its hourly runs, so one late or retried pass
 * brings no other process in, and a worker or scheduler that is gone is noticed the same morning.
 */
const JOB_PASS_MS = 3 * 60 * 60_000;
/** One holder for every worker, so each pass extends the last one's lease. */
const JOB_PASS_HOLDER = PURGE_JOB_NAME;

/**
 * The stores this boot BUILT, handed over rather than rebuilt here. A second
 * `postgresIdempotencyStore({ executor })` would sweep on the default window even where the boot
 * had configured another — two answers to "how long is a record kept", and the shorter one
 * deletes reservations a retry is still entitled to.
 *
 * The auth limiter is absent on purpose: it does not exist yet at boot. `defineAuth` builds it
 * through the `authLimiter` port's factory, and that happens when the app's modules
 * import — after this. `purgeAuthLimits()` is the seam that reads whatever was built.
 */
export interface RetentionStores {
  /** `undefined` when `runtime.ts` supplied the store: the app's backend is the app's to expire. */
  readonly idempotency: PostgresIdempotencyStore | undefined;
  /** `undefined` for `idempotency`'s reason. */
  readonly rateLimit: PostgresRateLimitStore | undefined;
  /**
   * The guard this boot built for the `totpReplay` port. Unlike the limiter it takes nothing from
   * the app, so it exists here. Passed whenever the boot built it, or `x_totp_steps` keeps a row
   * per second factor for the life of the deployment; `undefined` when `runtime.ts` supplied one.
   */
  readonly totpReplay: PostgresTotpReplayGuard | undefined;
  /**
   * Expired sessions — `sessionsPurgeTarget` over this boot's executor. REQUIRED for `events`'
   * reason: each row left behind carries an address and a user agent.
   */
  readonly sessions: PurgeTarget;
  /**
   * Mailed links past their expiry — `verificationsPurgeTarget` at `auth.verificationRetentionMs`.
   * REQUIRED for `sessions`' reason: each row is the address of somebody who may have no account.
   */
  readonly verifications: PurgeTarget;
  /**
   * The bus this boot installed for `step.waitForEvent`. REQUIRED: `x_job_events` takes a row per
   * publish and `find` only filters an expired one, so a boot that left it out is the table
   * growing for the life of the deployment — which it did until this member existed.
   */
  readonly events: EventBus;
  /**
   * Finished jobs — `jobsPurgeTarget` over this boot's executor, with the app's
   * `jobs.doneRetentionMs` / `jobs.deadRetentionMs`. REQUIRED for `events`' reason: until it
   * existed `x_jobs` and `x_job_steps` kept every job ever run, `mail.send`'s recipient and body
   * among them.
   */
  readonly jobs: PurgeTarget;
  readonly adminAudit?: PurgeTarget | undefined;
  /** Published outbox rows — `outboxPurgeTarget` at `jobs.outboxRetentionMs`. REQUIRED, as `jobs`. */
  readonly outbox: PurgeTarget;
  /**
   * The app's own answer to "how long is an unread message kept", read off the config
   * `startServices` loads (`inboxRetentionOf`). Absent windows mean the inbox is never swept,
   * which is the default and a decision rather than an oversight — see `NotifyConfig` in
   * `@ultimat3/core`.
   */
  readonly inboxRetention?: InboxRetention | undefined;
}

/**
 * The three notify tables, and no store is in `RetentionStores` — deliberately, and for the
 * reason `authTarget` is not either. The `notifyStores` port is `runtime.ts`'s and the boot builds
 * no default (`framework-schema.ts` applies the DDL whether or not one is supplied). So the sweep
 * can only ask,
 * per attempt, what is installed now — `purgeNotifyInbox`/`purgeNotifyDeliveries` answer 0 for a
 * memory store or none at all, which is a boot that made a decision, not a failure.
 */
function notifyTargets(retention: InboxRetention): readonly PurgeTarget[] {
  return [
    {
      name: 'x_notify_deliveries',
      // The job's clock, exactly as `x_rate_limit` below: `at` is written by whichever process took
      // the delivery, so a cutoff computed inside Postgres measures the offset between two clocks
      // rather than the age of the row. The WINDOW is the ledger's own, never named here — one
      // number, beside the statement that reads it.
      purgeExpired: (nowMs: number): Promise<number> => purgeNotifyDeliveries(nowMs),
    },
    {
      name: 'x_notify_inbox',
      purgeExpired: (nowMs: number): Promise<number> =>
        purgeNotifyInbox({
          read: retention.readMs === undefined ? undefined : new Date(nowMs - retention.readMs),
          unread:
            retention.unreadMs === undefined ? undefined : new Date(nowMs - retention.unreadMs),
        }),
    },
    {
      name: 'x_notify_digests',
      // The job's clock, and the store's own window (`postgresDigestStore({ retentionMs })`, a week
      // by default) — a closed window only its dead-lettered flush would ever have drained.
      purgeExpired: (nowMs: number): Promise<number> => purgeNotifyDigests(nowMs),
    },
  ];
}

/**
 * Read per attempt by the job, and emptied by the disposer `installRetentionSweep` returns: a
 * sweep left declared after its boot has stopped must not reach through a closed pool. Module
 * scope for the reason the installed job driver and `installKdfGate` are — a process has one boot at a
 * time, and the registry the job lives in is process-wide too.
 */
let installed: readonly PurgeTarget[] = [];

/** Declared once per process and re-declared only if a `resetJobs()` took it out of the registry. */
let sweep: JobHandle<PurgeInput> | undefined;

/**
 * `x_auth_lockouts` — every credential bucket, one row per key. The target keeps the `x_auth`
 * name it has always reported under: it is what a dashboard and `PurgeReport.swept` already key on.
 */
const authTarget: PurgeTarget = {
  name: 'x_auth',
  // No `nowMs`: a limiter built through the seam holds the clock its host handed it, which is the
  // clock every instant in that table was written from.
  purgeExpired: () => purgeAuthLimits(),
};

/** The sweep over a store this boot built, or none when `runtime.ts` supplied it. */
const own = (target: PurgeTarget | undefined): readonly PurgeTarget[] =>
  target === undefined ? [] : [target];

/**
 * The last target of the pass, and then the word that the pass was made: the fallback sweep of
 * every other process reads this lease. Its failure is logged and never the sweep's — the rows are
 * gone, and what it costs is one more pass that finds nothing.
 */
const andSaySo = (last: PurgeTarget, leases: LeaseStore | undefined): PurgeTarget => ({
  name: last.name,
  purgeExpired: async (nowMs: number): Promise<number> => {
    const removed = await last.purgeExpired(nowMs);
    try {
      const mine = { key: SWEEP_LEASE_KEY, slot: 0, holder: JOB_PASS_HOLDER };
      if (leases !== undefined && !(await leases.renew(mine, JOB_PASS_MS))) {
        await leases.acquire(SWEEP_LEASE_KEY, 1, JOB_PASS_MS, JOB_PASS_HOLDER);
      }
    } catch (error) {
      logger.warn('retention.pass_unrecorded', failureFields(error));
    }
    return removed;
  },
});

/** What this boot's sweep covers now, for a process that sweeps without the job; empty once it stopped. */
export const sweepInstalled = (): readonly PurgeTarget[] => installed;

/** Off by default, including the module load. Only the boot's own database is swept. */
export async function auditRetentionTargetOf(
  executor: PgExecutor,
  db: DbClient,
  config: AppConfig | undefined,
): Promise<PurgeTarget | undefined> {
  const policy = config?.admin;
  if (
    policy === undefined ||
    (policy.auditRetentionMs === undefined &&
      policy.humanAuditRetentionMs === undefined &&
      policy.machineAuditRetentionMs === undefined)
  ) {
    return undefined;
  }
  const { adminAuditPurgeTarget, prepareAdminAuditRetention } = await import(
    '@ultimat3/admin/audit-retention'
  );
  const target = adminAuditPurgeTarget(executor, policy);
  // The index is paid for only where retention is on: here, or beside the writes of a large trail, whose
  // sweep takes no row until it is there.
  await prepareAdminAuditRetention(db);
  return target;
}

function retentionTargets(
  stores: RetentionStores,
  leases: LeaseStore | undefined,
): readonly PurgeTarget[] {
  const { idempotency, rateLimit, totpReplay } = stores;
  return [
    ...own(
      idempotency && {
        name: 'x_idempotency',
        purgeExpired: (): Promise<number> => idempotency.purgeExpired(),
      },
    ),
    ...own(
      rateLimit && {
        name: 'x_rate_limit',
        // The job's clock, not the server's. `last_ms` is written by whichever process took the
        // token, so a purge measured against `now()` in Postgres computes a refill from the offset
        // between two clocks — and against a frozen one it read 20,000,000 seconds of refill and
        // deleted a bucket holding 0 of 4 tokens, which is a free limit reset from the cleanup.
        purgeExpired: (nowMs: number): Promise<number> => rateLimit.purgeExpired(nowMs),
      },
    ),
    authTarget,
    ...own(
      totpReplay && {
        name: 'x_totp_steps',
        // The job's clock: `verifyTotp` derived every step in that table from a process's clock.
        purgeExpired: (nowMs: number): Promise<number> => totpReplay.purgeExpired(nowMs),
      },
    ),
    stores.sessions,
    stores.verifications,
    ...notifyTargets(stores.inboxRetention ?? NO_INBOX_RETENTION),
    // Its own clock, and so no `nowMs`: every instant in that table is the database's.
    eventsPurgeTarget(stores.events),
    ...own(stores.adminAudit),
    // Last: the two widest tables, batched, so every small sweep above has run before they spend
    // the pass. Either order is safe — the outbox sweep takes only PUBLISHED rows, and the `x_jobs`
    // sweep vetoes only a job whose outbox row is still unpublished.
    stores.outbox,
    andSaySo(stores.jobs, leases),
  ];
}

/**
 * Declared lazily and guarded on the registry rather than on a module flag alone: `resetJobs()` /
 * `resetTasks()` empty the registries a test shares with the next boot, and a memoised handle that
 * is no longer seated is one the worker's `getJob` can never find.
 */
function declareSweep(): void {
  if (getJob(PURGE_JOB_NAME) === undefined) {
    sweep = purge({ name: PURGE_JOB_NAME, targets: () => installed });
  }
  const handle = sweep;
  if (handle !== undefined && getTask(PURGE_TASK_NAME) === undefined) {
    task({
      name: PURGE_TASK_NAME,
      cron: DEFAULT_PURGE_CRON,
      // The one zone a framework-shipped schedule may name: an app's business hours are the app's,
      // and a retention sweep has none. `tz` is required by `task()` and never inferred.
      tz: 'UTC',
      // `skip`, the default: a scheduler that was down across four occurrences has four sweeps'
      // worth of expired rows in one table, and one pass removes all of them. Replaying the missed
      // occurrences would be three passes that each delete nothing.
      enqueue: () => [[handle, {}]],
    });
  }
}

/**
 * Put the sweep on the queue's registry and its schedule, and answer the release.
 *
 * The sweep is a `job`, so it needs a `worker` to claim it and a `scheduler` to enqueue it. Where a
 * deployment has neither, its other roles sweep these same targets (`runtime-purge-fallback.ts`);
 * `leases` is how a pass this job finished tells them there is nothing to do.
 */
export function installRetentionSweep(
  stores: RetentionStores,
  leases?: LeaseStore | undefined,
): () => void {
  const mine = retentionTargets(stores, leases);
  installed = mine;
  declareSweep();
  return () => {
    // Only if the slot is still OURS. Two runtimes can share one process — a test harness, or
    // `x shot`'s scratch server beside the one it photographs — and a boot that installed after
    // this one owns the slot now: emptying it there would leave the LIVE boot's hourly sweep
    // deleting nothing, forever, with no error anywhere. Same rule, and the same comment, as
    // `installedRevalidator` in `@ultimat3/render`'s ISR controller.
    if (installed === mine) installed = [];
  };
}
