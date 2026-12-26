// Enforce a step's deadline without leaving any of its tagged descendants behind (#589).

import { realPerformanceNow } from '@ultimat3/testing';
import type { ExecResult, OutputStream, Runner } from './exec';
import { execOutput } from './exec';
import { heavyWaitClock } from './heavy';
import type { ProcessEnviron } from './process-listing';
import { PS_TIMEOUT_MS, procfsProcesses, psProcesses } from './process-listing';
import type { FailedRuns } from './verify-failed-runs';
import { failedRunsTally } from './verify-failed-runs';
import { redactedArgv, shownCommandLine } from './verify-stalled-redact';
import { STEP_TAG_ENV, taggedPids } from './verify-tagged';
import type { ReportFile, TimeoutReport } from './verify-timeout-junit';
import { isParallelTest, prepareTimeoutReport } from './verify-timeout-junit';
import { gateStops } from './verify-worker-stops';

export { STEP_TAG_ENV, taggedPids } from './verify-tagged';

/** `bun test`-style "the command was stopped" exit, as `timeout(1)` reports it. */
const EXPIRED_EXIT = 124;

/** A process the kill found, as it was the moment before it died. */
export interface KilledProcess {
  readonly pid: number;
  /** Its argv, clipped — a `bun test` coordinator's names every file of its batch. */
  readonly command: string;
  /** Its parent's pid, as listed before the kill: a `bun test --parallel` worker's is its run's. */
  readonly parent?: number;
}

/** A child the step was still waiting on when it expired. */
export interface InFlightRun {
  readonly command: readonly string[];
  /** Everything it had printed before the kill; absent when it did not settle after it. */
  readonly output?: string;
  readonly cwd?: string;
  readonly ok?: boolean;
  readonly report?: readonly ReportFile[];
  /** How long it had been running when the deadline passed. */
  readonly runningMs?: number;
  /** Legacy worker stops correlated to this guard's SIGKILL, not independent crashes. */
  readonly gateStops?: readonly string[];
}

/** Batched progress distinguishes a step that outgrew its deadline from a hang. */
export type StepProgress = {
  readonly runs: number;
  /** The longest any of them took, as its runner reported it. */
  readonly slowestMs: number;
};

/** What a step was doing when its deadline passed — `verify-stalled.ts` turns it into the finding. */
export interface StepExpiry {
  readonly killed: readonly KilledProcess[];
  readonly inFlight: readonly InFlightRun[];
  /** Absent is none: a step that never started a child, or a fixture that does not say. */
  readonly finished?: StepProgress;
  /** Bounded failure diagnostic, independent of the full transcript. */
  readonly failed?: FailedRuns;
  /** Full settled output, including green runs, with argv to identify test runs. */
  readonly settled?: readonly InFlightRun[];
  readonly selectedFiles?: readonly string[];
  readonly root?: string;
}

/** A killed child's pipes close with it; this is only the bound on a runner that is not `exec`. */
const SETTLE_MS = 2_000;

/** The legacy stop kills workers first so the coordinator can name what they were holding. */
const isTestWorker = (command: string): boolean => command.includes(' --test-worker');

/** How long a coordinator gets to say what its workers were holding before it is killed too. */
const CRASH_REPORT_MS = 1_500;

/** What a step's children are doing now — read by the idle limit (`verify-stalled-idle.ts`). */
export interface StepActivity {
  /** On the unfreezable clock: the last time a child started, printed or settled. */
  readonly lastAt: number;
  /** The pids of the children still running — the roots whose trees' CPU the idle limit reads. */
  readonly pids: readonly number[];
  /** Runs still in flight, spawned or not. */
  readonly inFlight: number;
  /** The children's latest output, both streams, its last `TAIL_CHARS`: where the last line is. */
  readonly tail: string;
}

const TAIL_CHARS = 2_048;

export interface StepGuard {
  /** `runner`, with every child tagged — and refusing to start one once the step has expired. */
  readonly runner: Runner;
  /** What the children are doing now: when they last did anything, and what they last printed. */
  activity(): StepActivity;
  /** Stop new spawns, sweep the tagged tree, and retain what was in flight. */
  expire(reason?: 'deadline'): Promise<StepExpiry>;
}

/** Descendants inherit the tag through reparenting and nested gates; Windows uses tree kill. */
export function guardStep(
  runner: Runner,
  tag: string,
  env: Readonly<Record<string, string | undefined>> = Bun.env,
  platform: PlatformKill = {},
): StepGuard {
  let expired = false;
  // Keyed by the promise itself: two batches of one step may run the very same argv.
  const inFlight = new Map<Promise<ExecResult>, Waiting>();
  let finished = { runs: 0, slowestMs: 0 };
  const failed = failedRunsTally();
  const settled: InFlightRun[] = [];
  // real-clock: the idle limit judges a child's silence on the clock a test cannot pin.
  let lastAt = realPerformanceNow();
  let tail = '';
  // Drop the pid when its run settles, before it may be reused.
  const spawned = new Map<number, readonly string[]>();
  const windows = (platform.platform ?? process.platform) === 'win32';
  const inherited = env[STEP_TAG_ENV];
  const value = inherited === undefined || inherited === '' ? tag : `${inherited} ${tag}`;
  return {
    runner: async (command, options): Promise<ExecResult> => {
      // A batch loop can still advance once the killed invocation returns.
      if (expired) {
        return {
          command,
          code: EXPIRED_EXIT,
          ok: false,
          stdout: '',
          stderr: 'not started: the step is past its deadline',
          durationMs: 0,
        };
      }
      let pid: number | undefined;
      const streams = { stdout: '', stderr: '' };
      const report =
        !windows && platform.deadlineJUnit && isParallelTest(command)
          ? prepareTimeoutReport(command)
          : undefined;
      const start = async (): Promise<ExecResult> =>
        runner(report?.command ?? command, {
          ...options,
          env: { ...options.env, [STEP_TAG_ENV]: value },
          onSpawn: (spawnedPid) => {
            pid = spawnedPid;
            lastAt = realPerformanceNow();
            spawned.set(spawnedPid, command);
            options.onSpawn?.(spawnedPid);
          },
          onOutput: (stream, text) => {
            streams[stream] += text;
            lastAt = realPerformanceNow();
            tail = (tail + text).slice(-TAIL_CHARS);
            options.onOutput?.(stream, text);
          },
        });
      const run = start();
      inFlight.set(run, {
        command,
        cwd: options.cwd,
        report,
        startedAt: performance.now(),
        pid: () => pid,
        printed: () => ({ stdout: streams.stdout.length, stderr: streams.stderr.length }),
        output: () => mergeStreams(streams),
      });
      try {
        const result = await run;
        if (!expired) {
          const evidence = report?.read();
          settled.push({
            command,
            cwd: options.cwd,
            ok: result.ok,
            output: mergeStreams(result),
            ...(evidence === undefined ? {} : { report: evidence }),
          });
          finished = {
            runs: finished.runs + 1,
            slowestMs: Math.max(finished.slowestMs, result.durationMs),
          };
          if (!result.ok) failed.add(command, execOutput(result));
        }
        return report === undefined ? result : { ...result, command };
      } finally {
        if (!expired) report?.dispose();
        inFlight.delete(run);
        lastAt = realPerformanceNow();
        if (pid !== undefined) spawned.delete(pid);
      }
    },
    activity: (): StepActivity => ({
      lastAt,
      pids: [...spawned.keys()],
      inFlight: inFlight.size,
      tail,
    }),
    async expire(reason): Promise<StepExpiry> {
      expired = true;
      const red = failed.read();
      const progress = {
        settled: [...settled],
        ...(finished.runs === 0 ? {} : { finished }),
        ...(red === undefined ? {} : { failed: red }),
      };
      // Before the kill: a killed child settles its runner call, which takes it off the map.
      const at = performance.now();
      const waiting = [...inFlight].map(
        ([run, { startedAt, pid, ...entry }]): WaitingRun => ({
          ...entry,
          run,
          runningMs: Math.round(at - startedAt),
          pid: pid(),
        }),
      );
      if (windows) {
        const killed = await killTrees(spawned, platform.killTree ?? taskkillTree);
        return { killed, inFlight: await settleAll(waiting), ...progress };
      }
      const reporting = reason === 'deadline' && waiting.some(({ report }) => report !== undefined);
      const reports = reporting ? await finishReports(tag, waiting, spawned) : undefined;
      // A legacy stop still uses worker crash lines, attributed after the first signal.
      let marks: readonly Printed[] = [];
      const workers = await killTagged(tag, undefined, isTestWorker, () => {
        marks = waiting.map(({ printed }) => printed());
      });
      if (workers.length > 0) {
        await raceDeadline(Promise.allSettled(waiting.map(({ run }) => run)), CRASH_REPORT_MS);
      }
      const rest = await killTagged(tag);
      const killed = [...workers, ...rest.filter((one) => workers.every((w) => w.pid !== one.pid))];
      return { killed, inFlight: await settleAll(waiting, workers, marks, reports), ...progress };
    },
  };
}

/** How much of each stream a run had printed — counted by `ExecOptions.onOutput`. */
type Printed = Readonly<Record<OutputStream, number>>;

const mergeStreams = ({ stdout, stderr }: Readonly<Record<OutputStream, string>>): string =>
  stdout === '' || stderr === '' ? stdout + stderr : `${stdout}\n${stderr}`;

interface Waiting {
  readonly command: readonly string[];
  readonly cwd: string;
  readonly report: TimeoutReport | undefined;
  readonly startedAt: number;
  /** Its pid once spawned: the parent of every worker a `bun test --parallel` starts. */
  readonly pid: () => number | undefined;
  readonly printed: () => Printed;
  readonly output: () => string;
}

interface WaitingRun extends Omit<Waiting, 'pid' | 'startedAt'> {
  readonly run: Promise<ExecResult>;
  readonly runningMs: number;
  readonly pid: number | undefined;
}

async function finishReports(
  tag: string,
  waiting: readonly WaitingRun[],
  spawned: ReadonlyMap<number, readonly string[]>,
): Promise<ReadonlyMap<Promise<ExecResult>, readonly ReportFile[]>> {
  const reports = new Map<Promise<ExecResult>, readonly ReportFile[]>();
  const listing = procfsProcesses(STEP_TAG_ENV).then((found) => found ?? psProcesses());
  const tagged = new Set(taggedPids(await listing.catch(() => []), tag));
  await Promise.all(
    waiting.map(async ({ pid, report, run }) => {
      if (report === undefined || pid === undefined || pid === process.pid || !tagged.has(pid)) {
        return;
      }
      try {
        const argv = await commandOf(pid);
        const flag = report.command.at(-1) ?? '\0';
        if (!spawned.has(pid) || !`${argv.raw} `.includes(` ${flag} `)) return;
        process.kill(pid, 'SIGTERM');
        const done = await raceDeadline(run, CRASH_REPORT_MS, () => 0);
        if (!done.timedOut) {
          const files = report.read();
          if (files !== undefined) reports.set(run, files);
        }
      } catch {
        // The forced tag sweep below still owns all cleanup.
      }
    }),
  );
  return reports;
}

function settleAll(
  waiting: readonly WaitingRun[],
  workers: readonly KilledProcess[] = [],
  marks: readonly Printed[] = [],
  reports: ReadonlyMap<Promise<ExecResult>, readonly ReportFile[]> = new Map(),
): Promise<readonly InFlightRun[]> {
  return Promise.all(
    waiting.map(async (entry, index): Promise<InFlightRun> => {
      const { run, command, cwd, runningMs, pid, output, report } = entry;
      const raced = await raceDeadline(run, SETTLE_MS).catch(() => undefined);
      report?.dispose();
      // A complete report is only read on coordinator exit; otherwise keep the streamed capture.
      const evidence = reports.get(run);
      const info = { command, cwd, runningMs, ...(evidence ? { report: evidence } : {}) };
      if (raced === undefined || raced.timedOut) return { ...info, output: output() };
      const result = raced.value;
      // No mark is no signal sent: everything it printed came before any kill.
      const mark = marks[index] ?? { stdout: result.stdout.length, stderr: result.stderr.length };
      const after = `${result.stdout.slice(mark.stdout)}\n${result.stderr.slice(mark.stderr)}`;
      const alive = pid === undefined ? 0 : workers.filter((one) => one.parent === pid).length;
      const stops = gateStops(after, alive);
      const gate = stops.length > 0 ? { gateStops: stops } : {};
      return { ...info, output: mergeStreams(result), ...gate };
    }),
  );
}

/** Kills `pid` and every process under it; answers whether it did. */
export type KillTree = (pid: number) => Promise<boolean>;

/** The platform a guard kills on, injectable so the Windows path runs on any host's tests. */
export interface PlatformKill {
  readonly deadlineJUnit?: boolean;
  /** `process.platform` unless a test names one. */
  readonly platform?: string;
  /** Windows' tree kill. Absent is `taskkill /T /F /PID`. */
  readonly killTree?: KillTree;
}

/** Windows needs a bounded tree kill: no environment tag listing is available there. */
export async function taskkillTree(pid: number): Promise<boolean> {
  try {
    const proc = Bun.spawn(['taskkill', '/T', '/F', '/PID', String(pid)], {
      stdout: 'ignore',
      stderr: 'ignore',
      timeout: PS_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
    return (await proc.exited) === 0;
  } catch {
    return false;
  }
}

/** Kill live recorded roots with their trees; Windows cannot find reparented grandchildren. */
export async function killTrees(
  spawned: ReadonlyMap<number, readonly string[]>,
  killTree: KillTree,
): Promise<readonly KilledProcess[]> {
  const killed: KilledProcess[] = [];
  for (const [pid, command] of spawned) {
    if (pid === process.pid || !(await killTree(pid))) continue;
    // Cut per argument, before the join: a joined line cannot tell where a secret value ends.
    killed.push({ pid, command: clipped(redactedArgv(command)) });
  }
  return killed;
}

const SWEEPS = 5;

const COMMAND_CHARS = 240;

/** Cut to `COMMAND_CHARS`, marked when it was. */
const clipped = (line: string): string =>
  line.length > COMMAND_CHARS ? `${line.slice(0, COMMAND_CHARS)}…` : line;

/** A process's command line twice: as matched (`only`), and as a finding may show it. */
interface CommandLine {
  readonly raw: string;
  readonly shown: string;
}

/**
 * A process's argv, read BEFORE it is killed — afterwards there is nothing to read. procfs where
 * there is one (NUL-separated, so cut per argument), `ps` otherwise (one line, shown as its
 * program only: `verify-stalled-redact.ts`); a process that is already gone is its pid alone.
 */
async function commandOf(pid: number): Promise<CommandLine> {
  const proc = await Bun.file(`/proc/${String(pid)}/cmdline`)
    .text()
    .catch(() => '');
  if (proc !== '') {
    return { raw: proc.split('\0').join(' ').trim(), shown: clipped(shownCommandLine(proc, true)) };
  }
  let text = '';
  try {
    const ps = Bun.spawn(['ps', '-ww', '-o', 'command=', '-p', String(pid)], {
      stdout: 'pipe',
      stderr: 'ignore',
      timeout: PS_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
    text = await new Response(ps.stdout).text();
    await ps.exited;
  } catch {
    text = '';
  }
  return { raw: text.trim(), shown: clipped(shownCommandLine(text, false)) };
}

/**
 * SIGKILL every process carrying `tag`, and sweep again until a pass finds none: a worker can fork
 * between the listing and its own death. Never this process — a nested gate carries the outer tag.
 * Returns the processes it killed, each with the command line it was running and its parent.
 */
export async function killTagged(
  tag: string,
  /** The process table. Absent is this platform's: procfs where there is one, `ps` otherwise. */
  list: () => Promise<readonly ProcessEnviron[]> = async () =>
    (await procfsProcesses(STEP_TAG_ENV)) ?? (await psProcesses()),
  /** Kill only the processes whose command line this accepts. Absent kills every tagged one. */
  only?: (command: string) => boolean,
  /** Told once, right before the first signal — after the listing, however long that took. */
  signalling?: () => void,
): Promise<readonly KilledProcess[]> {
  const killed = new Map<number, KilledProcess>();
  // Read once per pid and BEFORE the first signal: a worker exits on its own the moment its
  // coordinator dies, and one read between two kills would find it already gone.
  const commands = new Map<number, CommandLine>();
  // From the listing itself, never a lookup per pid between it and the signal.
  const parents = new Map<number, number>();
  for (let sweep = 0; sweep < SWEEPS; sweep += 1) {
    const processes = await list();
    const tagged = taggedPids(processes, tag).filter((pid) => pid !== process.pid);
    for (const one of processes) {
      if (one.parent !== undefined && !parents.has(one.pid)) parents.set(one.pid, one.parent);
    }
    for (const pid of tagged) {
      if (!commands.has(pid)) commands.set(pid, await commandOf(pid));
    }
    const found =
      only === undefined ? tagged : tagged.filter((pid) => only(commands.get(pid)?.raw ?? ''));
    const fresh = found.filter((pid) => !killed.has(pid));
    if (found.length === 0) break;
    if (killed.size === 0) signalling?.();
    for (const pid of found) {
      const parent = parents.get(pid);
      try {
        process.kill(pid, 'SIGKILL');
        if (!killed.has(pid)) {
          const one = { pid, command: commands.get(pid)?.shown ?? '' };
          killed.set(pid, parent === undefined ? one : { ...one, parent });
        }
      } catch {
        // Already gone between the listing and the signal — which is the outcome wanted.
      }
    }
    // A killed process stays listed until it is reaped; nothing NEW on a pass means it is done.
    if (fresh.length === 0) break;
    await Bun.sleep(20);
  }
  return [...killed.values()];
}

/**
 * The longest delay one `setTimeout` may hold. A `setTimeout` past this fires at once; re-arming
 * with the same oversized delay would spin with no verdict (`MAX_DEADLINE_MS` in step-deadline.ts).
 */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * `work`, or `{ timedOut: true }` once `ms` of its own time passes. Time queued for the machine
 * (`waited`, a monotonic clock) is not the step's: a gate behind another gate is not a hung one. The
 * abandoned promise is never unhandled. Elapsed time is measured on the unfreezable clock: pinning
 * `performance.now()` must not hold a verdict past the deadline. Re-arm delays are clamped so a
 * large wait credit cannot turn the timer into an instant-fire spin.
 */
export async function raceDeadline<T>(
  work: Promise<T>,
  ms: number,
  waited: () => number = heavyWaitClock,
): Promise<{ readonly timedOut: false; readonly value: T } | { readonly timedOut: true }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // real-clock: the deadline must elapse even when a test pins performance.now.
  const started = realPerformanceNow();
  const waitedAtStart = waited();
  const expired = new Promise<{ readonly timedOut: true }>((resolve) => {
    const arm = (delay: number): void => {
      timer = setTimeout(
        () => {
          const due = started + ms + (waited() - waitedAtStart);
          // real-clock: same clock as `started`; a pinned performance.now would never advance here.
          const left = due - realPerformanceNow();
          if (left > 0) arm(Math.min(left, MAX_TIMER_MS));
          else resolve({ timedOut: true });
        },
        Math.min(Math.max(delay, 0), MAX_TIMER_MS),
      );
    };
    arm(ms);
  });
  try {
    const raced = await Promise.race([
      work.then((value) => ({ timedOut: false as const, value })),
      expired,
    ]);
    if (raced.timedOut) work.catch(() => undefined);
    return raced;
  } finally {
    clearTimeout(timer);
  }
}
