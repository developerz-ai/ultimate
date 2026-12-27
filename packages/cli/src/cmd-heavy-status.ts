// `x heavy status`: the machine, its ledger as a whole and by line, who holds each reservation and how
// long the oldest waiter has stood there. A read that changes nothing, and never fails on a plan.

// why: Bun exposes no load average, core count or total-memory primitive.
import { availableParallelism, loadavg } from 'node:os';
import { isUltimateError } from '@ultimat3/core';
import type { CommandContext } from './command';
import { describeEntry, heavyState, SHORT_LINE } from './heavy';
import type { MadeAt } from './heavy-age';
import { ageMsOf, ageText, machineUpMs } from './heavy-age';
import { coreCap, runnableTasks } from './heavy-cores';
import type { LedgerEntry, LedgerHold } from './heavy-files';
import { holderPids, isProcessRunning, isStopped } from './heavy-holders';
import type { LedgerView } from './heavy-ledger';
import { readLedger } from './heavy-ledger';
import { cpuGateOn, cpuText, readCpuPressure } from './heavy-pressure';
import { SHORT_LIMIT_MS, SHORT_PLACES, takenInShort } from './heavy-short';
import { availableMemoryBytes, detectMemoryLimit, liveAvailableBytes } from './memory-limit';
import { msg } from './messages';
import type { CommandResult, JsonValue } from './output';
import type { WorkerPlan } from './test-workers';
import { limitsLine } from './test-workers';
import { readVerifyFloor } from './verify-floor';
import { suiteKey, suitePlan } from './worker-peaks';

const gb = (bytes: number): string => (bytes / 2 ** 30).toFixed(1);

/**
 * A reservation by the processes keeping it: its wrapper may be gone while its command runs on.
 * `waiting` have the file open for the instant they read it, and hold nothing.
 */
async function holdProcesses(hold: LedgerHold, waiting: ReadonlySet<number>, ctx: CommandContext) {
  const pids = await holderPids(hold.file, ctx.runner, ctx.cwd);
  return {
    wrapperAlive: pids === undefined ? isProcessRunning(hold.pid) : pids.includes(hold.pid),
    childPids: (pids ?? []).filter((pid) => pid !== hold.pid && !waiting.has(pid)),
  };
}

type HoldProcesses = Awaited<ReturnType<typeof holdProcesses>>;

const pidsText = (hold: LedgerHold, processes: HoldProcesses): string =>
  [
    msg(processes.wrapperAlive ? 'cli.heavy.status.wrapper' : 'cli.heavy.status.wrapperGone', {
      pid: hold.pid,
    }),
    ...(processes.childPids.length === 0
      ? []
      : [msg('cli.heavy.status.command', { pids: processes.childPids.join(', ') })]),
  ].join(', ');

/** The plan, or the coded refusal that stopped it: status reports either, and never fails on it. */
async function planOrRefusal(
  env: CommandContext['env'],
  suite: string,
): Promise<WorkerPlan | { readonly code: string; readonly cause: string }> {
  try {
    return await suitePlan(env, suite);
  } catch (error) {
    if (!isUltimateError(error)) throw error;
    return { code: error.code, cause: error.cause };
  }
}

interface Report {
  readonly summary: string;
  readonly lines: readonly string[];
  readonly data: {
    readonly capacityMb: number;
    readonly usedMb: number;
    readonly oldestWaitMs: number | null;
    readonly holds: JsonValue;
    readonly queue: JsonValue;
  };
}

type Row = { readonly hold: LedgerHold; readonly processes: HoldProcesses };

/**
 * The ledger, or one line of it, for both renders. `queue` is oldest first. `usedMb` is what its rows
 * hold, unless more of the line is taken than they do.
 */
function reportOf(
  rows: readonly Row[],
  queue: readonly LedgerEntry[],
  capacityMb: number,
  cores: string,
  usedMb = rows.reduce((sum, { hold }) => sum + hold.mb, 0),
): Report {
  const now = Date.now();
  const up = machineUpMs();
  /** A number in every release since 33.3, so 0 where nothing says how old it is; the text says `?`. */
  const ageMs = (entry: LedgerEntry): number => ageMsOf(entry, now, up) ?? 0;
  const entryJson = (entry: LedgerEntry): Record<string, JsonValue> => ({
    pid: entry.pid,
    mb: entry.mb,
    label: entry.label,
    cwd: entry.cwd,
    ageMs: ageMs(entry),
  });
  const [oldest] = queue;
  const summary = msg('cli.heavy.status.summary', {
    used: usedMb,
    capacity: capacityMb,
    holds: rows.length,
    queued: queue.length,
    cores,
  });
  return {
    summary:
      oldest === undefined
        ? summary
        : msg('cli.heavy.status.oldest', { summary, age: ageText(ageMsOf(oldest, now, up)) }),
    lines: [
      ...rows.map(({ hold, processes }) =>
        msg('cli.heavy.status.hold', {
          entry: describeEntry(hold, now, up),
          pids: pidsText(hold, processes),
        }),
      ),
      ...queue.map((entry, at) =>
        msg('cli.heavy.status.queued', { position: at + 1, entry: describeEntry(entry, now, up) }),
      ),
    ],
    data: {
      capacityMb,
      usedMb,
      oldestWaitMs: oldest === undefined ? null : ageMs(oldest),
      holds: rows.map(({ hold, processes }) => ({
        ...entryJson(hold),
        wrapperAlive: processes.wrapperAlive,
        childPids: [...processes.childPids],
      })),
      queue: queue.map(entryJson),
    },
  };
}

/** By the clock nobody sets, where both were made with it. */
const isOlder = (one: MadeAt, other: MadeAt): boolean =>
  one.up !== undefined && other.up !== undefined ? one.up < other.up : one.at < other.at;

/**
 * Both queues as one, the older head first. Each is in the order its runs will start in, which their
 * times are not once the wall clock was set back: so they are never sorted, only merged.
 */
export function inOneQueue<T extends MadeAt>(one: readonly T[], other: readonly T[]): readonly T[] {
  const all: T[] = [];
  let next = 0;
  for (const entry of one) {
    for (let head = other[next]; head !== undefined && isOlder(head, entry); head = other[next]) {
      all.push(head);
      next += 1;
    }
    all.push(entry);
  }
  return [...all, ...other.slice(next)];
}

const NO_LINE: LedgerView = { holds: [], queue: [] };

export async function heavyStatus(ctx: CommandContext): Promise<CommandResult> {
  const state = await heavyState({ ...ctx.env, ULTIMATE_HEAVY_HOLD: undefined });
  const cores = coreCap(ctx.env);
  const coreText = cores === undefined ? String(availableParallelism()) : String(cores);
  const [one = 0, five = 0, fifteen = 0] = loadavg();
  const cpu = readCpuPressure();
  // The gate applies where admission does; the reading is shown either way.
  const cpuGate = state.on && cpuGateOn(ctx.env);
  const machine = {
    cores: availableParallelism(),
    runnable: runnableTasks(),
    load: { one, five, fifteen },
    totalBytes: detectMemoryLimit().bytes,
    // The cgroup's headroom when it is the tighter figure; finite even off Linux.
    availableBytes: Math.min(liveAvailableBytes(), availableMemoryBytes()),
    cpu: { ...cpu },
  };
  // What a default test run here would plan, from the same limits the ledger sizes from. A budget
  // override that does not parse is reported in its place: the holds and the queue still are.
  const isolate = (await readVerifyFloor(ctx.cwd))?.isolate === true;
  const plan = await planOrRefusal(ctx.env, suiteKey(ctx.cwd, 'unit', isolate));
  const mainView = state.on ? readLedger(state.dir, state.tryLock) : NO_LINE;
  // Read with one line too: an invocation with two may be at work on the same ledger.
  const shortView = state.on ? readLedger(state.dir, state.tryLock, 'short') : NO_LINE;
  const queue = inOneQueue(mainView.queue, shortView.queue);
  const waiting = new Set(queue.map((entry) => entry.pid));
  const rowsOf = (view: LedgerView): Promise<readonly Row[]> =>
    Promise.all(
      view.holds.map(async (hold) => ({
        hold,
        processes: await holdProcesses(hold, waiting, ctx),
      })),
    );
  const [mainRows, shortRows] = await Promise.all([rowsOf(mainView), rowsOf(shortView)]);
  const line = state.on ? state.short : undefined;
  const mainMb = state.on ? state.capacityMb : 0;
  // As the next short run is judged by it: with what the main line holds of this one.
  const inShort = takenInShort(mainMb)(
    [...mainView.holds, ...shortView.holds],
    mainView.queue.find((entry) => !isStopped(entry.pid)),
  );
  // What these figures have always been: all of the ledger, whichever line a run stands in.
  const whole = reportOf(
    [...mainRows, ...shortRows],
    queue,
    mainMb + (line?.capacityMb ?? 0),
    coreText,
  );
  const lines =
    line === undefined
      ? undefined
      : {
          main: reportOf(mainRows, mainView.queue, mainMb, coreText),
          short: reportOf(
            shortRows,
            shortView.queue,
            line.capacityMb,
            coreText,
            Math.min(inShort.usedMb, line.capacityMb),
          ),
        };
  return {
    ok: true,
    command: 'heavy',
    summary: state.on
      ? whole.summary
      : msg('cli.heavy.status.off', { reason: state.detail ?? state.off, cores: coreText }),
    lines: [
      msg('cli.heavy.status.machine', {
        load: one.toFixed(1),
        cpus: machine.cores,
        runnable: machine.runnable,
        free: gb(machine.availableBytes),
        total: gb(machine.totalBytes),
      }),
      ...('code' in plan
        ? [`${plan.code}: ${plan.cause}`]
        : [limitsLine(plan), msg('cli.verify.suitePlan', { suite: 'unit', reason: plan.reason })]),
      cpuGate
        ? msg('cli.heavy.status.cpu', { cpu: cpuText(cpu) })
        : msg('cli.heavy.status.cpuOff', {
            cpu: cpuText(cpu),
            reason: state.on ? 'a test run, or ULTIMATE_HEAVY_CPU=0' : state.off,
          }),
      ...(lines === undefined
        ? whole.lines
        : [
            ...[lines.short.summary, ...lines.short.lines].map((line) => `${SHORT_LINE}: ${line}`),
            // Under the short line's, and with its own age: the oldest of all may stand in the other.
            lines.main.summary,
            ...lines.main.lines,
          ]),
    ],
    data: {
      enabled: state.on,
      ...(state.on
        ? { dir: state.dir, capacityMb: whole.data.capacityMb, usedMb: whole.data.usedMb }
        : { off: state.off, ...(state.detail === undefined ? {} : { detail: state.detail }) }),
      coreCap: cores ?? null,
      cpuGate,
      machine,
      plan:
        'code' in plan
          ? { refused: plan.code }
          : {
              mode: plan.mode,
              memorySource: plan.memory.source,
              cpuSource: plan.cpu.source,
              workers: plan.workers,
              budgetBytes: plan.budgetBytes,
              perWorkerBytes: plan.perWorkerBytes,
            },
      holds: whole.data.holds,
      queue: whole.data.queue,
      oldestWaitMs: whole.data.oldestWaitMs,
      // Both `null`: this machine has one line (`heavy-short.ts`), or admission is off.
      main: lines?.main.data ?? null,
      short:
        lines === undefined
          ? null
          : { places: SHORT_PLACES, limitMs: SHORT_LIMIT_MS, ...lines.short.data },
    },
  };
}
