// The scheduler across the nights a zone's clocks change, restarted and killed on the way: every
// occurrence the catch-up table owes is fired once, against a count that never asks the resolver.

import { afterEach, describe, expect, test } from 'bun:test';
import { instant, nextCronOccurrence, zonePartsAt } from '@ultimat3/time';
import { resetJobs } from './job';
import {
  CRON_MAX_CATCH_UP,
  type CronProgram,
  cronProgram,
  expectedFires,
  runCronProgram,
} from './sim-cron-fixture';
import { resetTasks } from './task';

afterEach(() => {
  resetJobs();
  resetTasks();
});

const instants = (all: readonly number[]): readonly string[] =>
  all.map((at) => new Date(at).toISOString());

const said = ({ seed, tz, cron, catchUp }: CronProgram): string =>
  `seed ${seed}: "${cron}" in ${tz}, ${catchUp}`;

/** Whether a cron field names `value`: a star, or a list, which is all these programs write. */
const named = (field: string, value: number): boolean =>
  field.startsWith('*') || field.split(',').map(Number).includes(value);

/** The first eight are nights on which 33.1.3 lost a run across a restart. */
const SEEDS = [26, 84, 95, 103, 114, 123, 132, 163, 1, 2];

describe('a cron across a clock change, its scheduler restarted on the way', () => {
  for (const seed of SEEDS) {
    const program = cronProgram(seed);
    test(said(program), async () => {
      const owed = expectedFires(program, CRON_MAX_CATCH_UP);
      expect(instants(await runCronProgram(program))).toEqual(instants(owed));
    });
  }

  test('a resolver that drops what falls in the missing hour is caught', async () => {
    const dropping = (cron: string, { tz, from }: { tz: string; from: Date }): Date => {
      const next = nextCronOccurrence(cron, tz, instant(from));
      const { hour, minute } = zonePartsAt(tz, next);
      const [minutes = '', hours = ''] = cron.split(' ');
      const moved = !named(hours, hour) || !named(minutes, minute);
      return moved ? nextCronOccurrence(cron, tz, next) : next;
    };
    const lost: number[] = [];
    for (const seed of SEEDS) {
      const program = cronProgram(seed);
      const fired = await runCronProgram(program, dropping);
      const owed = expectedFires(program, CRON_MAX_CATCH_UP);
      if (JSON.stringify(fired) !== JSON.stringify(owed)) lost.push(seed);
      resetJobs();
      resetTasks();
    }
    expect(lost).toContain(26);
    expect(lost).toContain(132);
  });
});
