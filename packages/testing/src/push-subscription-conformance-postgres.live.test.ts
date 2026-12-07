// The push-subscription suite over `postgresPushSubscriptionStore` and a real server
// (`x_push_subscriptions`): the memory run proves the checks, this one proves the statements —
// and that the held-endpoint refusal holds against a save racing an uncommitted first one.

import { describe, expect, test } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import { currentTx, dbExecutor, postgresClient, raw, withTransaction } from '@ultimat3/db';
import type { PushSubscriptionRecord } from '@ultimat3/pwa';
import { postgresPushSubscriptionStore } from '@ultimat3/pwa';
import { SQL_PUSH_SUBSCRIPTIONS_SESSION, SQL_PUSH_SUBSCRIPTIONS_TABLE } from '@ultimat3/pwa/schema';
import { CONFORMANCE_ADMIN_URL, conformanceDatabase } from './notify-conformance-pg-fixture';
import { pushSubscriptionStoreConformance } from './push-subscription-conformance';
import { behavesLike } from './shared-examples';
import { testName } from './test-types';

const record = (actorId: string): PushSubscriptionRecord => ({
  endpoint: 'https://push.test/race/a',
  keys: { p256dh: `p-${actorId}`, auth: `a-${actorId}` },
  locale: 'en',
  timeZone: 'Europe/Berlin',
  actorId,
  createdAt: 0,
  expirationTime: null,
});

describe.skipIf(CONFORMANCE_ADMIN_URL === '')(
  testName('live', 'the postgres push subscription store'),
  () => {
    const pg = conformanceDatabase('ultimate_push_subscription_conformance', [
      SQL_PUSH_SUBSCRIPTIONS_TABLE,
      SQL_PUSH_SUBSCRIPTIONS_SESSION,
    ]);
    behavesLike(pushSubscriptionStoreConformance, () =>
      postgresPushSubscriptionStore({ executor: pg.executor }),
    );

    // A store that read the holder first and then upserted unconditionally passes every check
    // above: there, ana's save has committed before ben's starts. Here ben's save is sent while
    // ana's insert is still uncommitted, so only a decision made by the statement itself holds.
    test('a save racing an uncommitted first save of the endpoint is refused once it commits', async () => {
      const first = postgresClient({ url: pg.url() });
      // A third connection to watch from: ben's parked insert holds the shared pool's.
      const observer = postgresClient({ url: pg.url() });
      const second = postgresPushSubscriptionStore({ executor: pg.executor });
      try {
        const inTx = postgresPushSubscriptionStore({
          executor: dbExecutor(() => currentTx() ?? first),
        });
        const { raced } = await withTransaction(
          async () => {
            await inTx.save(record('ana'));
            const bens = second.save(record('ben')).then(
              () => 'stored',
              (error: unknown) => (isUltimateError(error) ? error.code : 'not an UltimateError'),
            );
            // Until the server reports ben's insert parked on ana's uncommitted row.
            const deadline = performance.now() + 5_000;
            let parked = false;
            while (!parked && performance.now() < deadline) {
              const rows = await observer.query<{ n: number }>(
                raw(`select count(*)::int as n from pg_stat_activity
                     where wait_event_type = 'Lock' and datname = current_database()`),
              );
              parked = (rows[0]?.n ?? 0) > 0;
            }
            expect(parked).toBe(true);
            // Boxed: an async function returning the promise itself would await it before COMMIT.
            return { raced: bens };
          },
          { client: first },
        );
        expect(await raced).toBe('X_PWA_PUSH_ENDPOINT_HELD');
        expect(await second.listFor('ben')).toEqual([]);
        expect((await second.listFor('ana')).map((row) => row.actorId)).toEqual(['ana']);
      } finally {
        await first.execute(raw('delete from x_push_subscriptions'));
        await first.close();
        await observer.close();
      }
    }, 30_000);

    // The upgrade: a table created before `session_id`, holding a row, gains the column and keeps
    // the row, which reads back with no session and goes with its holder's next sign-out.
    test('a row stored before the session column survives the upgrade, sessionless', async () => {
      const legacy = postgresClient({ url: pg.url() });
      try {
        const store = postgresPushSubscriptionStore({
          executor: dbExecutor(() => currentTx() ?? legacy),
        });
        const rows = await withTransaction(
          async () => {
            const tx = currentTx() ?? legacy;
            await tx.execute(raw('create schema legacy_push'));
            await tx.execute(raw('set local search_path to legacy_push'));
            for (const ddl of [SQL_PUSH_SUBSCRIPTIONS_TABLE, SQL_PUSH_SUBSCRIPTIONS_SESSION]) {
              for (const statement of ddl.split(';')) {
                if (statement.trim().length === 0) continue;
                await tx.execute(raw(statement));
                // The row lands between the two: stored by a build that had no column.
                if (statement.includes('create index')) {
                  await tx.execute(
                    raw(`insert into x_push_subscriptions (endpoint, actor_id, p256dh, auth, locale, time_zone)
                         values ('https://push.test/legacy/a', 'ana', 'p', 'a', 'en', 'UTC')`),
                  );
                }
              }
            }
            const before = await store.listFor('ana');
            const removed = await store.removeForSession?.({ actorId: 'ana', sessionId: 's1' });
            await tx.execute(raw('drop schema legacy_push cascade'));
            return { before, removed };
          },
          { client: legacy },
        );
        expect(rows.before.map((row) => row.endpoint)).toEqual(['https://push.test/legacy/a']);
        expect(rows.before.every((row) => !('sessionId' in row))).toBe(true);
        expect(rows.removed).toBe(1);
      } finally {
        await legacy.close();
      }
    }, 30_000);
  },
);
