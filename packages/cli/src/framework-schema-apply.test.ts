// `ensureSchema`, the CLI commands' boot: DDL only when this build's stamp is absent. On embedded
// PGlite, so it runs in the ordinary suite; the DML-only role this exists for is a real server's
// (`framework-schema.live.test.ts`), and this file pins what that test cannot see — that a stamped
// database receives no statement but the stamp read.

import { afterAll, describe, expect, test } from 'bun:test';
import type { DbClient } from '@ultimat3/db';
import { pgliteClient, raw, sql } from '@ultimat3/db';
import { applyLockedSchema, ensureSchema } from './framework-schema-apply';
import { LARGE_TABLE_BYTES } from './framework-schema-plan';
import { nextStamp, STAMP_RELATION } from './framework-schema-stamp';

describe('unit · ensureSchema', () => {
  // A WASM compile plus an initdb, against bun's 5s default — a hang detector, not a budget.
  const PGLITE_BOOT_MS = 60_000;
  const client = pgliteClient();

  afterAll(async () => {
    await client.close();
  });

  test(
    'an unstamped database is applied and stamped, so a fresh dev database needs no other step',
    async () => {
      await ensureSchema(client);
      const rows = await client.query<{ readonly stamp: string | null }>(
        sql`select obj_description(to_regclass(${STAMP_RELATION}), 'pg_class') as stamp`,
      );
      expect(rows[0]?.stamp ?? '').toStartWith('ultimate-framework-schema\n');
    },
    PGLITE_BOOT_MS,
  );

  test(
    'a database stamped by this build receives no DDL — a role that owns nothing can boot on it',
    async () => {
      // Stamped HERE, not by the test above: run alone (`-t`) or after a reorder, this case would
      // otherwise read an unstamped database and fail on DDL it was never about. Idempotent, so on
      // the shared client it is the stamp read and nothing more.
      await ensureSchema(client);
      const stamp = await client.query<{ readonly stamp: string | null }>(
        sql`select obj_description(to_regclass(${STAMP_RELATION}), 'pg_class') as stamp`,
      );
      expect(stamp[0]?.stamp ?? '').toStartWith('ultimate-framework-schema\n');
      const written: string[] = [];
      const recording: DbClient = {
        query: (fragment) => client.query(fragment),
        one: (fragment) => client.one(fragment),
        execute: (fragment) => {
          written.push(fragment.text);
          return client.execute(fragment);
        },
      };
      await ensureSchema(recording);
      expect(written).toEqual([]);
    },
    PGLITE_BOOT_MS,
  );

  type Execute = DbClient['execute'];
  /** `on`, whatever is executed on it or on a session reserved from it handed to `execute` first. */
  const sending = <T extends DbClient>(
    on: T,
    execute: (on: DbClient, fragment: Parameters<Execute>[0]) => ReturnType<Execute>,
  ): T =>
    new Proxy(on, {
      get(target, key) {
        if (key === 'execute') return (fragment: Parameters<Execute>[0]) => execute(on, fragment);
        // A reserved session has none, and is asked whether it does.
        if (key === 'reserve' && key in target)
          return async () => sending(await client.reserve(), execute);
        const value: unknown = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

  /** Rows past the size, which the catalog's own count has not heard of: no analyze, no vacuum. */
  const fill = async (): Promise<void> => {
    await client.execute(
      raw(
        `insert into x_admin_audit
           (id, at, request_id, actor_id, actor_roles, operation, kind, entity, permission, outcome, reason, diff)
         select gen_random_uuid(), now(), 'r', 'someone', '[]', 'edit', 'write', 'posts', 'posts:edit',
                'ok', repeat('x', 1000), '{}'
           from generate_series(1, 10000)`,
      ),
    );
    await client.execute(raw(`update pg_class set relpages = 0 where relname = 'x_admin_audit'`));
    const [size] = await client.query<{ readonly bytes: number }>(
      raw(`select pg_relation_size('x_admin_audit')::int as bytes`),
    );
    expect(size?.bytes ?? 0).toBeGreaterThan(LARGE_TABLE_BYTES);
  };

  test(
    'an index of a large table is built concurrently, whatever the last analyze counted',
    async () => {
      await ensureSchema(client);
      await fill();
      await client.execute(raw('drop index x_admin_audit_org_idx'));
      const builds: string[] = [];
      await applyLockedSchema(
        sending(client, (on, fragment) => {
          builds.push(fragment.text);
          return on.execute(fragment);
        }),
      );
      expect(builds.filter((text) => text.includes('x_admin_audit_org_idx'))).toEqual([
        expect.stringMatching(/^create index concurrently /),
      ]);
      const rows = await client.query<{ readonly valid: boolean }>(
        sql`select indisvalid as valid from pg_index where indexrelid = to_regclass('x_admin_audit_org_idx')`,
      );
      expect(rows).toEqual([{ valid: true }]);
    },
    PGLITE_BOOT_MS,
  );

  test(
    'a trail of an earlier release that is large by now takes what was added without a lock on its writes',
    async () => {
      await ensureSchema(client);
      await fill();
      const added = ['request', 'start', 'started'].map((of) => `x_admin_audit_${of}_idx`);
      await client.execute(raw('drop index x_admin_audit_request_idx'));
      await client.execute(
        raw('alter table x_admin_audit drop column start_id, drop column started'),
      );
      const sent: string[] = [];
      await applyLockedSchema(
        sending(client, (on, fragment) => {
          sent.push(fragment.text);
          return on.execute(fragment);
        }),
      );
      const builds = sent.filter(
        (text) => /\bindex\b/.test(text) && text.includes('x_admin_audit'),
      );
      expect(builds.map((text) => /x_admin_audit_\w+_idx/.exec(text)?.[0])).toEqual(added);
      for (const build of builds) expect(build).toMatch(/^create index concurrently /);
      // Nullable and with no default: a change of the catalog, whatever the rows.
      const columns = sent.filter((text) => text.includes('add column'));
      expect(columns).toHaveLength(2);
      for (const column of columns) expect(column).not.toMatch(/default|not null/);
    },
    PGLITE_BOOT_MS,
  );

  // A cut-off build left the index INVALID, and the build that should replace it fails as well, with its
  // table held at that moment: the second drop is due though the first one ran.
  test.each([
    ['once, so the next try drops it and builds it', 1, 'applied', true],
    [
      'every time, so the apply gives up and stamps nothing',
      Number.POSITIVE_INFINITY,
      'X_FRAMEWORK_SCHEMA_FAILED',
      false,
    ],
  ] as const)(
    'a rebuild that fails and leaves its own INVALID index behind, %s',
    async (_name, failing, ending, valid) => {
      const index = 'x_admin_audit_org_idx';
      const invalidate = raw(
        `update pg_index set indisvalid = false where indexrelid = '${index}'::regclass`,
      );
      await ensureSchema(client);
      await fill();
      await client.execute(invalidate);
      await client.execute(raw(`comment on table ${STAMP_RELATION} is null`));
      const deadlock = (): Error =>
        Object.assign(new TypeError('deadlock detected'), { code: '40P01' });
      let failed = 0;
      let held = false;
      const unlucky = sending(client, async (on, fragment) => {
        if (held && fragment.text.startsWith('do $$ begin lock table')) {
          held = false;
          throw deadlock();
        }
        if (failed >= failing || !fragment.text.startsWith('create index concurrently')) {
          return await on.execute(fragment);
        }
        failed += 1;
        held = true;
        await on.execute(fragment);
        await on.execute(invalidate);
        throw deadlock();
      });
      const ended = await applyLockedSchema(unlucky, {
        retries: 2,
        sleep: async () => {},
      }).then(
        () => 'applied',
        (error: unknown) => (error as { readonly code?: unknown }).code,
      );
      expect(ended).toBe(ending);
      const [now] = await client.query<{ readonly valid: boolean; readonly stamp: string | null }>(
        sql`select indisvalid as valid, obj_description(to_regclass(${STAMP_RELATION}), 'pg_class') as stamp
              from pg_index where indexrelid = to_regclass(${index})`,
      );
      expect(now?.valid ?? false).toBe(valid);
      expect((now?.stamp ?? null) !== null).toBe(valid);
    },
    PGLITE_BOOT_MS,
  );

  test(
    'another build stamping over this one is not corrected again: one stamp per apply',
    async () => {
      await ensureSchema(client);
      const other = nextStamp(null, { version: '99.0.0', schema: 'bbbbbbbbbbbbbbbb' });
      const overwrite = raw(`comment on table ${STAMP_RELATION} is '${other}'`);
      await client.execute(overwrite);
      let stamps = 0;
      // The other migrator answers every stamp of ours with its own, as one still running would.
      const contested: DbClient = {
        one: (fragment) => client.one(fragment),
        execute: (fragment) => client.execute(fragment),
        query: async (fragment) => {
          if (stamps > 0) await client.execute(overwrite);
          return client.query(fragment);
        },
        reserve: async () => {
          stamps += 1;
          if (stamps > 5) expect.unreachable('the apply goes on correcting the stamp');
          return client.reserve();
        },
      } as DbClient;
      await applyLockedSchema(contested);
      // One transaction for the function another build may have replaced, one for the stamp.
      expect(stamps).toBeLessThanOrEqual(2);
    },
    PGLITE_BOOT_MS,
  );
});
