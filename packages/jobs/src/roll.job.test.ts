// The roll scenarios on Postgres: this build's driver, and 33.1.4's own statements as the old worker's,
// over the embedded database. Opt-in (`.job.`).

import { afterAll, describe, setDefaultTimeout } from 'bun:test';
import { postgresJobDriver } from './driver-pg';
import { embeddedPg } from './embedded-pg-fixture';
import { OLD_SQL_ACK, OLD_SQL_CLAIM, OLD_SQL_NACK } from './released-pg-fixture';
import { type OldWorker, rollScenarios } from './roll-fixture';

/** The embedded Postgres boot rides the first scenario — the ceiling `queue-wake.job.test.ts` pins. */
setDefaultTimeout(120_000);

afterAll(async () => {
  await (await embeddedPg()).close();
});

describe('a roll beside 33.1.4 workers, on Postgres', () => {
  rollScenarios('pg', {
    async open() {
      const pg = await embeddedPg();
      await pg.reset();
      const run = <R>(text: string, params: readonly unknown[]) =>
        pg.executor.query<R>(text, params);
      const old: OldWorker = {
        async claim(visibilityTimeoutMs = 30_000) {
          const rows = await run<{ id: string; claims: number; state: string }>(OLD_SQL_CLAIM, [
            ['default'],
            10,
            'old',
            visibilityTimeoutMs,
            [],
            [],
          ]);
          return rows
            .filter((row) => row.state === 'running')
            .map((row) => ({ id: row.id, claim: Number(row.claims) }));
        },
        ack: async (id, claim) =>
          (await run(OLD_SQL_ACK, [id, 'old', claim, false, null])).length === 1,
        dead: async (id, claim) =>
          (
            await run(OLD_SQL_NACK, [
              id,
              'dead',
              true,
              0,
              'down',
              await holder(id),
              null,
              claim,
              false,
            ])
          ).length === 1,
      };
      /** A row this suite claimed as the new worker is ended by the old one under that name. */
      const holder = async (id: string): Promise<string> =>
        (await run<{ claimed_by: string }>('select claimed_by from x_jobs where id = $1', [id]))[0]
          ?.claimed_by ?? 'old';
      return { driver: postgresJobDriver({ executor: pg.executor }), old };
    },
  });
});
