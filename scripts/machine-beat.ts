#!/usr/bin/env bun
// Runs a command with a beat beside it: once a second a small file is written through to the disk and
// git is started. When the command is red, says when the machine stood still, or that it did not. A
// test over its deadline looks the same either way (2026-12-23: one 30 s test, Chrome 42 s for 5).
//
//   bun run scripts/machine-beat.ts bun test ./a.test.ts

// why: Bun has no fsync and no synchronous remove.
import { closeSync, fsyncSync, openSync, rmSync, writeSync } from 'node:fs';
// why: Bun exposes no tmpdir().
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { LONG_RUN_TIMEOUT_MS } from './lib/run';

/** One beat: when it began, and how long each half of it took. */
export interface Beat {
  readonly at: Date;
  readonly diskMs: number;
  readonly startMs: number;
}

const EVERY_MS = 1_000;
/** Both halves take well under 0.1 s on a CI runner, beside a full test run too. */
const SLOW_MS = 1_000;

const slowest = (beats: readonly Beat[], of: 'diskMs' | 'startMs'): string =>
  `${(Math.max(0, ...beats.map((beat) => beat[of])) / 1_000).toFixed(2)} s`;
const clock = (at: number): string => new Date(at).toISOString().slice(11, 19);
const took = (beat: Beat): number => beat.diskMs + beat.startMs;

/** What the beats say about the machine, for a reader who has a red test and no other clue. */
export function machineSaid(beats: readonly Beat[]): string {
  const slow = beats.filter((beat) => took(beat) >= SLOW_MS);
  const [first] = slow;
  const last = slow.at(-1);
  const halves = (some: readonly Beat[]): string =>
    `starting git took up to ${slowest(some, 'startMs')}, writing a small file up to ${slowest(some, 'diskMs')}`;
  if (first === undefined || last === undefined) {
    return `the machine kept its pace: over ${String(beats.length)} beats ${halves(beats)}. A test that ran out of time did so by itself`;
  }
  const until = clock(last.at.getTime() + took(last));
  return `the machine was slow in ${String(slow.length)} of ${String(beats.length)} beats, between ${clock(first.at.getTime())} and ${until} UTC: ${halves(slow)}. A test that ran out of time then may have waited for the machine`;
}

/** One beat, writing to `path`. A git that is not there or does not answer is a beat like any other. */
async function beat(path: string): Promise<Beat> {
  const at = new Date();
  const from = performance.now();
  const file = openSync(path, 'w');
  writeSync(file, 'x'.repeat(4_096));
  fsyncSync(file);
  closeSync(file);
  const written = performance.now();
  const git = Bun.spawn(['git', '--version'], {
    stdout: 'ignore',
    stderr: 'ignore',
    timeout: 60_000,
  });
  await git.exited;
  return { at, diskMs: written - from, startMs: performance.now() - written };
}

/** Beats until `done`, the next one `every` after the last ended: a slow machine gets fewer. */
export async function beatsUntil(
  done: Promise<unknown>,
  one: () => Promise<Beat>,
  every = EVERY_MS,
): Promise<readonly Beat[]> {
  const beats: Beat[] = [];
  const over = done.then(() => true);
  const pause = (): Promise<boolean> => Bun.sleep(every).then(() => false);
  do beats.push(await one());
  while (!(await Promise.race([over, pause()])));
  return beats;
}

if (import.meta.main) {
  const file = join(tmpdir(), `machine-beat-${Bun.randomUUIDv7()}`);
  const command = Bun.spawn(Bun.argv.slice(2), {
    stdio: ['inherit', 'inherit', 'inherit'],
    timeout: LONG_RUN_TIMEOUT_MS,
  });
  const beats = await beatsUntil(command.exited, () => beat(file));
  rmSync(file, { force: true });
  const code = await command.exited;
  if (code !== 0)
    console.error(`::notice title=The machine beside this run::${machineSaid(beats)}`);
  process.exit(code);
}
