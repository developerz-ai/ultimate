// The process series: declared on the first start and never at import, read through whatever
// source is live, and fed by one sampler whose lag and CPU arithmetic a frozen clock can check.

import { afterEach, describe, expect, jest, test } from 'bun:test';
// why: Bun ships no directory-removal API, and the fixture directory is this process's own.
import { rm } from 'node:fs/promises';
// why: Bun ships no path API; the browser entry is written inside the package to resolve it.
import { join } from 'node:path';
import { frozenClock } from './clock';
import { subscribe } from './instrument';
import type { ProcessEventLoopLagEvent } from './instrument-events';
import { collectMetrics, resetMetrics } from './metrics';
import type { HistogramPoint } from './metrics-types';
import type { ProcessReading } from './process-metrics';
import {
  EVENT_LOOP_LAG_BOUNDS,
  EVENT_LOOP_SAMPLE_MS,
  readMemoryLimit,
  readProcess,
  resetProcessMetrics,
  startProcessMetrics,
} from './process-metrics';

const FIXTURE_DIR = join(import.meta.dir, '..', '.tmp', `process-metrics-${process.pid}`);

let stop: (() => void) | undefined;

afterEach(async () => {
  stop?.();
  stop = undefined;
  resetProcessMetrics();
  resetMetrics();
  await rm(FIXTURE_DIR, { recursive: true, force: true });
});

const reading = (over: Partial<ProcessReading> = {}): ProcessReading => ({
  rss: 100,
  heapUsed: 40,
  heapTotal: 60,
  external: 7,
  cpuSeconds: 2,
  uptimeSeconds: 90,
  ...over,
});

/** The value of an unlabelled series, or of the one carrying `role`. */
function seriesValue(name: string, role?: string): number | undefined {
  const metric = collectMetrics().metrics.find((one) => one.descriptor.name === name);
  const point = metric?.points.find((one) => role === undefined || one.attributes['role'] === role);
  return point?.value;
}

/** A sampler the test fires by hand. */
function manualTimer(): {
  every: (tick: () => void, ms: number) => () => void;
  fire(): void;
  stopped: boolean;
  intervalMs: number;
} {
  const timer = {
    tick: (): void => {},
    stopped: false,
    intervalMs: 0,
    every(tick: () => void, ms: number): () => void {
      timer.tick = tick;
      timer.intervalMs = ms;
      return () => {
        timer.stopped = true;
      };
    },
    fire(): void {
      timer.tick();
    },
  };
  return timer;
}

describe('unit · process metrics', () => {
  test('every gauge reads the live source at collection time, never a value captured at start', () => {
    let current = reading();
    const timer = manualTimer();
    stop = startProcessMetrics({ role: 'worker', read: () => current, every: timer.every });
    expect([
      seriesValue('process_resident_memory_bytes'),
      seriesValue('process_heap_used_bytes'),
      seriesValue('process_heap_total_bytes'),
      seriesValue('process_external_memory_bytes'),
    ]).toEqual([100, 40, 60, 7]);
    current = reading({ rss: 250, heapUsed: 41 });
    expect(seriesValue('process_resident_memory_bytes')).toBe(250);
    expect(seriesValue('process_heap_used_bytes')).toBe(41);
  });

  test('the role is a label on process_info, and the start time is the process, not this call', () => {
    const clock = frozenClock(new Date('2026-10-01T12:00:00Z'));
    stop = startProcessMetrics({
      role: 'scheduler',
      read: () => reading(),
      clock,
      every: manualTimer().every,
    });
    expect(seriesValue('process_info', 'scheduler')).toBe(1);
    // Ninety seconds of uptime before this call: the process started then, not now.
    expect(seriesValue('process_start_time_seconds')).toBe(clock.now().getTime() / 1000 - 90);
  });

  test('the sampler records how LATE the loop ran its timer, never a negative lag', () => {
    const clock = frozenClock(new Date('2026-10-01T12:00:00Z'));
    const timer = manualTimer();
    stop = startProcessMetrics({ role: 'web', read: () => reading(), clock, every: timer.every });
    expect(timer.intervalMs).toBe(EVENT_LOOP_SAMPLE_MS);
    // On time, then 300ms late, then early.
    clock.advance(EVENT_LOOP_SAMPLE_MS);
    timer.fire();
    clock.advance(EVENT_LOOP_SAMPLE_MS + 300);
    timer.fire();
    clock.advance(EVENT_LOOP_SAMPLE_MS - 200);
    timer.fire();
    const lag = collectMetrics().metrics.find(
      (one) => one.descriptor.name === 'process_event_loop_lag_seconds',
    )?.points[0] as HistogramPoint;
    expect(lag.count).toBe(3);
    expect(lag.value).toBeCloseTo(0.3, 6);
    expect([lag.min, lag.max]).toEqual([0, 0.3]);
    expect(lag.bounds).toEqual(EVENT_LOOP_LAG_BOUNDS);
  });

  // The fact a caller holds before blaming the network: a NATS drop under a stalled loop is the
  // app's own stall (`@ultimat3/realtime` keeps the window). Same sampler as the histogram.
  test('every sample is a process.event_loop_lag event: its lateness and when the next is due', () => {
    const clock = frozenClock(new Date('2026-10-01T12:00:00Z'));
    const timer = manualTimer();
    const heard: ProcessEventLoopLagEvent[] = [];
    const release = subscribe('process.event_loop_lag', (event) => heard.push(event.payload));
    try {
      stop = startProcessMetrics({ role: 'web', read: () => reading(), clock, every: timer.every });
      // Armed is said at once: a stall before the first tick is already overdue to a subscriber.
      expect(heard).toEqual([{ lagMs: 0, nextInMs: EVENT_LOOP_SAMPLE_MS }]);
      heard.length = 0;
      clock.advance(EVENT_LOOP_SAMPLE_MS);
      timer.fire();
      clock.advance(EVENT_LOOP_SAMPLE_MS + 300);
      timer.fire();
      clock.advance(EVENT_LOOP_SAMPLE_MS - 200);
      timer.fire();
      expect(heard).toEqual([
        { lagMs: 0, nextInMs: EVENT_LOOP_SAMPLE_MS },
        { lagMs: 300, nextInMs: EVENT_LOOP_SAMPLE_MS },
        { lagMs: 0, nextInMs: EVENT_LOOP_SAMPLE_MS },
      ]);
    } finally {
      release();
    }
  });

  // A subscriber computes a stall in progress from `nextInMs` past its last reading: a stopped
  // sampler that said nothing would read, forever after, as a loop that never ran again.
  test('a stop is a last reading with no next one: its lateness, and nextInMs null', () => {
    const clock = frozenClock(new Date('2026-10-01T12:00:00Z'));
    const timer = manualTimer();
    const heard: ProcessEventLoopLagEvent[] = [];
    const release = subscribe('process.event_loop_lag', (event) => heard.push(event.payload));
    try {
      stop = startProcessMetrics({ role: 'web', read: () => reading(), clock, every: timer.every });
      clock.advance(EVENT_LOOP_SAMPLE_MS + 2_500);
      stop();
      stop = undefined;
      // A start that replaces a live one ends the old sampler the same way — its last word said
      // BEFORE the new one's arming, so a subscriber's deadline is the live sampler's.
      stop = startProcessMetrics({ role: 'web', read: () => reading(), clock, every: timer.every });
      stop = startProcessMetrics({ role: 'web', read: () => reading(), clock, every: timer.every });
      const armed = { lagMs: 0, nextInMs: EVENT_LOOP_SAMPLE_MS };
      expect(heard).toEqual([
        armed,
        { lagMs: 2_500, nextInMs: null },
        armed,
        { lagMs: 0, nextInMs: null },
        armed,
      ]);
      stop();
      stop = undefined;
      // A stop already stopped says nothing more.
      expect(heard).toHaveLength(6);
    } finally {
      release();
    }
  });

  test('a busy loop that blocks the real timer reads as lag', async () => {
    const heard: number[] = [];
    const release = subscribe('process.event_loop_lag', (event) => heard.push(event.payload.lagMs));
    try {
      stop = startProcessMetrics({ role: 'web', read: () => reading(), sampleMs: 20 });
      const until = performance.now() + 200;
      while (performance.now() < until) {
        // Spin: the sampler's timer cannot fire until this turn returns.
      }
      // One turn: the sampler's interval, overdue since the spin, fires before a 0 ms timer armed now.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(Math.max(0, ...heard)).toBeGreaterThan(100);
    } finally {
      release();
    }
  });

  test('CPU is a counter: the boot is counted at start, a delta per sample, nothing twice', () => {
    let cpuSeconds = 2;
    const timer = manualTimer();
    const read = (): ProcessReading => reading({ cpuSeconds });
    stop = startProcessMetrics({ role: 'web', read, every: timer.every });
    expect(seriesValue('process_cpu_seconds_total')).toBe(2);
    cpuSeconds = 2.5;
    timer.fire();
    expect(seriesValue('process_cpu_seconds_total')).toBe(2.5);
    // A stop and a start — every `x dev` reload — carries on from what is already counted.
    stop();
    cpuSeconds = 3;
    stop = startProcessMetrics({ role: 'web', read, every: manualTimer().every });
    expect(seriesValue('process_cpu_seconds_total')).toBe(3);
  });

  test('stop ends the sampler and a scrape after it reads zero rather than throwing', () => {
    const timer = manualTimer();
    const stopFirst = startProcessMetrics({
      role: 'web',
      read: () => reading(),
      every: timer.every,
    });
    stopFirst();
    expect(timer.stopped).toBe(true);
    expect(seriesValue('process_resident_memory_bytes')).toBe(0);
    // Stopping a boot that was already replaced must not silence the one that replaced it.
    stop = startProcessMetrics({
      role: 'web',
      read: () => reading({ rss: 5 }),
      every: timer.every,
    });
    stopFirst();
    expect(seriesValue('process_resident_memory_bytes')).toBe(5);
  });

  test('a start that replaces a live one stops its sampler, and the old stop leaves the new alone', () => {
    const first = manualTimer();
    const second = manualTimer();
    // Both on the DEFAULT reader: ownership is the start, never the reader's identity.
    const stopFirst = startProcessMetrics({ role: 'web', every: first.every });
    stop = startProcessMetrics({ role: 'web', every: second.every });
    expect(first.stopped).toBe(true);
    expect(second.stopped).toBe(false);
    stopFirst();
    expect(second.stopped).toBe(false);
    expect(seriesValue('process_resident_memory_bytes')).toBeGreaterThan(0);
  });

  // A subscriber that restarts the sampler on its predecessor's last reading runs INSIDE the
  // replacing start: the sampler it arms must be the one left owning the process, not orphaned.
  test("a start made from the replaced sampler's last reading is the one left running", () => {
    const timers = [manualTimer(), manualTimer(), manualTimer()];
    let restarted: (() => void) | undefined;
    const release = subscribe('process.event_loop_lag', (event) => {
      if (event.payload.nextInMs !== null || restarted !== undefined) return;
      restarted = startProcessMetrics({ role: 'web', every: timers[2]?.every });
    });
    try {
      const stopFirst = startProcessMetrics({ role: 'web', every: timers[0]?.every });
      stop = startProcessMetrics({ role: 'web', every: timers[1]?.every });
      expect(timers.map((timer) => timer.stopped)).toEqual([true, true, false]);
      stopFirst();
      stop();
      expect(timers[2]?.stopped).toBe(false);
      restarted?.();
      expect(timers[2]?.stopped).toBe(true);
    } finally {
      release();
      stop = undefined;
    }
  });

  // `instrument` drops a same-name event raised inside its own dispatch: the restart's arming
  // event waits until that dispatch unwinds, so a listener still holds the new deadline.
  test('a restart made inside a reading still arms its listeners before its first tick', async () => {
    const clock = frozenClock('2026-12-18T12:00:00.000Z');
    const timers = [manualTimer(), manualTimer()];
    let restarted: (() => void) | undefined;
    const heard: (number | null)[] = [];
    const releaseRestart = subscribe('process.event_loop_lag', (event) => {
      if (event.payload.nextInMs !== null || restarted !== undefined) return;
      restarted = startProcessMetrics({ role: 'web', clock, every: timers[1]?.every });
    });
    const releaseHeard = subscribe('process.event_loop_lag', (event) => {
      heard.push(event.payload.nextInMs);
    });
    try {
      stop = startProcessMetrics({ role: 'web', clock, every: timers[0]?.every });
      heard.length = 0;
      stop();
      expect(heard).toEqual([null]);
      await Promise.resolve();
      expect(heard).toEqual([null, EVENT_LOOP_SAMPLE_MS]);
    } finally {
      releaseRestart();
      releaseHeard();
      restarted?.();
      stop = undefined;
    }
  });

  test('a deferred restart announces only the time left before its first tick', async () => {
    const clock = frozenClock('2026-12-18T12:00:00.000Z');
    const timers = [manualTimer(), manualTimer()];
    let restarted: (() => void) | undefined;
    const heard: (number | null)[] = [];
    const releaseRestart = subscribe('process.event_loop_lag', (event) => {
      if (event.payload.nextInMs !== null || restarted !== undefined) return;
      restarted = startProcessMetrics({ role: 'web', clock, every: timers[1]?.every });
    });
    const releaseHeard = subscribe('process.event_loop_lag', (event) => {
      heard.push(event.payload.nextInMs);
    });
    try {
      stop = startProcessMetrics({ role: 'web', clock, every: timers[0]?.every });
      heard.length = 0;
      stop();
      // Time spent before the queued arming runs must not reset the sampler's deadline.
      clock.advance(6);
      expect(heard).toEqual([null]);
      await Promise.resolve();
      expect(heard).toEqual([null, 994]);
    } finally {
      releaseRestart();
      releaseHeard();
      restarted?.();
      stop = undefined;
    }
  });

  test("the arming event's deadline is what is left after the replaced sampler's last reading", () => {
    const clock = frozenClock('2026-12-18T12:00:00.000Z');
    const armed: (number | null)[] = [];
    const release = subscribe('process.event_loop_lag', (event) => {
      // A slow subscriber of the replaced sampler's final reading spends the new one's time.
      if (event.payload.nextInMs === null) clock.advance(800);
      else armed.push(event.payload.nextInMs);
    });
    try {
      startProcessMetrics({ role: 'web', clock, sampleMs: 1000, every: manualTimer().every });
      armed.length = 0;
      stop = startProcessMetrics({
        role: 'web',
        clock,
        sampleMs: 1000,
        every: manualTimer().every,
      });
      expect(armed).toEqual([200]);
    } finally {
      release();
    }
  });

  test('a new role retires the previous one: process_info is 1 for exactly one role', () => {
    const stopFirst = startProcessMetrics({
      role: 'web',
      read: () => reading(),
      every: manualTimer().every,
    });
    stopFirst();
    stop = startProcessMetrics({
      role: 'worker',
      read: () => reading(),
      every: manualTimer().every,
    });
    expect(seriesValue('process_info', 'worker')).toBe(1);
    expect(seriesValue('process_info', 'web')).toBe(0);
  });

  test('a sample interval that is not a positive whole number is refused', () => {
    expect(() =>
      startProcessMetrics({ role: 'web', read: () => reading(), sampleMs: Number.NaN }),
    ).toThrow(/sampleMs/);
    expect(() => startProcessMetrics({ role: 'web', read: () => reading(), sampleMs: 0 })).toThrow(
      /sampleMs/,
    );
  });

  test('a cgroup memory limit is process_memory_limit_bytes, read at start', () => {
    stop = startProcessMetrics({
      role: 'web',
      read: () => reading(),
      memoryLimit: () => 134_217_728,
      every: manualTimer().every,
    });
    expect(seriesValue('process_memory_limit_bytes')).toBe(134_217_728);
  });

  test('no limit, no gauge: an unbounded container emits no process_memory_limit_bytes', () => {
    stop = startProcessMetrics({
      role: 'web',
      read: () => reading(),
      memoryLimit: () => undefined,
      every: manualTimer().every,
    });
    // The instrument may survive from an earlier test (declarations outlive resetMetrics): what
    // must not exist is a sample, which is what an alert divides by.
    expect(seriesValue('process_resident_memory_bytes')).toBe(100);
    expect(seriesValue('process_memory_limit_bytes')).toBeUndefined();
  });

  test('readMemoryLimit parses cgroup v2 memory.max: bytes, `max` and no file', async () => {
    const file = join(FIXTURE_DIR, 'memory.max');
    await Bun.write(file, '268435456\n');
    expect(readMemoryLimit(file)).toBe(268_435_456);
    await Bun.write(file, 'max\n');
    expect(readMemoryLimit(file)).toBeUndefined();
    // Number() would read hex; the kernel never writes it, so it is not a limit.
    await Bun.write(file, '0x100\n');
    expect(readMemoryLimit(file)).toBeUndefined();
    expect(readMemoryLimit(join(FIXTURE_DIR, 'absent'))).toBeUndefined();
  });

  test('readProcess answers this process in bytes and seconds', () => {
    const now = readProcess();
    expect(now.rss).toBeGreaterThan(1024 * 1024);
    expect(now.heapUsed).toBeGreaterThan(0);
    // Never `heapTotal >= heapUsed`: Bun reports the used figure a few percent above the reserved.
    expect(now.heapTotal).toBeGreaterThan(0);
    expect(now.cpuSeconds).toBeGreaterThan(0);
    expect(Math.abs(now.uptimeSeconds - process.uptime())).toBeLessThan(1);
  });

  test('the default timer is unref-ed: it samples, and it does not hold the process open', async () => {
    // Bun's fake timers stand in for `setInterval` AND `performance.now()`, so the default timer is
    // the one under test and six 5 ms periods are six samples, none of them late.
    jest.useFakeTimers();
    try {
      stop = startProcessMetrics({ role: 'web', sampleMs: 5 });
      jest.advanceTimersByTime(30);
    } finally {
      jest.useRealTimers();
    }
    const lag = collectMetrics().metrics.find(
      (one) => one.descriptor.name === 'process_event_loop_lag_seconds',
    )?.points[0] as HistogramPoint | undefined;
    expect(lag?.count).toBe(6);
    expect(lag?.max).toBe(0);
  });
});

/** Bundles `source` for the browser, from inside the package so the barrel resolves. */
async function browserChunk(name: string, source: string): Promise<string> {
  const entry = join(FIXTURE_DIR, `${name}.ts`);
  await Bun.write(entry, source);
  const built = await Bun.build({ entrypoints: [entry], target: 'browser', format: 'esm' });
  const output = built.outputs[0];
  if (!built.success || output === undefined) {
    return expect.unreachable(`${name} did not bundle: ${built.logs.map(String).join('; ')}`);
  }
  return output.text();
}

describe('the browser path past the process series', () => {
  // Core is in every browser bundle graph (axiom 6). The barrel re-exports this module, so the
  // claim is about the ARTIFACT: a browser chunk built from the barrel names none of its series.
  test('a browser bundle importing the core barrel carries no process series', async () => {
    const page = await browserChunk(
      'page',
      "import { pageClient, UltimateError } from '@ultimat3/core';\nglobalThis.probe = [pageClient(), UltimateError];\n",
    );
    // Non-vacuity, twice: the chunk is the barrel's, and the probe string IS what a chunk that
    // reaches this module carries — the second build imports it on purpose.
    expect(page).toContain('pageClient');
    const server = await browserChunk(
      'server',
      "import { startProcessMetrics } from '@ultimat3/core';\nglobalThis.probe = startProcessMetrics;\n",
    );
    expect(server).toContain('process_resident_memory_bytes');
    expect(page).not.toContain('process_resident_memory_bytes');
    expect(page).not.toContain('process-metrics.ts');
  });
});
