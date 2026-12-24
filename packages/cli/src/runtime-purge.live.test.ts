// The boot's two halves against a real server: the limiter an app picks up without asking for it,
// and the sweep that empties the tables it fills. `runtime-purge.test.ts` proves the wiring with stubs
// and can prove nothing about the statements — a purge whose SQL was never executed is a cleanup
// nobody has run, which is exactly the state all three tables shipped in.
//
// Skips unless `TEST_DATABASE_URL` is set — never `DATABASE_URL`, because this file creates and
// drops a database. Locally:
//
//   docker run -d --name x-purge -e POSTGRES_PASSWORD=ultimate -e POSTGRES_USER=ultimate \
//     -e POSTGRES_DB=ultimate -p 55432:5432 postgres:17-alpine
//   TEST_DATABASE_URL=postgres://ultimate:ultimate@127.0.0.1:55432/ultimate \
//     bun test packages/cli/src/runtime-purge.live.test.ts

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs'; // why: Bun has no mkdtemp and no recursive remove.
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { accountKey, defineAuth, memoryAuthAdapter, totpStep } from '@ultimat3/auth';
import { ctxOf, probeDatabaseName, sweepProbeDatabases, systemClock } from '@ultimat3/core';
import { dbExecutor } from '@ultimat3/db';
import type { PurgeReport } from '@ultimat3/jobs';
import { getJob, memoryStepStore, resetJobs, resetTasks, stepRunner } from '@ultimat3/jobs';
import { postgresDeliveryLedger, postgresDigestStore, postgresInboxStore } from '@ultimat3/notify';
import { installNotifyStores, resetNotifyStores } from '@ultimat3/notify/adapter';
import { resolveServices } from './runtime-bindings';
import { PURGE_JOB_NAME, SWEEP_LEASE_KEY } from './runtime-purge';
import { startRetentionFallback } from './runtime-purge-fallback';
import type { RunningServices } from './runtime-services';
import { startServices } from './runtime-services';

const url = Bun.env['TEST_DATABASE_URL'];
const describeLive = url === undefined ? describe.skip : describe;

const BOOT_TIMEOUT_MS = 60_000;
/** Its own database, because the boot applies DDL to it. Never the one `TEST_DATABASE_URL` names. */
const PROBE_DB = probeDatabaseName('x_purge_probe');

let runtime: RunningServices | undefined;
let root: string | undefined;

const probeUrl = (): string => {
  const parsed = new URL(url ?? '');
  parsed.pathname = `/${PROBE_DB}`;
  return parsed.href;
};

const on = async <R = unknown>(
  target: string,
  statement: string,
  values: readonly unknown[] = [],
): Promise<readonly R[]> => {
  const sql = new Bun.SQL(target, { max: 1 });
  try {
    return [...(await sql.unsafe(statement, [...values]))] as R[];
  } finally {
    await sql.end();
  }
};

/** The server-level connection as an executor, for `sweepProbeDatabases`. */
const adminExecutor = {
  query: <R>(text: string, values: readonly unknown[]): Promise<readonly R[]> =>
    on<R>(url ?? '', text, values),
};

const countIn = async (table: string): Promise<number> => {
  const sql = new Bun.SQL(probeUrl(), { max: 1 });
  try {
    const rows = (await sql.unsafe(`select count(*)::int as n from ${table}`, [])) as {
      readonly n: number;
    }[];
    return rows[0]?.n ?? 0;
  } finally {
    await sql.end();
  }
};

/**
 * The boot every role runs, over a database this test owns.
 *
 * `config` is written as a real `app.config.ts`, because that is the ONLY path the inbox windows
 * travel: `startServices` loads it through `loadAppConfig` and reads the windows off. A test that
 * handed the windows to `installRetentionSweep` directly would prove the sweep and not the wiring,
 * and the wiring is the half a config key loses.
 */
async function boot(config?: string): Promise<RunningServices> {
  root = mkdtempSync(join(tmpdir(), 'x-purge-'));
  if (config !== undefined) await Bun.write(join(root, 'app.config.ts'), config);
  await on(url ?? '', `drop database if exists ${PROBE_DB} with (force)`);
  await sweepProbeDatabases(adminExecutor, PROBE_DB);
  await on(url ?? '', `create database ${PROBE_DB}`);
  const dbUrl = probeUrl();
  runtime = await startServices(resolveServices(root, { DATABASE_URL: dbUrl }), {
    ULTIMATE_ENV: 'development',
    DATABASE_URL: dbUrl,
  });
  return runtime;
}

/** The registered sweep, run as a worker would run it. */
async function runSweep(): Promise<PurgeReport> {
  const handle = getJob(PURGE_JOB_NAME);
  if (handle === undefined) expect.unreachable(`${PURGE_JOB_NAME} was never declared by the boot`);
  const runner = stepRunner({
    runId: crypto.randomUUID(),
    jobName: handle.name,
    store: memoryStepStore(),
  });
  const result = await handle.run({
    input: {},
    step: runner.step,
    ctx: ctxOf({ role: 'worker' }),
    attempt: 1,
    finalAttempt: false,
    progress: () => undefined,
    jobId: 'job-1',
    runId: 'run-1',
  });
  return result as PurgeReport;
}

afterEach(async () => {
  await runtime?.stop().catch(() => undefined);
  runtime = undefined;
  resetJobs();
  resetTasks();
  // Also here, at file scope, and not only in the `finally` of the tests that install a store: a
  // reset inside `describeLive` never runs when the suite is skipped (`bun run skip-if-cleanup`).
  resetNotifyStores();
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
  root = undefined;
  if (url !== undefined) await on(url, `drop database if exists ${PROBE_DB} with (force)`);
});

describeLive('live · postgres · what the boot installs for auth and retention', () => {
  test(
    'an app that declares nothing counts its attempts in the boot database',
    async () => {
      await boot();

      // The app's own call, exactly as a scaffolded `apps/web/app/auth/login.ts` writes it.
      const auth = defineAuth({ adapter: memoryAuthAdapter() });
      expect(auth.limiter.policy.scope).toBe('shared');
      await auth.limiter.reserve(accountKey('ada@example.com'));

      // The row is in the DATABASE, not in this process's heap — which is the whole difference
      // between a lockout the fleet enforces and one each pod enforces on its own.
      expect(await countIn('x_auth_lockouts')).toBe(1);

      // The same for a spent step: claimed once, in the table every replica reads.
      const step = totpStep(new Date());
      expect(await auth.totpReplay.claim('user-1', step, new Date())).toBe(true);
      const otherReplica = defineAuth({ adapter: memoryAuthAdapter() });
      expect(await otherReplica.totpReplay.claim('user-1', step, new Date())).toBe(false);
      expect(await countIn('x_totp_steps')).toBe(1);
    },
    BOOT_TIMEOUT_MS,
  );

  test(
    'the sweep the boot declared really runs its statements, on every table',
    async () => {
      await boot();
      const auth = defineAuth({ adapter: memoryAuthAdapter() });
      const live = accountKey('ada@example.com');
      await auth.limiter.reserve(live);
      // Two keys whose only attempt left the window long ago and one whose lockout has already
      // expired — the rows the purge exists for. Written directly, because getting there through
      // the limiter means waiting out a 15-minute window.
      for (const key of ['account:old', 'ip:1.2.3.4']) {
        await on(
          probeUrl(),
          `insert into x_auth_lockouts (key, attempts_ms, locked_until_ms) values ('${key}', '{0}', 0)`,
        );
      }
      await on(
        probeUrl(),
        "insert into x_auth_lockouts (key, locked_until_ms) values ('ip:9.9.9.9', 1)",
      );
      // A `mail.send` finished 15 days ago — past the default 14-day `jobs.doneRetentionMs` — with
      // a step record under its run. The boot's own `x_jobs` target, at the config's defaults.
      await on(
        probeUrl(),
        `insert into x_jobs (id, name, input, idempotency_key, run_id, state, updated_at)
         values ('00000000-0000-4000-8000-000000000001', 'mail.send', '{}'::jsonb, 'k', '00000000-0000-4000-8000-000000000002', 'done', now() - interval '15 days')`,
      );
      await on(
        probeUrl(),
        "insert into x_job_steps (run_id, name, status) values ('00000000-0000-4000-8000-000000000002', 'send', 'done')",
      );
      // `published_at` from THIS process's clock, as the relay stamps it — the sweep measures the
      // outbox against the job's clock, which the test preload has frozen.
      await on(
        probeUrl(),
        `insert into x_outbox (id, job, input, idempotency_key, published_at) values
           ('00000000-0000-4000-8000-000000000003', 'mail.send', '{}'::jsonb, 'p', to_timestamp(${Date.now() - 8 * 86_400_000} / 1000.0)),
           ('00000000-0000-4000-8000-000000000004', 'mail.send', '{}'::jsonb, 'u', null)`,
      );

      // A step spent years before this process's clock, and one spent just now: only the first is
      // past every window a replica can still offer.
      await auth.totpReplay.claim('old', 1, new Date(0));
      await auth.totpReplay.claim('live', totpStep(new Date()), new Date());

      const report = await runSweep();

      expect(report.swept.map((sweep) => sweep.name)).toEqual([
        'x_idempotency',
        'x_rate_limit',
        'x_auth',
        'x_totp_steps',
        'x_sessions',
        'x_notify_deliveries',
        'x_notify_inbox',
        'x_notify_digests',
        'x_job_events',
        'x_outbox',
        'x_jobs',
      ]);
      expect(report.swept.find((sweep) => sweep.name === 'x_jobs')?.removed).toBe(1);
      // Published 8 days ago, past the default 7-day `jobs.outboxRetentionMs`: gone. The
      // unpublished one beside it is a job the relay has not handed over, and stays.
      expect(report.swept.find((sweep) => sweep.name === 'x_outbox')?.removed).toBe(1);
      expect(await countIn('x_outbox')).toBe(1);
      expect(await countIn('x_job_steps')).toBe(0);
      // Three dead rows gone, the live attempt kept: the purge measures against the caller's
      // clock, so a sweep that read `now()` on the server would take a different set. The three
      // notify targets contribute nothing here — no `installNotifyStores` ran, which is the state of
      // an app that never wired the Postgres stores, and it must be zero rather than a throw.
      expect(report.removed).toBe(6);
      expect(await countIn('x_auth_lockouts')).toBe(1);
      expect(report.swept.find((sweep) => sweep.name === 'x_totp_steps')?.removed).toBe(1);
      expect(await countIn('x_totp_steps')).toBe(1);
      // Empty tables, so nothing to remove — but the statements ran, which is what a missing
      // relation would have failed on.
      expect(report.swept.find((sweep) => sweep.name === 'x_rate_limit')?.removed).toBe(0);
      expect(report.swept.find((sweep) => sweep.name === 'x_idempotency')?.removed).toBe(0);
    },
    BOOT_TIMEOUT_MS,
  );

  // The whole reason this file exists, applied to the two newest targets: `runtime-purge.test.ts`
  // proves the wiring against stubs and can prove nothing about the SQL. `x_notify_inbox` shipped
  // with no sweep at all and `x_notify_deliveries` was documented as having one it did not have,
  // so a statement that never executed is exactly the state both tables were in.
  test(
    'the notify sweeps really execute, against the tables the boot created',
    async () => {
      // 60s read window, and deliberately NO unread window — the default, and the axiom-8
      // promise this key exists to keep.
      const started = await boot(
        "export const config = { name: 'fixture', notify: { inboxReadRetentionMs: 60_000 } };\n",
      );
      const executor = dbExecutor(() => started.db);
      const ledger = postgresDeliveryLedger({ executor, windowMs: 60_000 });
      const inbox = postgresInboxStore({ executor });
      installNotifyStores({ ledger, inbox });
      try {
        const now = systemClock.now();
        const old = new Date(now.getTime() - 24 * 60 * 60 * 1000);

        // One claim past the window and one inside it.
        await ledger.claim(
          { notifier: 'post.liked', key: 'k1', recipient: 'ada', channel: 'email' },
          old,
        );
        await ledger.claim(
          { notifier: 'post.liked', key: 'k2', recipient: 'bo', channel: 'email' },
          now,
        );

        // An old READ row, an old UNREAD row and a fresh read one. Only the first is in range.
        //
        // `read_at` is stamped with SQL rather than through `inbox.markRead`, and NOT to route
        // around a failure: this test's subject is retention, and `markRead` binds a uuid ARRAY,
        // which Bun does not encode as a Postgres array parameter at all — issue #384, found by
        // this very test and fixed in its own change across all three affected statements. Using
        // it here would make a retention test fail for a reason that has nothing to do with
        // retention. Do not "simplify" this back to `markRead` before #384 lands.
        await inbox.add({
          recipient: 'ada',
          notifier: 'n',
          key: 'old-read',
          params: {},
          createdAt: old,
        });
        await on(
          probeUrl(),
          `update x_notify_inbox set read_at = '${old.toISOString()}' where key = 'old-read'`,
        );
        await inbox.add({
          recipient: 'ada',
          notifier: 'n',
          key: 'old-unread',
          params: {},
          createdAt: old,
        });
        await inbox.add({
          recipient: 'ada',
          notifier: 'n',
          key: 'fresh-read',
          params: {},
          createdAt: now,
        });
        await on(
          probeUrl(),
          `update x_notify_inbox set read_at = '${now.toISOString()}' where key = 'fresh-read'`,
        );

        const report = await runSweep();

        expect(report.swept.find((sweep) => sweep.name === 'x_notify_deliveries')?.removed).toBe(1);
        expect(await countIn('x_notify_deliveries')).toBe(1);
        // ONE, not two: the unread row is out of range because no unread window was configured,
        // which is the default and the axiom-8 promise — a message nobody read is never deleted
        // by a framework the app did not ask to delete it.
        expect(report.swept.find((sweep) => sweep.name === 'x_notify_inbox')?.removed).toBe(1);
        expect(await countIn('x_notify_inbox')).toBe(2);
      } finally {
        resetNotifyStores();
      }
    },
    BOOT_TIMEOUT_MS,
  );

  // A digest window is deleted by its flush's drain; the sweep takes only one CLOSED longer than the
  // store's retention ago — the window whose flush dead-lettered. Executed against the table the
  // boot's own DDL created, which is what the framework-schema row is for.
  test(
    'the digest sweep takes an abandoned closed window and leaves a recent one',
    async () => {
      const started = await boot();
      const digest = postgresDigestStore({
        executor: dbExecutor(() => started.db),
        retentionMs: 60_000,
      });
      installNotifyStores({ digest });
      try {
        const now = systemClock.now().getTime();
        const slot = (recipient: string) => ({
          recipient,
          notifier: 'post.commented',
          channel: 'email',
          group: 'g',
        });
        const event = { notifier: 'post.commented', key: 'k', params: {}, at: new Date(now) };
        // Closed a day ago, never drained; and one that closed a second ago.
        const day = 24 * 60 * 60 * 1000;
        await digest.append({
          slot: slot('ada'),
          event,
          windowMs: 1000,
          now: new Date(now - day),
          appender: 'run-ada',
        });
        await digest.append({
          slot: slot('bo'),
          event,
          windowMs: 1000,
          now: new Date(now - 2000),
          appender: 'run-bo',
        });

        const report = await runSweep();

        expect(report.swept.find((sweep) => sweep.name === 'x_notify_digests')?.removed).toBe(1);
        expect(await countIn('x_notify_digests')).toBe(1);
        expect(await digest.drain(slot('bo'))).toHaveLength(1);
      } finally {
        resetNotifyStores();
      }
    },
    BOOT_TIMEOUT_MS,
  );

  // A session past its own absolute expiry is refused with or without its row, and nothing deleted
  // the row: two months of addresses and user agents in production, 2026-12.
  test(
    'x_sessions shrinks: a row a week past its expiry goes, a live and a just-expired one stay',
    async () => {
      await boot();
      const now = systemClock.now().getTime();
      const user = crypto.randomUUID();
      await on(probeUrl(), `insert into x_users (id, email) values ('${user}', 'a@example.test')`);
      for (const [id, days] of [
        ['live', 1],
        ['just-expired', -1],
        ['old', -8],
        ['older', -60],
      ] as const) {
        await on(
          probeUrl(),
          `insert into x_sessions (id, user_id, token_hash, absolute_expires_at, ip)
           values ('${id}', '${user}', 'h', to_timestamp(${now + days * 86_400_000} / 1000.0), '203.0.113.9')`,
        );
      }

      const report = await runSweep();

      expect(report.swept.find((sweep) => sweep.name === 'x_sessions')?.removed).toBe(2);
      const kept = await on<{ readonly id: string }>(
        probeUrl(),
        'select id from x_sessions order by id',
      );
      expect(kept.map((row) => row.id)).toEqual(['just-expired', 'live']);
    },
    BOOT_TIMEOUT_MS,
  );

  // A web-only deployment: no worker claims the job and no scheduler fires it. The same tables,
  // through the queue's real lease rows, by one replica of two.
  test(
    'two web replicas and no worker: one of them sweeps, over the leases the queue keeps',
    async () => {
      const started = await boot();
      await on(
        probeUrl(),
        `insert into x_job_events (id, name, payload, published_at, expires_at)
         values (gen_random_uuid(), 'e', '{}', now() - interval '2 hours', now() - interval '1 hour')`,
      );
      const asked: (() => void)[] = [];
      const bothAgain = Promise.withResolvers<void>();
      const replicas = [0, 1].map(() =>
        startRetentionFallback({
          roles: ['web'],
          leases: started.jobs.leases,
          schedule: (_ms, run) => {
            asked.push(run);
            // Two at the start and two after: each replica's first pass, or refusal, is over.
            if (asked.length === 4) bothAgain.resolve();
            return () => undefined;
          },
        }),
      );
      for (const ask of asked.slice()) ask();
      await bothAgain.promise;
      for (const stop of replicas) await stop?.();

      expect(await countIn('x_job_events')).toBe(0);
      const leases = await on<{ readonly lease_key: string }>(
        probeUrl(),
        'select lease_key from x_job_leases',
      );
      expect(leases).toEqual([{ lease_key: SWEEP_LEASE_KEY }]);
    },
    BOOT_TIMEOUT_MS,
  );

  // `x_job_events` takes a row per `publishEvent` and an expired one was only ever FILTERED by
  // `find`: the bus's purge had no caller, so the table grew for the life of the deployment.
  test(
    'x_job_events shrinks: expired events go, a live one stays matchable',
    async () => {
      const started = await boot();
      await started.events.publish('otp.entered', { code: 1 }, { ttl: '1h' });
      // Expired on the DATABASE's clock, which is the only one this table is measured on. Written
      // directly, because getting there through the bus means waiting out a ttl.
      for (const code of [2, 3]) {
        await on(
          probeUrl(),
          `insert into x_job_events (id, name, payload, published_at, expires_at)
           values (gen_random_uuid(), 'otp.entered', '{"code":${code}}',
                   now() - interval '2 hours', now() - interval '1 hour')`,
        );
      }
      expect(await countIn('x_job_events')).toBe(3);

      const report = await runSweep();

      expect(report.swept.find((sweep) => sweep.name === 'x_job_events')?.removed).toBe(2);
      expect(await countIn('x_job_events')).toBe(1);
      expect((await started.events.find('otp.entered', undefined, 0))?.payload).toEqual({
        code: 1,
      });
    },
    BOOT_TIMEOUT_MS,
  );

  test(
    'stopping the boot hands the limiter back and leaves the sweep reaching through nothing',
    async () => {
      const started = await boot();
      await started.stop();
      runtime = undefined;

      // Back to `memoryAuthLimiter`: a limiter over a pool this process has closed is worse than
      // a per-process one, because every sign-in then fails instead of being counted narrowly.
      expect(defineAuth({ adapter: memoryAuthAdapter() }).limiter.policy.scope).toBe('process');
      expect(await runSweep()).toEqual({ swept: [], removed: 0 });
      // The clock is the boot's own and nothing here froze it; stated so the assertion above is
      // read as "no targets", never as "the clock happened to make every sweep empty".
      expect(systemClock.now().getTime()).toBeGreaterThan(0);
    },
    BOOT_TIMEOUT_MS,
  );
});
