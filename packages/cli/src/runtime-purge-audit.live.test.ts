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
  ['machine-equal', 'machine', 1],
  ['machine-new', 'machine', 0.5],
] as const;

afterEach(release);

describeLive('live · postgres · boot-owned admin audit retention', () => {
  for (const [label, admin, gone] of [
    ['unconfigured', undefined, []],
    ['machine only', { machineAuditRetentionMs: HOUR }, ['machine-expired']],
    [
      'classes without overrides inherit the shared window',
      { auditRetentionMs: 4 * HOUR },
      ['legacy', 'human-past-shared', 'human-expired'],
    ],
    ['an out-of-range cutoff deletes nothing', { auditRetentionMs: Number.MAX_SAFE_INTEGER }, []],
    [
      'shorter and longer overrides replace the shared window',
      {
        auditRetentionMs: 4 * HOUR,
        machineAuditRetentionMs: HOUR,
        humanAuditRetentionMs: 7 * HOUR,
      },
      ['legacy', 'human-expired', 'machine-expired'],
    ],
  ] as const) {
    test(
      label,
      async () => {
        await boot(`export const config = ${JSON.stringify({ name: 'audit-retention', admin })};`);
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
