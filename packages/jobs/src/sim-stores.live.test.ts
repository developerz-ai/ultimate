// The programs `sim-memory.test.ts` runs, on Postgres and Redis: the same promises, and call for call
// the answers memory gives. Postgres reads the run's own clock through its search path, so the SQL
// that ships is the SQL that runs. JOBS_SIM_SEED, JOBS_SIM_PROGRAM and JOBS_SIM_HUNT as there: a hunt
// spends its seconds on each store. Skips unless `TEST_DATABASE_URL` / `TEST_REDIS_URL`.

import { describe, expect, test } from 'bun:test';
import {
  expectSimHolds,
  huntSimSeeds,
  SIM_BUG_SEEDS,
  SIM_CANCEL_SEEDS,
  simHuntSeconds,
  simPrograms,
} from './sim-check-fixture';
import type { SimProgram } from './sim-program-fixture';
import { postgresSimStore, redisSimStore } from './sim-store-live-fixture';

const suite = 'sim-stores.live.test.ts';
const postgresUrl = Bun.env['TEST_DATABASE_URL'] ?? '';
const redisUrl = Bun.env['TEST_REDIS_URL'] ?? '';
const HUNT_MS = simHuntSeconds() * 1_000;

/**
 * What a bare Redis driver does not do: it has no operator's `retry`, and with more lapsed leases
 * than free slots it hands them out by lease end where memory and Postgres go by `runAt`.
 */
const forRedis = (program: SimProgram): SimProgram => ({
  ...program,
  slots: 8,
  commands: program.commands.filter((command) => command.do !== 'retry'),
});

describe.skipIf(postgresUrl === '')('the Postgres driver', () => {
  test('keeps every promise and answers as memory does', async () => {
    const store = await postgresSimStore(postgresUrl);
    try {
      await expectSimHolds(simPrograms(SIM_BUG_SEEDS), {
        store,
        compared: true,
        suite,
      });
    } finally {
      await store.close();
    }
  }, 60_000);

  test('keeps them with workers moving between the statements of one cancel', async () => {
    const store = await postgresSimStore(postgresUrl);
    const split = (program: SimProgram): SimProgram => ({ ...program, split: true });
    try {
      await expectSimHolds(simPrograms(SIM_CANCEL_SEEDS, split), { store, compared: false, suite });
    } finally {
      await store.close();
    }
  }, 60_000);

  test.skipIf(HUNT_MS === 0)(
    'hunt: seeds nobody has run',
    async () => {
      const store = await postgresSimStore(postgresUrl);
      try {
        const { seeds, findings } = await huntSimSeeds({ store, compared: true, suite });
        expect(seeds).toBeGreaterThan(0);
        expect(findings.join('\n\n')).toBe('');
      } finally {
        await store.close();
      }
    },
    HUNT_MS + 120_000,
  );
});

describe.skipIf(redisUrl === '')('the Redis driver', () => {
  test('keeps every promise and answers as memory does', async () => {
    const store = redisSimStore(redisUrl);
    try {
      await expectSimHolds(simPrograms([...SIM_BUG_SEEDS, ...SIM_CANCEL_SEEDS], forRedis), {
        store,
        compared: true,
        suite,
      });
    } finally {
      await store.close();
    }
  }, 60_000);

  test.skipIf(HUNT_MS === 0)(
    'hunt: seeds nobody has run',
    async () => {
      const store = redisSimStore(redisUrl);
      try {
        const { seeds, findings } = await huntSimSeeds({ store, compared: true, suite }, forRedis);
        expect(seeds).toBeGreaterThan(0);
        expect(findings.join('\n\n')).toBe('');
      } finally {
        await store.close();
      }
    },
    HUNT_MS + 120_000,
  );
});
