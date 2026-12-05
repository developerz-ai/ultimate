// A gate step's deadline enforced: the tag every process a step starts carries, and the kill that
// leaves none of them behind. A hung step used to eat the whole CI job timeout and report nothing
// (#589); now it fails by name. The number itself is `verify-step-deadline.ts`'s.

import type { ExecResult, Runner } from './exec';
import { execOutput } from './exec';
import { heavyWaitClock } from './heavy';
import type { FailedRuns } from './verify-failed-runs';
import { failedRunsTally } from './verify-failed-runs';

/** Carried by every process a step starts, and inherited by everything those start in turn. */
export const STEP_TAG_ENV = 'ULTIMATE_VERIFY_STEP';

/** `bun test`-style "the command was stopped" exit, as `timeout(1)` reports it. */
const EXPIRED_EXIT = 124;

/** A process the kill found, as it was the moment before it died. */
export interface KilledProcess {
  readonly pid: number;
  /** Its argv, clipped — a `bun test` coordinator's names every file of its batch. */
  readonly command: string;
  /** Its parent's pid, read before the kill: a `bun test --parallel` worker's is its run's. */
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
   * How many of its `--parallel` workers the deadline's own kill stopped, counted by parent pid.
   * Each prints one `✗ <file> (worker crashed: SIGKILL)` after everything before it; an earlier
   * such line (an OOM kill, a test killing its own worker) is the run's own crash. Absent is none.
   */
  readonly stoppedWorkers?: number;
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

export interface StepGuard {
  /** `runner`, with every child tagged — and refusing to start one once the step has expired. */
  readonly runner: Runner;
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
      const run = runner(command, {
        ...options,
        env: { ...options.env, [STEP_TAG_ENV]: value },
        onSpawn: (spawnedPid) => {
          pid = spawnedPid;
          spawned.set(spawnedPid, command);
          options.onSpawn?.(spawnedPid);
        },
      });
      inFlight.set(run, { command, startedAt: performance.now(), pid: () => pid });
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
        if (pid !== undefined) spawned.delete(pid);
      }
    },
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
        ([run, { command, startedAt, pid }]) =>
          [run, command, Math.round(at - startedAt), pid()] as const satisfies WaitingRun,
      );
      if (windows) {
        const killed = await killTrees(spawned, platform.killTree ?? taskkillTree);
        return { killed, inFlight: await settleAll(waiting), ...progress };
      }
      const workers = await killTagged(tag, undefined, isTestWorker);
      if (workers.length > 0) {
        await raceDeadline(Promise.allSettled(waiting.map(([run]) => run)), CRASH_REPORT_MS);
      }
      const rest = await killTagged(tag);
      const killed = [...workers, ...rest.filter((one) => workers.every((w) => w.pid !== one.pid))];
      // After it: the kill closed the child's pipes, so its call now resolves with everything it
      // had printed — for `bun test`, the crash line of each file a worker was holding.
      return { killed, inFlight: await settleAll(waiting, workers), ...progress };
    },
  };
}

interface Waiting {
  readonly command: readonly string[];
  readonly startedAt: number;
  /** Its pid once spawned: the parent of every worker a `bun test --parallel` starts. */
  readonly pid: () => number | undefined;
}

/** A run the deadline found in flight: its call, its argv, how long it ran, and its pid. */
type WaitingRun = readonly [Promise<ExecResult>, readonly string[], number, number | undefined];

/**
 * What each child had printed, once the kill closed its pipes — or just its argv past `SETTLE_MS` —
 * with how many of the `workers` the kill stopped were its own.
 */
function settleAll(
  waiting: readonly WaitingRun[],
  workers: readonly KilledProcess[] = [],
): Promise<readonly InFlightRun[]> {
  return Promise.all(
    waiting.map(async ([run, command, runningMs, pid]): Promise<InFlightRun> => {
      const raced = await raceDeadline(run.then(execOutput), SETTLE_MS).catch(() => undefined);
      const stopped = pid === undefined ? 0 : workers.filter((one) => one.parent === pid).length;
      const own = stopped === 0 ? {} : { stoppedWorkers: stopped };
      return raced === undefined || raced.timedOut
        ? { command, runningMs, ...own }
        : { command, output: raced.value, runningMs, ...own };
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
    const line = command.join(' ');
    killed.push({
      pid,
      command: line.length > COMMAND_CHARS ? `${line.slice(0, COMMAND_CHARS)}…` : line,
    });
  }
  return killed;
}

/** One process and the environment it was started with, as the platform reports it. */
export interface ProcessEnviron {
  readonly pid: number;
  /** Whatever text holds `NAME=value` pairs — NUL-separated on Linux, space-separated from `ps`. */
  readonly environ: string;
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

/** Linux: every process's start-time environment is a file. Unreadable ones are not ours. */
async function procfsProcesses(): Promise<readonly ProcessEnviron[] | undefined> {
  if (!(await Bun.file('/proc/self/environ').exists())) return undefined;
  const out: ProcessEnviron[] = [];
  for await (const entry of new Bun.Glob('[0-9]*').scan({ cwd: '/proc', onlyFiles: false })) {
    const pid = Number(entry);
    if (!Number.isSafeInteger(pid)) continue;
    const environ = await Bun.file(`/proc/${entry}/environ`)
      .text()
      .catch(() => undefined);
    if (environ !== undefined) out.push({ pid, environ });
  }
  return out;
}

/** One `ps` listing; past this the sweep answers what it has rather than outliving the step. */
const PS_TIMEOUT_MS = 10_000;

const PS_LISTING: readonly string[] = ['ps', 'axeww', '-o', 'pid=,command='];

/**
 * Elsewhere (macOS, BSD): `ps` in its BSD spelling — `e` prints each process's environment after
 * its command, `ww` never truncates it. The same spelling answers on Linux, which is where it is
 * tested; procfs is preferred there because it needs no process and no parsing.
 */
export async function psProcesses(
  argv: readonly string[] = PS_LISTING,
  timeoutMs: number = PS_TIMEOUT_MS,
): Promise<readonly ProcessEnviron[]> {
  try {
    const ps = Bun.spawn([...argv], {
      stdout: 'pipe',
      stderr: 'ignore',
      // The deadline's own sweep: a `ps` that hangs would hang the step it exists to end. SIGKILL,
      // never the default SIGTERM, which a wedged child may ignore and so outlive the bound.
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
    });
    const [text, code] = await Promise.all([new Response(ps.stdout).text(), ps.exited]);
    // A listing cut short by the timeout is NOT a smaller table: read as one, a tagged worker past
    // the cut is "nothing left to kill". Unreadable, exactly like a `ps` that never ran.
    if (code !== 0) return [];
    return text.split('\n').flatMap((line) => {
      const match = /^\s*(\d+)\s+(.*)$/.exec(line);
      return match === null ? [] : [{ pid: Number(match[1]), environ: match[2] ?? '' }];
    });
  } catch {
    return [];
  }
}

const SWEEPS = 5;

const COMMAND_CHARS = 240;

/**
 * A process's argv, read BEFORE it is killed — afterwards there is nothing to read. procfs where
 * there is one, `ps` otherwise; a process that is already gone is named by its pid alone.
 */
async function commandOf(pid: number): Promise<string> {
  let text = await Bun.file(`/proc/${String(pid)}/cmdline`)
    .text()
    .catch(() => '');
  if (text === '') text = await psColumn('command', pid);
  const line = text.split('\0').join(' ').trim();
  return line.length > COMMAND_CHARS ? `${line.slice(0, COMMAND_CHARS)}…` : line;
}

/** One `ps` column for one pid, bounded like the listing; empty when it cannot be read. */
async function psColumn(column: string, pid: number): Promise<string> {
  try {
    const ps = Bun.spawn(['ps', '-ww', '-o', `${column}=`, '-p', String(pid)], {
      stdout: 'pipe',
      stderr: 'ignore',
      timeout: PS_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
    const text = await new Response(ps.stdout).text();
    await ps.exited;
    return text;
  } catch {
    return '';
  }
}

/**
 * A process's parent pid, read BEFORE it is killed, like its argv. procfs's `stat` is
 * `pid (comm) state ppid …` and `comm` may hold spaces and parentheses, so it is read past the
 * LAST `)`.
 */
async function parentOf(pid: number): Promise<number | undefined> {
  const stat = await Bun.file(`/proc/${String(pid)}/stat`)
    .text()
    .catch(() => '');
  const text =
    stat === ''
      ? await psColumn('ppid', pid)
      : (stat
          .slice(stat.lastIndexOf(')') + 1)
          .trim()
          .split(' ')[1] ?? '');
  const parent = Number(text.trim());
  return Number.isSafeInteger(parent) && parent > 0 ? parent : undefined;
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
    (await procfsProcesses()) ?? (await psProcesses()),
  /** Kill only the processes whose command line this accepts. Absent kills every tagged one. */
  only?: (command: string) => boolean,
): Promise<readonly KilledProcess[]> {
  const killed = new Map<number, KilledProcess>();
  // Read once per pid and BEFORE the first signal: a worker exits on its own the moment its
  // coordinator dies, and one read between two kills would find it already gone.
  const commands = new Map<number, string>();
  const parents = new Map<number, number | undefined>();
  for (let sweep = 0; sweep < SWEEPS; sweep += 1) {
    const processes = await list();
    const tagged = taggedPids(processes, tag).filter((pid) => pid !== process.pid);
    for (const pid of tagged) {
      if (!commands.has(pid)) commands.set(pid, await commandOf(pid));
    }
    const found =
      only === undefined ? tagged : tagged.filter((pid) => only(commands.get(pid) ?? ''));
    const fresh = found.filter((pid) => !killed.has(pid));
    if (found.length === 0) break;
    // Before any of them is signalled: a worker's parent is its run only while that run lives.
    for (const pid of found) if (!parents.has(pid)) parents.set(pid, await parentOf(pid));
    for (const pid of found) {
      const parent = parents.get(pid);
      try {
        process.kill(pid, 'SIGKILL');
        if (!killed.has(pid)) {
          const one = { pid, command: commands.get(pid) ?? '' };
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
 * `work`, or `{ timedOut: true }` once `ms` of its own time passes. Time queued for the machine
 * (`waited`, a monotonic clock) is not the step's: a gate behind another gate is not a hung one. The
 * abandoned promise is never unhandled.
 */
export async function raceDeadline<T>(
  work: Promise<T>,
  ms: number,
  waited: () => number = heavyWaitClock,
): Promise<{ readonly timedOut: false; readonly value: T } | { readonly timedOut: true }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const started = performance.now();
  const waitedAtStart = waited();
  const expired = new Promise<{ readonly timedOut: true }>((resolve) => {
    const arm = (delay: number): void => {
      timer = setTimeout(() => {
        const due = started + ms + (waited() - waitedAtStart);
        const left = due - performance.now();
        if (left > 0) arm(left);
        else resolve({ timedOut: true });
      }, delay);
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
