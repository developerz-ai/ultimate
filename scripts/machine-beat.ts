#!/usr/bin/env bun
// Runs a command with a beat beside it: once a second a small file is written through to the disk and
// git is started. One line at the end says when the machine stood still and which test files ran then;
// of a machine that did not, only a red command says so. A test over its deadline looks the same
// either way (2026-12-23: one 30 s test, Chrome 42 s for 5).
//
//   bun run scripts/machine-beat.ts bun test ./a.test.ts

// why: Bun has no fsync and no synchronous remove.
import { closeSync, fsyncSync, openSync, rmSync, writeSync } from 'node:fs';
// why: Bun exposes no tmpdir().
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { LONG_RUN_TIMEOUT_MS, repoRoot } from './lib/run';
import { RUNNING_FILES_ENV, runningFiles, runningFilesDir } from './lib/running-files';

/** One beat: when it began, how long each half of it took, and the test files running around it. */
export interface Beat {
  readonly at: Date;
  readonly diskMs: number;
  readonly startMs: number;
  readonly files: readonly string[];
}

const EVERY_MS = 1_000;
/**
 * Beside a full package run a small write took 0.7 s at most on 20 of 21 CI runners, a git 0.03 s; on
 * the one whose disk stood still, 7.2 s (2026-12-25).
 */
const SLOW_MS = 1_000;
/** The reader looks for the red file, so all of them: 100 s of a package part saw 30. A bound, no more. */
const NAMED_FILES = 40;

const slowest = (beats: readonly Beat[], of: 'diskMs' | 'startMs'): string =>
  `${(Math.max(0, ...beats.map((beat) => beat[of])) / 1_000).toFixed(2)} s`;
const clock = (at: number): string => new Date(at).toISOString().slice(11, 19);
const took = (beat: Beat): number => beat.diskMs + beat.startMs;

/** The test files of the slow beats, those that ran through most of them first. */
function ranThen(slow: readonly Beat[]): string {
  const times = new Map<string, number>();
  for (const file of slow.flatMap((beat) => beat.files)) {
    times.set(file, (times.get(file) ?? 0) + 1);
  }
  const files = [...times].toSorted((a, b) => b[1] - a[1]).map(([file]) => file);
  if (files.length === 0) return '';
  const more = files.length - NAMED_FILES;
  return `. Running then: ${files.slice(0, NAMED_FILES).join(', ')}${more > 0 ? ` and ${String(more)} more` : ''}`;
}

/** What the beats say about the machine, for a reader who has a red test and no other clue. */
export function machineSaid(beats: readonly Beat[], slowMs = SLOW_MS): string {
  const slow = beats.filter((beat) => took(beat) >= slowMs);
  const [first] = slow;
  const last = slow.at(-1);
  const halves = (some: readonly Beat[]): string =>
    `starting git took up to ${slowest(some, 'startMs')}, writing a small file up to ${slowest(some, 'diskMs')}`;
  if (first === undefined || last === undefined) {
    return `the machine kept its pace: over ${String(beats.length)} beats ${halves(beats)}. A test that ran out of time did so by itself`;
  }
  const until = clock(last.at.getTime() + took(last));
  return `the machine was slow in ${String(slow.length)} of ${String(beats.length)} beats, between ${clock(first.at.getTime())} and ${until} UTC: ${halves(slow)}. A test that ran out of time then may have waited for the machine${ranThen(slow)}`;
}

/** A red command has a line about its machine either way, a green one only when a beat was late. */
export const speaks = (code: number, beats: readonly Beat[], slowMs = SLOW_MS): boolean =>
  code !== 0 || beats.some((beat) => took(beat) >= slowMs);

/** One beat, writing to `path`. A git that is not there or does not answer is a beat like any other. */
async function beat(path: string, running: string): Promise<Beat> {
  const at = new Date();
  const before = runningFiles(running, repoRoot());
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
  const startMs = performance.now() - written;
  const files = [...new Set([...before, ...runningFiles(running, repoRoot())])];
  return { at, diskMs: written - from, startMs, files };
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

/** What a run is watched by; each has its value in CI, and a test hands in its own. */
interface Watch {
  readonly slowMs?: number;
  readonly every?: number;
  /** Where the small file is written: a CI job's own folder, on its disk. A /tmp may be in memory. */
  readonly disk?: string;
}

/** Runs `command` to its end with the beat beside it: its exit code, and the line if there is one. */
export async function runBeside(
  command: readonly string[],
  { slowMs, every, disk = Bun.env['RUNNER_TEMP'] ?? tmpdir() }: Watch = {},
): Promise<{ readonly code: number; readonly said: string | undefined }> {
  const file = join(disk, `machine-beat-${Bun.randomUUIDv7()}`);
  const running = runningFilesDir();
  const child = Bun.spawn([...command], {
    env: { ...Bun.env, [RUNNING_FILES_ENV]: running.path },
    stdio: ['inherit', 'inherit', 'inherit'],
    timeout: LONG_RUN_TIMEOUT_MS,
  });
  const beats = await beatsUntil(child.exited, () => beat(file, running.path), every);
  rmSync(file, { force: true });
  running.remove();
  const code = await child.exited;
  return { code, said: speaks(code, beats, slowMs) ? machineSaid(beats, slowMs) : undefined };
}

if (import.meta.main) {
  const { code, said } = await runBeside(Bun.argv.slice(2));
  if (said !== undefined) console.error(`::notice title=The machine beside this run::${said}`);
  process.exit(code);
}
