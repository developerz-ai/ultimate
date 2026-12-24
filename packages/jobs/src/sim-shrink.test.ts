// What a failing simulation hands a person: the smallest program that still breaks the same promise,
// and the lines that run it again.

import { describe, expect, test } from 'bun:test';
import { checkSimProgram, describeSimFinding, SIM_PROGRAM_ENV } from './sim-check-fixture';
import { SIM_MUTANTS } from './sim-mutants-fixture';
import type { SimProgram } from './sim-program-fixture';
import { simProgram } from './sim-program-fixture';
import { shrinkSimProgram, smallerPrograms } from './sim-shrink-fixture';

const enqueues = (program: SimProgram): number =>
  program.commands.filter((command) => command.do === 'enqueue').length;

describe('shrinking a failing program', () => {
  test('drops all the failure does not need', async () => {
    const program = simProgram(4);
    expect(enqueues(program)).toBeGreaterThan(1);
    const smallest = await shrinkSimProgram(program, async (one) => enqueues(one) > 0);
    expect(smallest.commands).toHaveLength(1);
    expect(smallest.jobs).toHaveLength(1);
    expect(smallest.jobs[0]?.steps).toHaveLength(1);
    expect(smallest.workers).toEqual([0]);
    expect(smallest.faults).toEqual([]);
  });

  test('answers the program itself when nothing smaller fails', async () => {
    const program = simProgram(4);
    expect(await shrinkSimProgram(program, async (one) => one === program)).toBe(program);
  });

  test('never aims a command at a job it dropped', () => {
    const two = [...Array(200).keys()].map(simProgram).find(({ jobs }) => jobs.length === 2);
    expect(two?.jobs).toHaveLength(2);
    for (const smaller of two === undefined ? [] : smallerPrograms(two)) {
      for (const { job } of smaller.commands) expect(job).toBeLessThan(smaller.jobs.length);
    }
  });
});

test('a failure names its seed and its promise, and the program it prints breaks it again', async () => {
  const mutant = SIM_MUTANTS.find((one) => one.rule === 'two-live-rows');
  const { seed = 0, store } = mutant ?? {};
  if (store === undefined) return expect.unreachable('no mutant breaks two-live-rows');
  const program = simProgram(seed);
  const finding = await checkSimProgram(program, store, false);
  if (finding === undefined) return expect.unreachable(`seed ${seed} no longer catches it`);

  const text = await describeSimFinding(program, finding, {
    store,
    compared: false,
    suite: 'sim-memory.test.ts',
  });
  expect(text).toContain(`seed ${seed} on memory, broken: two-live-rows`);
  expect(text).toContain('wiki/Jobs-And-Workflows.md: "while a row holding the key is **live**"');
  expect(text).toContain(`JOBS_SIM_SEED=${seed} bun test ./packages/jobs/src/sim-memory.test.ts`);
  const printed = text.match(new RegExp(`${SIM_PROGRAM_ENV}='(.+)' bun test`))?.[1] ?? '';
  const smallest = JSON.parse(printed) as SimProgram;
  expect(smallest.commands.length).toBeLessThan(program.commands.length);
  expect((await checkSimProgram(smallest, store, false))?.rule).toBe('two-live-rows');
});
