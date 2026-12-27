// How `coverage-gate.ts --all` spends one runner's cores: the workers a unit's `bun test` gets, what
// a unit weighs when shards are dealt, the env that keeps side-by-side units off one service, and
// the pool that never leases more cores than the runner has. Scheduling only — what a unit
// measures, and the verdict on it, are the gate's.

// why: Bun ships no synchronous file read; the env file is read once, before any unit starts.
import { readFileSync } from 'node:fs';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { renderFixShellArg } from '@ultimat3/core';
import { redactedText } from '../../packages/cli/src/verify-stalled-redact';

/**
 * Test files one `bun test` worker is handed before a unit is widened by another. A unit at or
 * under it runs in ONE process, the command this gate always ran; past it, `--parallel`.
 *
 * 200, because a widened unit runs every file isolated (`testCommand`), and isolation re-imports
 * the module graph per file: measured 2026-11-05 on one box, `core` (184 files) went 17 s → 34 s
 * on three workers, `ai` 3.7 s → 8.4 s, `scraping` 1.9 s → 5.8 s. It pays only where one process
 * is the shard's whole wall clock: `cli`, 664 files, 430 s in one process on a runner (run
 * 42032367633), 1078 CPU-seconds and 233 s wall on four isolated workers here against 740 s in
 * one. On CI 2026-11-17: each `cli` part (4 workers), `scripts` (3), and `jobs`, `db`, `entity`,
 * `testing`, `realtime`, `core` (2).
 */
export const FILES_PER_WORKER = 200;

/** Workers for a unit of `testFiles` files on a runner of `jobs` cores: one per share, capped. */
export const workersFor = (testFiles: number, jobs: number): number =>
  Math.max(1, Math.min(jobs, Math.ceil(testFiles / FILES_PER_WORKER)));

/** The cores of `ubuntu-latest`, which `PART_MS` is sized for: a full part is four workers' work. */
export const PART_WORKERS = 4;

/**
 * Workers for one PART of a cut unit (`coverage-parts.ts`), capped by the runner. A part is cut by
 * WEIGHT, so its file count says nothing about its length: `cli#1/3`, the 49 heaviest files, got
 * one worker from `FILES_PER_WORKER` and ran 262-361 s on a four-core runner — the end of the run
 * (docs/history/ci-split.md, 2026-12-23).
 */
export const partWorkersFor = (testFiles: number, jobs: number): number =>
  Math.max(1, Math.min(jobs, Math.max(PART_WORKERS, workersFor(testFiles, jobs))));

/**
 * How many cores the gate leases out at once. Each unit is already its own `bun test` process —
 * the isolation this gate exists for — so running them side by side changes nothing a suite can
 * observe except the clock, and serially `--all` was 3m38s on a 12-core box that sat mostly idle.
 * Defaults to every core; `--jobs 1` is the serial run.
 */
export function concurrency(flag: string | undefined): number | undefined {
  if (flag === undefined) return Math.max(1, navigator.hardwareConcurrency);
  const n = Number(flag);
  return Number.isInteger(n) && n >= 1 ? n : undefined;
}

/**
 * Maps `items` through `run`, each holding `weightOf(item)` of `capacity` cores while it runs, and
 * answers in input order. The widest starts first — the long pole begun last is the whole wall
 * clock — and a narrow item takes the cores a wide one leaves free rather than waiting behind it.
 * A weight over `capacity` is clamped to it: it runs alone, never forever queued.
 */
export function leasePool<T, R>(
  items: readonly T[],
  capacity: number,
  weightOf: (item: T) => number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  const weight = items.map((item) => Math.max(1, Math.min(capacity, weightOf(item))));
  // Widest first; equal weights keep input order, so one tree schedules one way.
  const queue = items.map((_, index) => index).sort((a, b) => (weight[b] ?? 1) - (weight[a] ?? 1));
  let free = capacity;
  let running = 0;
  return new Promise<R[]>((resolve, reject) => {
    let failed = false;
    const fill = (): void => {
      if (failed) return;
      if (queue.length === 0 && running === 0) {
        resolve(out);
        return;
      }
      for (let at = 0; at < queue.length; ) {
        const index = queue[at] as number;
        const need = weight[index] ?? 1;
        if (need > free) {
          at += 1;
          continue;
        }
        queue.splice(at, 1);
        free -= need;
        running += 1;
        run(items[index] as T).then(
          (value) => {
            out[index] = value;
            free += need;
            running -= 1;
            fill();
          },
          (error: unknown) => {
            failed = true;
            reject(error);
          },
        );
      }
    };
    fill();
  });
}

/**
 * Core-seconds each unit cost — wall seconds × the workers it ran on, as the gate prints them
 * (`418.8s  cli … (4 workers)`) — what `--shard` deals units by; a unit cut into parts
 * (`coverage-parts.ts`) deals each part at its share. Measured ON CI, the mean of the ten green
 * main runs of 2026-12-25 that docs/history/ci-split.md lists, the ones the per-file weights are
 * read from (ubuntu-latest, four cores, no services); `cli` and `scripts` are their parts' sums. A
 * drifted number only moves the balance, never a verdict; a unit missing weighs the median. Refresh
 * from the runs' `packages` logs, never from one run:
 * `gh api --allow-escape-sequences repos/developerz-ai/ultimate/actions/jobs/<id>/logs | grep -E 's  [a-z#/0-9-]+  '`.
 */
export const UNIT_SECONDS: Readonly<Record<string, number>> = {
  action: 22,
  admin: 10,
  ai: 12,
  auth: 23,
  cache: 9,
  cli: 2806,
  core: 72,
  'create-ultimate': 4,
  db: 155,
  effects: 6,
  entity: 137,
  flags: 1,
  http: 6,
  i18n: 1,
  jobs: 195,
  mail: 11,
  manifest: 16,
  mcp: 3,
  money: 2,
  notify: 7,
  policy: 1,
  pwa: 4,
  query: 5,
  realtime: 119,
  render: 37,
  schema: 2,
  scraping: 45,
  scripts: 637,
  seo: 1,
  storage: 9,
  testing: 255,
  time: 4,
  ui: 84,
};

/** What `name` weighs when shards are dealt: its measured core-seconds, or the median's. */
export function unitWeight(
  name: string,
  measured: Readonly<Record<string, number>> = UNIT_SECONDS,
): number {
  const known = measured[name];
  if (known !== undefined) return known;
  const sorted = Object.values(measured).sort((a, b) => a - b);
  return sorted.length === 0 ? 1 : (sorted[Math.floor(sorted.length / 2)] as number);
}

/** The service URLs `docker/test-services.env` declares, and the `DATABASE_URL` tests fall back to. */
export function serviceKeys(root: string): readonly string[] {
  const text = readFileSync(join(root, 'docker', 'test-services.env'), 'utf8');
  const keys = [...text.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map((match) => match[1] as string);
  return [...keys, 'DATABASE_URL'];
}

/**
 * The env one unit's `bun test` runs in: this one, with every service URL taken away. Units run
 * side by side and a widened one runs as bun workers 1..n, so two units handed one
 * `TEST_DATABASE_URL` would each clone `ultimate_test_template_w1` and each drop the other's
 * (`packages/testing/src/template-db.ts`, `DROP DATABASE … WITH (FORCE)`). And the pins are
 * measured with no services (`coverage-pins.ts`): a laptop that sourced the env file reads the
 * runner's number, not one of its own.
 */
export function unitEnv(
  env: Readonly<Record<string, string | undefined>>,
  keys: readonly string[],
): Record<string, string> {
  const strip = new Set(keys);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !strip.has(key)) out[key] = value;
  }
  return out;
}

/**
 * One unit's whole suite, alone, before it is killed. `cli` is the longest: 1675 core-seconds
 * (`UNIT_SECONDS`), several minutes on its workers. A deadline, not a budget — what reaches it hung.
 */
export const UNIT_TIMEOUT_MS = 1_800_000;

/**
 * `--unit-timeout <seconds>`: a CI shard's deadline, set below its job's own timeout — a job
 * GitHub cancels keeps no log, so a hang past it was never named. Whole seconds, or `undefined`.
 */
export function unitTimeoutOf(raw: string | undefined): number | undefined {
  if (raw === undefined) return UNIT_TIMEOUT_MS;
  if (!/^[1-9][0-9]*$/.test(raw)) return undefined;
  return Number(raw) * 1000;
}

/** A test result or a file header in `bun test`'s output. */
const TEST_LINE = /^\s*(?:\((?:pass|fail|skip|todo)\) |\S+\.(?:test|spec)\.tsx?:$)/;

/**
 * The last `count` test lines a suite printed, newest last: what a unit killed at its deadline
 * reached. Under `--parallel` the files interleave, so it is the frontier, not one file's tail.
 */
export function lastTestLines(output: string, count: number): readonly string[] {
  return output
    .split('\n')
    .filter((line) => TEST_LINE.test(line))
    .slice(-count)
    .map((line) => line.trim());
}

/**
 * The unit's test files the output never named: under `--parallel` a file prints as it reports, so
 * at a deadline these are the ones still loading or running. An e2e path is never run here.
 */
export function unreportedFiles(output: string, files: readonly string[]): readonly string[] {
  return files.filter((file) => !/(?:^|\/)e2e\//.test(file) && !output.includes(`${file}:`));
}

/** `X_SPAWN_TIMED_OUT` for a unit killed at its deadline: the frontier, and who never reported. */
export function timedOutFinding(
  name: string,
  test: string,
  output: string,
  timeoutMs: number,
  files: readonly string[],
): { code: string; cause: string; fix: string } {
  // Cut whole, before a line is taken from it: this stands in a public CI log. The second one reads
  // it as printed, so a path is found in it, and what it answers is cut after: a path holds one too.
  const last = lastTestLines(redactedText(output), 6).join(' | ') || '(nothing)';
  const silent = redactedText(unreportedFiles(output, files).slice(0, 12).join(', ')) || '(none)';
  return {
    code: 'X_SPAWN_TIMED_OUT',
    cause: `bun test ${test} did not finish within ${String(timeoutMs)} ms and was killed; the last it printed: ${last}; never reported: ${silent}`,
    fix: `bun run scripts/coverage-gate.ts --package ${renderFixShellArg(name, '<unit>')} --json   # alone; a test that hangs is named by the last (pass) line before the stall`,
  };
}
