// The registered purge's audit retention over real Postgres and boot-loaded app.config.ts.
// Skips unless TEST_DATABASE_URL is set; runtime-purge.live.test.ts has the Docker recipe.

import { afterEach, expect, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { installClock } from '@ultimat3/core/adapter';
import { BOOT_TIMEOUT_MS, describeLive, purgeProbe } from './runtime-purge-live-fixture';

const { boot, countIn, on, release, runSweep } = purgeProbe('x_purge_admin_audit');
const HOUR = 3_600_000;
const AT = 1_800_000_000_000;
const rows = [
  ['legacy', null, 8],
  ['legacy-recent', null, 2],
  ['human', 'human', 2],
  ['human-past-shared', 'human', 5],
  ['human-expired', 'human', 8],
  ['machine-expired', 'machine', 2],
  ['machine-past-shared', 'machine', 5],
  ['machine-equal', 'machine', 1],
  ['machine-new', 'machine', 0.5],
] as const;

afterEach(release);

describeLive('live · postgres · boot-owned admin audit retention', () => {
  test(
    'a pass deletes at most 50 oldest cross-class batches of 1000 rows',
    async () => {
      await boot(
        `export const config = { name: 'audit-retention', admin: { auditRetentionMs: ${HOUR} } };`,
      );
      await on(`insert into x_admin_audit
      (id, at, request_id, actor_id, actor_roles, operation, kind, entity, permission, outcome, reason, diff, actor_class)
      select md5(n::text)::uuid, to_timestamp(${AT / 1000} - 100000 + n),
        n::text, 'same-id', '[]', 'update', 'operation', 'posts', 'write', 'allowed', 'test', '[]',
        case n % 3 when 0 then 'human' when 1 then 'machine' else null end
      from generate_series(1, 51003) as n`);
      const restore = installClock(frozenClock(AT));
      try {
        const report = await runSweep();
        expect(report.swept.find(({ name }) => name === 'x_admin_audit')?.removed).toBe(50000);
      } finally {
        restore();
      }
      expect(
        await on('select min(request_id::int) as first, count(*)::int as kept from x_admin_audit'),
      ).toEqual([{ first: 50001, kept: 1003 }]);
    },
    BOOT_TIMEOUT_MS,
  );

  for (const [label, admin, gone] of [
    ['unconfigured', undefined, []],
    ['machine only', { machineAuditRetentionMs: HOUR }, ['machine-expired', 'machine-past-shared']],
    [
      'classes without overrides inherit the shared window',
      { auditRetentionMs: 4 * HOUR },
      ['legacy', 'human-past-shared', 'human-expired', 'machine-past-shared'],
    ],
    ['an out-of-range cutoff deletes nothing', { auditRetentionMs: Number.MAX_SAFE_INTEGER }, []],
    [
      'shorter and longer overrides replace the shared window',
      {
        auditRetentionMs: 4 * HOUR,
        machineAuditRetentionMs: HOUR,
        humanAuditRetentionMs: 7 * HOUR,
      },
      ['legacy', 'human-expired', 'machine-expired', 'machine-past-shared'],
    ],
  ] as const) {
    test(
      label,
      async () => {
        await boot(`export const config = ${JSON.stringify({ name: 'audit-retention', admin })};`);
        expect(
          await on("select to_regclass('x_admin_audit_retention_idx') is not null as installed"),
        ).toEqual([{ installed: admin !== undefined }]);
        for (const [id, actorClass, ageHours] of rows) {
          await on(`insert into x_admin_audit
            (id, at, request_id, actor_id, actor_roles, operation, kind, entity, permission, outcome, reason, diff, actor_class)
            values ('${crypto.randomUUID()}', to_timestamp(${(AT - ageHours * HOUR) / 1000}),
              '${id}', 'same-id', '[]', 'update', 'operation', 'posts', 'write', 'allowed', 'test', '[]',
              ${actorClass === null ? 'null' : `'${actorClass}'`})`);
        }
        await on(`insert into x_jobs (id, name, input, idempotency_key, run_id, state, updated_at)
          values ('${crypto.randomUUID()}', 'mail.send', '{}', 'audit-test', '${crypto.randomUUID()}',
            'done', now() - interval '15 days')`);

        const restore = installClock(frozenClock(AT));
        try {
          const report = await runSweep();
          const audited = report.swept.find(({ name }) => name === 'x_admin_audit');
          expect(audited?.removed).toBe(admin === undefined ? undefined : gone.length);
          expect(report.swept.find(({ name }) => name === 'x_jobs')?.removed).toBe(1);
        } finally {
          restore();
        }
        expect(await countIn('x_jobs')).toBe(0);
        const kept = await on<{ request_id: string }>('select request_id from x_admin_audit');
        const removed: readonly string[] = gone;
        const expected = rows.filter(([id]) => !removed.includes(id)).map(([id]) => id);
        expect(kept.map(({ request_id }) => request_id).sort()).toEqual(expected.sort());
      },
      BOOT_TIMEOUT_MS,
    );
  }
});
