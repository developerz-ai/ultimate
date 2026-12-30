// `ensureSchema`, the CLI commands' boot: DDL only when this build's stamp is absent. On embedded
// PGlite, so it runs in the ordinary suite; the DML-only role this exists for is a real server's
// (`framework-schema.live.test.ts`), and this file pins what that test cannot see — that a stamped
// database receives no statement but the stamp read.

import { afterAll, describe, expect, test } from 'bun:test';
import type { DbClient } from '@ultimat3/db';
import { pgliteClient, raw, sql } from '@ultimat3/db';
import { applyLockedSchema, ensureSchema } from './framework-schema-apply';
import { LARGE_TABLE_PAGES } from './framework-schema-plan';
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

  test(
    'an index of a large table is built concurrently on the embedded database too',
    async () => {
      await ensureSchema(client);
      await client.execute(raw('drop index x_admin_audit_org_idx'));
      await client.execute(
        raw(`update pg_class set relpages = ${LARGE_TABLE_PAGES} where relname = 'x_admin_audit'`),
      );
      await applyLockedSchema(client);
      const rows = await client.query<{ readonly valid: boolean }>(
        sql`select indisvalid as valid from pg_index where indexrelid = to_regclass('x_admin_audit_org_idx')`,
      );
      expect(rows).toEqual([{ valid: true }]);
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
      await client.execute(
        raw(`update pg_class set relpages = ${LARGE_TABLE_PAGES} where relname = 'x_admin_audit'`),
      );
      await client.execute(invalidate);
      await client.execute(raw(`comment on table ${STAMP_RELATION} is null`));
      const deadlock = (): Error =>
        Object.assign(new TypeError('deadlock detected'), { code: '40P01' });
      let failed = 0;
      let held = false;
      const unlucky = <T extends DbClient>(on: T): T => {
        const execute: DbClient['execute'] = async (fragment) => {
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
        };
        return new Proxy(on, {
          get(target, key) {
            if (key === 'execute') return execute;
            // A reserved session has none, and is asked whether it does.
            if (key === 'reserve' && key in target)
              return async () => unlucky(await client.reserve());
            const value: unknown = Reflect.get(target, key);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      };
      const ended = await applyLockedSchema(unlucky(client), {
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
