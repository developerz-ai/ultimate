// The tables whose rows end by themselves, a session, a mailed link and an event, against a real
// server through the sweep the boot declares: what is over goes, and what is not stays.
// Skips unless `TEST_DATABASE_URL` is set; `runtime-purge.live.test.ts` says how to start one.

import { afterEach, expect, test } from 'bun:test';
import { systemClock } from '@ultimat3/core';
import { BOOT_TIMEOUT_MS, describeLive, purgeProbe } from './runtime-purge-live-fixture';

const { boot, countIn, on, release, runSweep } = purgeProbe('x_purge_expiry');

afterEach(release);

describeLive('live · postgres · the sweep takes the rows that are over', () => {
  // A session past its own absolute expiry is refused with or without its row, and nothing deleted
  // the row: two months of addresses and user agents in production, 2026-12.
  test(
    'x_sessions shrinks: a row a week past its expiry goes, a live and a just-expired one stay',
    async () => {
      await boot();
      const now = systemClock.now().getTime();
      const user = crypto.randomUUID();
      await on(`insert into x_users (id, email) values ('${user}', 'a@example.test')`);
      for (const [id, days] of [
        ['live', 1],
        ['just-expired', -1],
        ['old', -8],
        ['older', -60],
      ] as const) {
        await on(`insert into x_sessions (id, user_id, token_hash, absolute_expires_at, ip)
           values ('${id}', '${user}', 'h', to_timestamp(${now + days * 86_400_000} / 1000.0), '203.0.113.9')`);
      }

      const report = await runSweep();

      expect(report.swept.find((sweep) => sweep.name === 'x_sessions')?.removed).toBe(2);
      const kept = await on<{ readonly id: string }>('select id from x_sessions order by id');
      expect(kept.map((row) => row.id)).toEqual(['just-expired', 'live']);
    },
    BOOT_TIMEOUT_MS,
  );

  // The address of everybody who ever asked for a link or was invited, account or not, was kept.
  for (const [setting, config, gone] of [
    ['a day after the expiry', undefined, ['old', 'older']],
    [
      'after what auth.verificationRetentionMs says',
      "export const config = { name: 'links', auth: { verificationRetentionMs: 7_200_000 } };\n",
      ['old', 'older', 'recent'],
    ],
  ] as const) {
    test(
      `x_verifications shrinks, ${setting}`,
      async () => {
        await boot(config);
        const now = systemClock.now().getTime();
        const rows = { live: 1, recent: -3, old: -30, older: -900, member: -900 };
        for (const [id, hours] of Object.entries(rows)) {
          // `member` is no link: it says somebody joined by invite, and a revoke still looks for it.
          const hash = id === 'member' ? 'joined:h' : 'h';
          await on(`insert into x_verifications (id, purpose, identifier, token_hash, expires_at)
             values ('${id}', 'sign-in', '${id}@example.test', '${hash}', to_timestamp(${now + hours * 3_600_000} / 1000.0))`);
        }

        const report = await runSweep();

        const swept = report.swept.find((sweep) => sweep.name === 'x_verifications');
        expect(swept?.removed).toBe(gone.length);
        const kept = await on<{ readonly id: string }>('select id from x_verifications');
        const removed: readonly string[] = gone;
        expect(kept.map((row) => row.id).sort()).toEqual(
          Object.keys(rows)
            .filter((id) => !removed.includes(id))
            .sort(),
        );
      },
      BOOT_TIMEOUT_MS,
    );
  }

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
        await on(`insert into x_job_events (id, name, payload, published_at, expires_at)
           values (gen_random_uuid(), 'otp.entered', '{"code":${code}}',
                   now() - interval '2 hours', now() - interval '1 hour')`);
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
});
