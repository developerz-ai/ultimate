// The scheduler's half of the simulator: a cron in a zone whose clocks are about to change, ticked by
// nodes that stop, die and come back. What it should have fired is counted here from the zone's own
// offsets, minute by minute, and never by asking the resolver under test.

import type { Clock } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import { memoryJobDriver } from './driver-memory';
import type { JobHandle } from './job';
import { job } from './job';
import type { CronResolver } from './scheduler';
import { jobScheduler } from './scheduler';
import type { SchedulerState } from './scheduler-state';
import { memorySchedulerState } from './scheduler-state';
import { simRandom } from './sim-random-fixture';
import type { CatchUpPolicy } from './task';
import { task } from './task';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Zones by what their clocks do: an hour at 02:00, an hour at midnight, half an hour, nothing. */
const TRANSITIONS = [
  ['Europe/Berlin', '2026-03-29T01:00:00Z'],
  ['Europe/Berlin', '2026-10-25T01:00:00Z'],
  ['America/New_York', '2026-03-08T07:00:00Z'],
  ['America/New_York', '2026-11-01T06:00:00Z'],
  ['Australia/Lord_Howe', '2026-04-04T15:00:00Z'],
  ['Australia/Lord_Howe', '2026-10-03T15:30:00Z'],
  ['America/Santiago', '2026-04-05T03:00:00Z'],
  ['America/Santiago', '2026-09-06T04:00:00Z'],
  ['Asia/Kolkata', '2026-06-01T00:00:00Z'],
] as const;

export interface CronProgram {
  readonly seed: number;
  readonly tz: string;
  readonly cron: string;
  readonly catchUp: CatchUpPolicy;
  /** Every round some node ran, in order. A `lost` one died before, or right after, its fire. */
  readonly rounds: readonly {
    readonly at: number;
    /** A process that remembers nothing: a restart, a deploy, a failover. */
    readonly fresh: boolean;
    readonly lost?: 'before' | 'after';
  }[];
}

export function cronProgram(seed: number): CronProgram {
  const random = simRandom(seed, 'cron');
  const [tz, transition] = random.pick([...TRANSITIONS] as [
    (typeof TRANSITIONS)[number],
    ...(typeof TRANSITIONS)[number][],
  ]);
  const minutes = random.pick(['0', '30', '15,30', '10,50']);
  const every = random.pick(['0 * * * *', '*/20 * * * *']);
  const hours = random.pick(['0', '1', '2', '2', '3', '1,2', '2,3']);
  // A half-hour change moves part of an hour: what an interval owes for it no document says.
  const fixed = tz === 'Australia/Lord_Howe' || random.chance(0.75);
  let at = Date.parse(transition) - random.int(50) * HOUR - random.int(60) * MINUTE;
  const rounds: CronProgram['rounds'][number][] = [];
  const length = 8 + random.int(16);
  while (rounds.length < length) {
    const lost = random.chance(0.1) ? random.pick(['before', 'after'] as const) : undefined;
    rounds.push({
      at,
      fresh: random.chance(0.3),
      ...(lost === undefined ? {} : { lost }),
    });
    at += random.pick([MINUTE, 7 * MINUTE, 25 * MINUTE, 25 * MINUTE, 3 * HOUR, 26 * HOUR]);
  }
  return {
    seed,
    tz,
    cron: fixed ? `${minutes} ${hours} * * *` : every,
    catchUp: random.pick(['skip', 'run-once', 'run-all']),
    rounds,
  };
}

/** Local minutes since the epoch at `at`, read off `Intl` once per half hour: no zone moves inside one. */
function wallClock(tz: string): (at: number) => number {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
  });
  const offsets = new Map<number, number>();
  return (at) => {
    const block = Math.floor(at / (30 * MINUTE)) * 30 * MINUTE;
    let offset = offsets.get(block);
    if (offset === undefined) {
      const part = Object.fromEntries(
        format.formatToParts(block).map(({ type, value }) => [type, Number(value)]),
      );
      const { year = 0, month = 0, day = 0, hour = 0, minute = 0 } = part;
      offset = Date.UTC(year, month - 1, day, hour, minute) - block;
      offsets.set(block, offset);
    }
    return (at + offset) / MINUTE;
  };
}

/** Every instant in `[from, until]` the README's rules give a cron, counted and not resolved. */
export function countedOccurrences(program: CronProgram, from: number, until: number): number[] {
  const wallAt = wallClock(program.tz);
  const [minutes = '', hours = ''] = program.cron.split(' ');
  const matches = (field: string, value: number): boolean =>
    field === '*' ||
    (field.startsWith('*/')
      ? value % Number(field.slice(2)) === 0
      : field.split(',').map(Number).includes(value));
  const named = (wall: number): boolean =>
    matches(minutes, wall % 60) && matches(hours, Math.floor(wall / 60) % 24);
  const interval = program.cron.includes('* * * *');
  const found = new Set<number>();
  const seen = new Set<number>();
  let last = wallAt(from - 48 * HOUR - MINUTE);
  for (let at = from - 48 * HOUR; at <= until; at += MINUTE) {
    const wall = wallAt(at);
    // Clocks went forward: a wall time in between has no instant, and runs moved by the jump.
    if (!interval) {
      for (let missing = last + 1; missing < wall; missing += 1) {
        if (named(missing)) found.add(at + (missing - last - 1) * MINUTE);
      }
    }
    // Clocks went back: a fixed time already seen that night has had its run.
    if (named(wall) && (interval || !seen.has(wall))) found.add(at);
    seen.add(wall);
    last = wall;
  }
  return [...found].filter((at) => at >= from && at <= until).sort((a, b) => a - b);
}

/** What the catch-up table says each round fires, over the counted occurrences. */
export function expectedFires(program: CronProgram, maxCatchUp: number): readonly number[] {
  const [first] = program.rounds;
  const end = program.rounds.at(-1)?.at ?? 0;
  if (first === undefined) return [];
  const all = countedOccurrences(program, first.at, end);
  const fired: number[] = [];
  // First sight arms the task: nothing before it, and nothing at it, is ever owed.
  let after = first.at;
  let armed = false;
  for (const round of program.rounds) {
    if (!armed) {
      armed = round.lost !== 'before';
      after = round.at;
      continue;
    }
    if (round.lost === 'before') continue;
    const due = all.filter((at) => at > after && at <= round.at);
    if (due.length === 0) continue;
    const now =
      program.catchUp === 'skip'
        ? due.slice(-1)
        : program.catchUp === 'run-once'
          ? due.slice(0, 1)
          : // One fire per write: a process that died right after its first got no further.
            due.slice(0, round.lost === 'after' ? 1 : maxCatchUp);
    fired.push(...now);
    after = program.catchUp === 'run-once' ? round.at : (now.at(-1) ?? after);
  }
  return fired;
}

export const CRON_MAX_CATCH_UP = 10;

/** Run the real scheduler over the program and answer the occurrences it queued a job for. */
export async function runCronProgram(
  program: CronProgram,
  cron?: CronResolver,
): Promise<readonly number[]> {
  let now = 0;
  const clock: Clock = { now: () => new Date(now), monotonic: () => now };
  const driver = memoryJobDriver({ clock });
  const store = memorySchedulerState();
  const fired: number[] = [];
  const tick: JobHandle<{ at: number }> = job({
    name: `sim.cron-${program.seed}`,
    input: t.object({ at: t.number }),
    tenant: 'none',
    idempotencyKey: ({ at }) => `at:${at}`,
    retry: { attempts: 1 },
    run: () => Promise.resolve(),
  });
  const handle = task({
    name: `sim.cron-${program.seed}`,
    cron: program.cron,
    tz: program.tz,
    catchUp: program.catchUp,
    maxCatchUp: CRON_MAX_CATCH_UP,
    enqueue: (at) => [[tick, { at }]],
  });
  const died = new Error('simulated: the scheduler process died');
  /** The store as one round's process reaches it: gone before its write, or right after it. */
  const reached = (lost: 'before' | 'after' | undefined): SchedulerState => {
    const write = async <T>(work: () => Promise<T>): Promise<T> => {
      if (lost === 'before') throw died;
      const answer = await work();
      if (lost === 'after') throw died;
      return answer;
    };
    return {
      ...store,
      markFired: (name, at) => write(() => store.markFired(name, at)),
      fire: (queue, fire) =>
        write(async () => {
          const results = await store.fire(queue, fire);
          if (results !== undefined) fired.push(fire.occurrenceMs);
          return results;
        }),
    };
  };
  const node = (lost?: 'before' | 'after') =>
    jobScheduler({
      driver,
      clock,
      state: reached(lost),
      tasks: [handle],
      drainOnShutdown: false,
      ...(cron === undefined ? {} : { cron }),
    });
  let leader = node();
  for (const round of program.rounds) {
    now = round.at;
    if (round.fresh || round.lost !== undefined) leader = node(round.lost);
    await leader.tick();
    // A dead process remembers nothing: whoever comes next reads the store.
    if (round.lost !== undefined) leader = node();
  }
  return fired;
}
