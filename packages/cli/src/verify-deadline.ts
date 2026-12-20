// A gate step's deadline enforced: the tag every process a step starts carries, and the kill that
// leaves none of them behind. A hung step used to eat the whole CI job timeout and report nothing
// (#589); now it fails by name. The number itself is `verify-step-deadline.ts`'s.

import { realPerformanceNow } from '@ultimat3/testing';
import type { ExecResult, OutputStream, Runner } from './exec';
import { execOutput } from './exec';
import { heavyWaitClock } from './heavy';
import type { ProcessEnviron } from './process-listing';
import { PS_TIMEOUT_MS, procfsProcesses, psProcesses } from './process-listing';
import type { FailedRuns } from './verify-failed-runs';
import { failedRunsTally } from './verify-failed-runs';
import { redactedArgv, shownCommandLine } from './verify-stalled-redact';
import { gateStops } from './verify-worker-stops';

/** Carried by every process a step starts, and inherited by everything those start in turn. */
export const STEP_TAG_ENV = 'ULTIMATE_VERIFY_STEP';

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
  /** How long it had been running when the deadline passed. */
  readonly runningMs?: number;
  /**
   * The files whose `--parallel` workers the deadline's own kill stopped: worker-stop lines the run
   * printed from that kill's first signal on, no more than the workers it killed under this run
   * (`verify-worker-stops.ts`). Any other `worker crashed: SIGKILL` line — an OOM kill, a test
   * killing its own worker — is the run's own crash. Absent is none.
   */
  readonly gateStops?: readonly string[];
}

/**
 * The runs a step had already seen settle when its deadline passed. A batched step (a coverage
 * run's slices) that finished ninety of them did not hang — it outgrew its deadline — and a
 * finding that cannot tell the two apart sends its reader hunting a stuck file that is not there.
 * A `type`: it rides in `Finding.meta`, which an interface is not assignable to.
 */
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
  /**
   * The runs that settled red BEFORE the deadline: their own failures, which the step's verdict
   * replaced by the timeout would otherwise drop — bounded, however many there were. Absent is none.
   */
  readonly failed?: FailedRuns;
}

/** A killed child's pipes close with it; this is only the bound on a runner that is not `exec`. */
const SETTLE_MS = 2_000;

/**
 * How a `bun test --parallel` worker is told from its coordinator: the flag bun starts each with
 * (probed on 1.4.0). Killing the WORKERS first is what names the stuck file — the coordinator
 * outlives them just long enough to print `✗ <file> (worker crashed: SIGKILL)` for whatever each
 * was holding, in every reporter mode: plain, GitHub Actions' `::group::`, and the failures-only
 * one an agent's shell switches on. A file's own header line cannot do it — bun prints that as
 * results stream, so a file stuck in its third test has one.
 */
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
  /** Stop the step: no further child starts, every tagged process is killed, and what was in flight is told. */
  expire(): Promise<StepExpiry>;
}

/**
 * The step's own view of the subprocess boundary. The tag is an ENVIRONMENT variable rather than a
 * pid list or a process group because it is the one mark a grandchild keeps after its parent dies:
 * `bun test --parallel` workers, `bunx`'s child and an e2e browser are all re-parented to init the
 * moment the process this file started exits, and a walk down the ppid chain loses them there.
 *
 * A nested gate (a test that runs `x verify`) appends its tag to the one it inherited, so the
 * outer step's kill still finds the inner step's children.
 *
 * Windows reads no process's environment, so there the tag finds nothing: every child's pid is
 * recorded at spawn (`ExecOptions.onSpawn`) and `expire` tree-kills each one (`taskkillTree`).
 */
export function guardStep(
  runner: Runner,
  tag: string,
  env: Readonly<Record<string, string | undefined>> = Bun.env,
  platform: PlatformKill = {},
): StepGuard {
  let expired = false;
  // Keyed by the promise itself: two batches of one step may run the very same argv.
  const inFlight = new Map<Promise<ExecResult>, Waiting>();
  // Settled runs, counted only before the deadline: a kill settles the rest, and those are not
  // progress.
  let finished = { runs: 0, slowestMs: 0 };
  const failed = failedRunsTally();
  // real-clock: the idle limit judges a child's silence on the clock a test cannot pin.
  let lastAt = realPerformanceNow();
  let tail = '';
  // Every child's pid, recorded the moment it exists and dropped when its run settles (a settled
  // pid may be reused). Windows reads no process's environment, so this is the step's only handle.
  const spawned = new Map<number, readonly string[]>();
  const windows = (platform.platform ?? process.platform) === 'win32';
  const inherited = env[STEP_TAG_ENV];
  const value = inherited === undefined || inherited === '' ? tag : `${inherited} ${tag}`;
  return {
    runner: async (command, options): Promise<ExecResult> => {
      // The step's own code keeps running after its deadline — a batch loop moves on to the next
      // batch when the killed one returns — and a child started then would outlive the gate.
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
      const printed = { stdout: 0, stderr: 0 };
      const run = runner(command, {
        ...options,
        env: { ...options.env, [STEP_TAG_ENV]: value },
        onSpawn: (spawnedPid) => {
          pid = spawnedPid;
          lastAt = realPerformanceNow();
          spawned.set(spawnedPid, command);
          options.onSpawn?.(spawnedPid);
        },
        onOutput: (stream, text) => {
          printed[stream] += text.length;
          lastAt = realPerformanceNow();
          tail = (tail + text).slice(-TAIL_CHARS);
          options.onOutput?.(stream, text);
        },
      });
      inFlight.set(run, {
        command,
        startedAt: performance.now(),
        pid: () => pid,
        printed: () => ({ ...printed }),
      });
      try {
        const result = await run;
        if (!expired) {
          finished = {
            runs: finished.runs + 1,
            slowestMs: Math.max(finished.slowestMs, result.durationMs),
          };
          if (!result.ok) failed.add(command, execOutput(result));
        }
        return result;
      } finally {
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
    async expire(): Promise<StepExpiry> {
      expired = true;
      const red = failed.read();
      const progress = {
        ...(finished.runs === 0 ? {} : { finished }),
        ...(red === undefined ? {} : { failed: red }),
      };
      // Before the kill: a killed child settles its runner call, which takes it off the map.
      const at = performance.now();
      const waiting = [...inFlight].map(
        ([run, { command, startedAt, pid, printed }]): WaitingRun => ({
          run,
          command,
          runningMs: Math.round(at - startedAt),
          pid: pid(),
          printed,
        }),
      );
      if (windows) {
        const killed = await killTrees(spawned, platform.killTree ?? taskkillTree);
        return { killed, inFlight: await settleAll(waiting), ...progress };
      }
      // What each had printed at the first signal, not before the listing: only a crash line
      // after this mark can be the kill's — one printed during the scan is the run's own.
      let marks: readonly Printed[] = [];
      const workers = await killTagged(tag, undefined, isTestWorker, () => {
        marks = waiting.map(({ printed }) => printed());
      });
      if (workers.length > 0) {
        await raceDeadline(Promise.allSettled(waiting.map(({ run }) => run)), CRASH_REPORT_MS);
      }
      const rest = await killTagged(tag);
      const killed = [...workers, ...rest.filter((one) => workers.every((w) => w.pid !== one.pid))];
      // After it: the kill closed the child's pipes, so its call now resolves with everything it
      // had printed — for `bun test`, the crash line of each file a worker was holding.
      return { killed, inFlight: await settleAll(waiting, workers, marks), ...progress };
    },
  };
}

/** How much of each stream a run had printed — counted by `ExecOptions.onOutput`. */
type Printed = Readonly<Record<OutputStream, number>>;

interface Waiting {
  readonly command: readonly string[];
  readonly startedAt: number;
  /** Its pid once spawned: the parent of every worker a `bun test --parallel` starts. */
  readonly pid: () => number | undefined;
  readonly printed: () => Printed;
}

/** A run the deadline found in flight, and how much it has printed so far. */
interface WaitingRun {
  readonly run: Promise<ExecResult>;
  readonly command: readonly string[];
  readonly runningMs: number;
  readonly pid: number | undefined;
  readonly printed: () => Printed;
}

/**
 * What each child had printed, once the kill closed its pipes — or just its argv past `SETTLE_MS` —
 * with the files the kill of its own `workers` stopped.
 */
function settleAll(
  waiting: readonly WaitingRun[],
  workers: readonly KilledProcess[] = [],
  marks: readonly Printed[] = [],
): Promise<readonly InFlightRun[]> {
  return Promise.all(
    waiting.map(async ({ run, command, runningMs, pid }, index): Promise<InFlightRun> => {
      const raced = await raceDeadline(run, SETTLE_MS).catch(() => undefined);
      if (raced === undefined || raced.timedOut) return { command, runningMs };
      const result = raced.value;
      // No mark is no signal sent: everything it printed came before any kill.
      const mark = marks[index] ?? { stdout: result.stdout.length, stderr: result.stderr.length };
      const after = `${result.stdout.slice(mark.stdout)}\n${result.stderr.slice(mark.stderr)}`;
      const alive = pid === undefined ? 0 : workers.filter((one) => one.parent === pid).length;
      const stops = gateStops(after, alive);
      const own = stops.length === 0 ? {} : { gateStops: stops };
      return { command, output: execOutput(result), runningMs, ...own };
    }),
  );
}

/** Kills `pid` and every process under it; answers whether it did. */
export type KillTree = (pid: number) => Promise<boolean>;

/** The platform a guard kills on, injectable so the Windows path runs on any host's tests. */
export interface PlatformKill {
  /** `process.platform` unless a test names one. */
  readonly platform?: string;
  /** Windows' tree kill. Absent is `taskkill /T /F /PID`. */
  readonly killTree?: KillTree;
}

/**
 * Windows: `taskkill /T /F` — the tree under the pid, forced. POSIX's tag sweep cannot run there
 * (no process exposes its environment) and `process.kill` ends one process, leaving a
 * `bun test --parallel` coordinator's workers behind. Bounded like `ps`, for the same reason.
 */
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

/**
 * Every recorded child, each with its tree, named by the argv it was started with. A child that
 * already exited is not recorded — its run settled — so what is left is what was still running.
 * A grandchild whose parent already exited is out of reach here: Windows keeps no tag to find it.
 */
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

/** The pids whose environment carries `tag` as one word of `STEP_TAG_ENV`'s value. */
export function taggedPids(processes: readonly ProcessEnviron[], tag: string): readonly number[] {
  const marker = `${STEP_TAG_ENV}=`;
  const pids: number[] = [];
  for (const one of processes) {
    for (const pair of one.environ.split('\0')) {
      const at = pair.indexOf(marker);
      if (at < 0) continue;
      // From `ps`, the pair is one line of space-separated pairs: the value runs to the next
      // ` NAME=`, and a tag never holds `=`.
      const value = pair.slice(at + marker.length).split(/ (?=[A-Za-z_][A-Za-z0-9_]*=)/)[0] ?? '';
      if (value.split(' ').includes(tag)) pids.push(one.pid);
    }
  }
  return pids;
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
