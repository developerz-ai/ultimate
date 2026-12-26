// `x heavy status`: the machine, both lines of its ledger, who holds each reservation and how long the
// oldest waiter of each line has stood there. A read that changes nothing, and never fails on a plan.

// why: Bun exposes no load average, core count or total-memory primitive.
import { availableParallelism, loadavg } from 'node:os';
import { isUltimateError } from '@ultimat3/core';
import type { CommandContext } from './command';
import { ageOf, describeEntry, heavyState, SHORT_LINE } from './heavy';
import { coreCap, runnableTasks } from './heavy-cores';
import type { LedgerEntry, LedgerHold } from './heavy-files';
import { holderPids, isProcessRunning } from './heavy-holders';
import type { LedgerView } from './heavy-ledger';
import { readLedger } from './heavy-ledger';
import { cpuGateOn, cpuText, readCpuPressure } from './heavy-pressure';
import { SHORT_LIMIT_MS, SHORT_PLACES } from './heavy-short';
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

interface LineReport {
  readonly summary: string;
  readonly lines: readonly string[];
  readonly data: {
    readonly usedMb: number;
    readonly oldestWaitMs: number | null;
    readonly holds: JsonValue;
    readonly queue: JsonValue;
  };
}

/** One line of the ledger, for both renders. */
async function lineReport(
  view: LedgerView,
  waiting: ReadonlySet<number>,
  capacityMb: number,
  cores: string,
  ctx: CommandContext,
): Promise<LineReport> {
  const now = Date.now();
  const usedMb = view.holds.reduce((sum, entry) => sum + entry.mb, 0);
  const rows = await Promise.all(
    view.holds.map(async (hold) => ({ hold, processes: await holdProcesses(hold, waiting, ctx) })),
  );
  const entryJson = (entry: LedgerEntry): Record<string, JsonValue> => ({
    pid: entry.pid,
    mb: entry.mb,
    label: entry.label,
    cwd: entry.cwd,
    ageMs: Math.max(0, now - entry.at),
  });
  const [oldest] = view.queue;
  const summary = msg('cli.heavy.status.summary', {
    used: usedMb,
    capacity: capacityMb,
    holds: view.holds.length,
    queued: view.queue.length,
    cores,
  });
  return {
    summary:
      oldest === undefined
        ? summary
        : msg('cli.heavy.status.oldest', { summary, age: ageOf(now - oldest.at) }),
    lines: [
      ...rows.map(({ hold, processes }) =>
        msg('cli.heavy.status.hold', {
          entry: describeEntry(hold, now),
          pids: pidsText(hold, processes),
        }),
      ),
      ...view.queue.map((entry, at) =>
        msg('cli.heavy.status.queued', { position: at + 1, entry: describeEntry(entry, now) }),
      ),
    ],
    data: {
      usedMb,
      oldestWaitMs: oldest === undefined ? null : Math.max(0, now - oldest.at),
      holds: rows.map(({ hold, processes }) => ({
        ...entryJson(hold),
        wrapperAlive: processes.wrapperAlive,
        childPids: [...processes.childPids],
      })),
      queue: view.queue.map(entryJson),
    },
  };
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
  const view = state.on ? readLedger(state.dir, state.tryLock) : NO_LINE;
  const line = state.on ? state.short : undefined;
  const shortView =
    state.on && line !== undefined ? readLedger(state.dir, state.tryLock, 'short') : NO_LINE;
  const waiting = new Set([...view.queue, ...shortView.queue].map((entry) => entry.pid));
  const capacityMb = state.on ? state.capacityMb : 0;
  const main = await lineReport(view, waiting, capacityMb, coreText, ctx);
  const short =
    line === undefined
      ? undefined
      : {
          capacityMb: line.capacityMb,
          ...(await lineReport(shortView, waiting, line.capacityMb, coreText, ctx)),
        };
  return {
    ok: true,
    command: 'heavy',
    summary: state.on
      ? main.summary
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
      ...(short === undefined
        ? []
        : [short.summary, ...short.lines].map((line) => `${SHORT_LINE}: ${line}`)),
      ...main.lines,
    ],
    data: {
      enabled: state.on,
      ...(state.on
        ? { dir: state.dir, capacityMb: state.capacityMb, usedMb: main.data.usedMb }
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
      holds: main.data.holds,
      queue: main.data.queue,
      oldestWaitMs: main.data.oldestWaitMs,
      // `null`: this machine has one line (`heavy-short.ts`), or admission is off.
      short:
        short === undefined
          ? null
          : {
              capacityMb: short.capacityMb,
              places: SHORT_PLACES,
              limitMs: SHORT_LIMIT_MS,
              ...short.data,
            },
    },
  };
}
