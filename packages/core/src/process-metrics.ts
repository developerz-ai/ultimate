// Single responsibility: the series every Ultimate PROCESS emits about itself — memory, CPU,
// event-loop lag, start time, the container's memory limit and its role. `runtime-metrics.ts`
// names what a role does; this names what the process costs, so "what is growing?" is a query.
// Runs nothing at import: the first `startProcessMetrics()` declares the instruments.

// why: one synchronous read of a kernel file at start; Bun.file is async and the start is not.
import { readFileSync } from 'node:fs';
import { type Clock, systemClock } from './clock';
import { finiteCount } from './finite-option';
import { instrument, isDispatching } from './instrument';
import type { Counter, Gauge, Histogram } from './metrics';
import { counter, gauge, histogram } from './metrics';

/**
 * One reading of the process, in bytes and seconds — everything `process` answers in microseconds.
 * No object count and no collection count: `bun:jsc`'s `heapStats()` runs a full collection to
 * answer (9 ms on an empty framework process, measured 2026-10-01), which a scrape must not cause.
 */
export interface ProcessReading {
  /** Resident set size: what the kernel charges the container for. */
  readonly rss: number;
  /** Bytes of JavaScript heap in use, garbage not yet collected included. */
  readonly heapUsed: number;
  /** Bytes the engine has reserved for the heap, used or not. */
  readonly heapTotal: number;
  /** Bytes held outside the heap on behalf of heap objects: buffers, strings, compiled code. */
  readonly external: number;
  /** User plus system CPU seconds consumed since the process started. */
  readonly cpuSeconds: number;
  /** Seconds since the process started — what places `process_start_time_seconds`. */
  readonly uptimeSeconds: number;
}

/**
 * How often the event loop is asked how late it is, and the only work this module does unasked.
 * One timer wake a second: measured at 0.12 millicore on top of the 1.8 an idle Bun process
 * already spends (20 s of `process.cpuUsage()`, sampler on against off, 2026-10-01).
 */
export const EVENT_LOOP_SAMPLE_MS = 1000;

/** A stalled loop is the signal, so the buckets run from a millisecond to a frozen process. */
export const EVENT_LOOP_LAG_BOUNDS: readonly number[] = Object.freeze([
  0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 10,
]);

/** The default reading: `process.memoryUsage()` and `process.cpuUsage()`, ~12 µs together. */
export function readProcess(): ProcessReading {
  const memory = process.memoryUsage();
  const cpu = process.cpuUsage();
  return {
    rss: memory.rss,
    heapUsed: memory.heapUsed,
    heapTotal: memory.heapTotal,
    external: memory.external,
    cpuSeconds: (cpu.user + cpu.system) / 1_000_000,
    uptimeSeconds: process.uptime(),
  };
}

/** Where cgroup v2 states the container's memory limit: bytes, or `max` for none. */
export const CGROUP_MEMORY_MAX = '/sys/fs/cgroup/memory.max';

/**
 * The memory limit the kernel enforces on this container, in bytes, or `undefined` for none: no
 * file (not Linux, cgroup v1, no namespace), `max`, or anything that is not a whole number.
 */
export function readMemoryLimit(path: string = CGROUP_MEMORY_MAX): number | undefined {
  let text: string;
  try {
    text = readFileSync(path, 'utf-8').trim();
  } catch {
    return undefined;
  }
  if (!/^\d+$/.test(text)) return undefined;
  const bytes = Number(text);
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined;
}

export interface ProcessMetricsOptions {
  /** What this process is: a `ROLE`, or `x dev`'s several joined. The `process_info` label. */
  readonly role: string;
  /** Defaults to `readProcess`. Injected by a test. */
  readonly read?: (() => ProcessReading) | undefined;
  /** Defaults to `readMemoryLimit`, read once per start. Injected by a test. */
  readonly memoryLimit?: (() => number | undefined) | undefined;
  readonly clock?: Clock | undefined;
  /** The sampler's timer. Injected by a test; the default is an unref'd `setInterval`. */
  readonly every?: ((tick: () => void, intervalMs: number) => () => void) | undefined;
  readonly sampleMs?: number | undefined;
}

interface Instruments {
  readonly cpu: Counter;
  readonly lag: Histogram;
  readonly info: Gauge;
}

// The live source. The observers below are declared ONCE and read through it, because a gauge
// redeclared with a different `observe` is refused (`X_METRIC_NAME_INVALID`) and a process may
// start, stop and start this again — every `x dev` reload does.
let source: (() => ProcessReading) | undefined;
let startedAtSeconds = 0;
let instruments: Instruments | undefined;
// What the counter already holds, kept across a stop and a start so neither loses the CPU spent
// before the first sample — a boot is where most of it goes — nor counts it twice.
let cpuCounted = 0;
// The start that owns `source` and the sampler, compared by identity: two starts may share a
// reader (the default one), so the reader cannot say which start a stop belongs to.
let active: { readonly stopTimer: () => void } | undefined;
// The role `process_info` last said 1 for, so a start under another role sets it back to 0 —
// one process, one role, even across a stop and a start.
let infoRole: string | undefined;
// Declared by the first start that finds a limit and recorded once per start, never observed: an
// unbounded container then never names the series, and an alert on rss ÷ limit has nothing to divide.
const recordMemoryLimit = (bytes: number): void =>
  gauge('process_memory_limit_bytes', {
    unit: 'By',
    description: 'The memory limit the kernel enforces on this container (cgroup memory.max)',
  }).record(bytes);

/** 0 while stopped: a scrape between a stop and a start reads a flat line, never a throw. */
const observed = (pick: (reading: ProcessReading) => number) => (): number =>
  source === undefined ? 0 : pick(source());

function declare(): Instruments {
  if (instruments !== undefined) return instruments;
  gauge('process_resident_memory_bytes', {
    unit: 'By',
    description: 'Resident set size of this process',
    observe: observed((reading) => reading.rss),
  });
  gauge('process_heap_used_bytes', {
    unit: 'By',
    description: 'JavaScript heap in use, garbage not yet collected included',
    observe: observed((reading) => reading.heapUsed),
  });
  gauge('process_heap_total_bytes', {
    unit: 'By',
    description: 'JavaScript heap reserved by the engine',
    observe: observed((reading) => reading.heapTotal),
  });
  gauge('process_external_memory_bytes', {
    unit: 'By',
    description: 'Memory held outside the heap for heap objects: buffers, strings, compiled code',
    observe: observed((reading) => reading.external),
  });
  gauge('process_start_time_seconds', {
    unit: 's',
    description: 'When this process started, in seconds since the Unix epoch',
    observe: () => startedAtSeconds,
  });
  instruments = {
    cpu: counter('process_cpu_seconds_total', {
      unit: 's',
      description: 'User and system CPU time consumed by this process',
    }),
    lag: histogram('process_event_loop_lag_seconds', {
      unit: 's',
      description: `How late the event loop ran a ${String(EVENT_LOOP_SAMPLE_MS)}ms timer, sampled once per interval`,
      bounds: EVENT_LOOP_LAG_BOUNDS,
    }),
    info: gauge('process_info', {
      unit: '1',
      description: 'Always 1; the labels say which role this process runs',
    }),
  };
  return instruments;
}

const unrefInterval = (tick: () => void, intervalMs: number): (() => void) => {
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
};

/** Test-only: forget the CPU already counted, beside `resetMetrics()` dropping the counter. */
export function resetProcessMetrics(): void {
  active?.stopTimer();
  active = undefined;
  source = undefined;
  cpuCounted = 0;
  infoRole = undefined;
}

/**
 * Starts the process series and the one sampler behind two of them, and answers the stop. Called
 * by whatever opens the scrape listener, so every role that can be scraped reports itself.
 *
 * CPU is a COUNTER fed by the sampler rather than a gauge read at scrape time: `rate()` over a
 * counter survives a restart, and an observed gauge named `_total` would lie about its type.
 */
export function startProcessMetrics(options: ProcessMetricsOptions): () => void {
  const clock = options.clock ?? systemClock;
  const read = options.read ?? readProcess;
  const sampleMs = finiteCount(
    'startProcessMetrics',
    'sampleMs',
    options.sampleMs ?? EVENT_LOOP_SAMPLE_MS,
    1,
  );
  const declared = declare();
  // A start that replaces a live one ends its sampler — two timers would sample twice — but only
  // once this one owns the process (below): the old one's last reading runs subscribers, and a
  // start made from one of them must find this sampler to replace, never be overwritten by it.
  const replaced = active;
  source = read;
  // Uptime subtracted from now: the process started before this module was asked.
  startedAtSeconds = Math.floor(clock.now().getTime() / 1000 - read().uptimeSeconds);
  if (infoRole !== undefined && infoRole !== options.role) {
    declared.info.record(0, { role: infoRole });
  }
  infoRole = options.role;
  declared.info.record(1, { role: options.role });
  const limit = (options.memoryLimit ?? readMemoryLimit)();
  if (limit !== undefined) recordMemoryLimit(limit);

  const countCpu = (): void => {
    const cpu = read().cpuSeconds;
    // Monotonic by construction, and guarded anyway: a counter refuses a negative delta.
    if (cpu > cpuCounted) declared.cpu.add(cpu - cpuCounted);
    cpuCounted = Math.max(cpu, cpuCounted);
  };
  countCpu();
  let due = clock.monotonic() + sampleMs;
  // Late by this much; a timer that fires early reports no lag rather than a negative one.
  const lateMs = (): number => Math.max(0, clock.monotonic() - due);
  const stopSampling = (options.every ?? unrefInterval)(() => {
    const lagMs = lateMs();
    declared.lag.record(lagMs / 1000);
    due = clock.monotonic() + sampleMs;
    // On the bus as well as the histogram: the histogram is a scrape's, the event is what a caller
    // in this process holds — a NATS drop under a stalled loop is the app's stall, not the bus's.
    instrument('process.event_loop_lag', { lagMs, nextInMs: sampleMs });
    countCpu();
  }, sampleMs);
  let stopped = false;
  // Said once, however this sampler ends: its last reading names no next one, so a subscriber
  // counting a stall from the silence after a reading never reads a stopped sampler as a stall.
  const stopTimer = (): void => {
    if (stopped) return;
    stopped = true;
    stopSampling();
    instrument('process.event_loop_lag', { lagMs: lateMs(), nextInMs: null });
  };

  const owner = { stopTimer };
  active = owner;
  replaced?.stopTimer();
  // Armed is said at once, after the replaced sampler's last word: a subscriber holds a deadline
  // before the first tick, so a stall that delays that tick reads as overdue, never as 0 ms. The
  // deadline is what is LEFT — a slow last-reading subscriber spent some — and a start made inside
  // a reading's dispatch says it once that unwinds: `instrument` drops a same-name re-entry.
  const arm = (): void => {
    if (active !== owner || stopped) return;
    const nextInMs = Math.max(0, Math.ceil(due - clock.monotonic()));
    instrument('process.event_loop_lag', { lagMs: 0, nextInMs });
  };
  if (isDispatching('process.event_loop_lag')) queueMicrotask(arm);
  else arm();
  return () => {
    stopTimer();
    if (active !== owner) return;
    active = undefined;
    source = undefined;
  };
}
