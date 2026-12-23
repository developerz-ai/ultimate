// The queue against its own promises: random programs of enqueues, debounces, expiries, caps, sagas
// and cancels, run by the real worker, relay and re-drive under a seeded schedule of crashes, lost
// answers, stalls and clock jumps. Every seed is fixed, and a failure prints its replay.
//
// JOBS_SIM_SEED=<n> replays one seed, JOBS_SIM_PROGRAM='<json>' a program a failure printed, and
// JOBS_SIM_HUNT=<seconds> looks for new ones.

import { describe, expect, test } from 'bun:test';
import {
  expectSimHolds,
  huntSimSeeds,
  SIM_CANCEL_SEEDS,
  seedsFrom,
  simHuntSeconds,
  simPrograms,
} from './sim-check-fixture';
import { SIM_MUTANTS } from './sim-mutants-fixture';
import { judgeSimHistory } from './sim-oracle-fixture';
import { simProgram } from './sim-program-fixture';
import { runSimProgram } from './sim-run-fixture';
import { memorySimStore } from './sim-store-fixture';

const MEMORY = { store: memorySimStore, compared: false, suite: 'sim-memory.test.ts' } as const;

/** `SIM_BUG_SEEDS` are among the first eighty. */
const SEEDS = [...seedsFrom(1, 80), ...SIM_CANCEL_SEEDS];

describe('the queue under a seeded schedule of crashes', () => {
  test('keeps every documented promise on every fixed seed', async () => {
    await expectSimHolds(simPrograms(SEEDS), MEMORY);
  }, 60_000);

  test('one seed is one run: the same calls in the same order, twice', async () => {
    for (const seed of seedsFrom(1, 6)) {
      const program = simProgram(seed);
      const first = await runSimProgram(program, memorySimStore);
      const second = await runSimProgram(program, memorySimStore);
      expect(first.trace.length).toBeGreaterThan(0);
      expect(second.trace).toEqual(first.trace);
      expect(second.endings).toEqual(first.endings);
    }
  });
});

describe('a queue broken on purpose is caught by the promise it broke', () => {
  for (const { what, rule, seed, store } of SIM_MUTANTS) {
    test(`${what}: ${rule}`, async () => {
      const program = simProgram(seed);
      const whole = judgeSimHistory(program, await runSimProgram(program, memorySimStore));
      expect(whole).toEqual([]);
      const broken = judgeSimHistory(program, await runSimProgram(program, store));
      expect(broken.map((one) => one.rule)).toContain(rule);
    });
  }
});

describe.skipIf(simHuntSeconds() === 0)('hunt', () => {
  test(
    'seeds nobody has run',
    async () => {
      const { seeds, findings } = await huntSimSeeds(MEMORY);
      expect(seeds).toBeGreaterThan(0);
      expect(findings.join('\n\n')).toBe('');
    },
    simHuntSeconds() * 1_000 + 120_000,
  );
});
