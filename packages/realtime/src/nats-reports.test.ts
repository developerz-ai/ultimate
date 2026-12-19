// Tests for where a NATS transport's background failures go: a drop inside the library's reconnect
// budget is a WARN, said once and then summarised once per window however often it repeats; only
// an outage that outlived the budget is said at the role's outage level.

import { afterEach, describe, expect, test } from 'bun:test';
import {
  frozenClock,
  installLogSink,
  isUltimateError,
  startProcessMetrics,
  subscriberCount,
} from '@ultimat3/core';
import { ManualScheduler } from './client-harness-fixture';
import { TransportUnavailableError } from './errors';
import { NatsReports, type NatsReportsOptions, OUTAGE_SUMMARY_WINDOW_MS } from './nats-reports';

interface Line {
  readonly level: string;
  readonly msg: string;
  readonly fields: Record<string, unknown>;
}

let release: (() => void) | undefined;
// Every harness's reports, closed after its test: each holds a bus subscription until then.
let opened: NatsReports[] = [];
afterEach(() => {
  for (const reports of opened) reports.close();
  opened = [];
  release?.();
});

const capture = (): Line[] => {
  const lines: Line[] = [];
  release = installLogSink((line, level) => {
    const { msg, ...fields } = JSON.parse(line) as { msg: string } & Record<string, unknown>;
    if (msg.startsWith('nats transport')) lines.push({ level, msg, fields });
  });
  return lines;
};

const dropped = (): TransportUnavailableError =>
  new TransportUnavailableError({ transport: 'nats', reason: 'the connection dropped' });

const harness = (overrides: Partial<NatsReportsOptions> = {}) => {
  const clock = frozenClock(1_700_000_000_000);
  const timers = new ManualScheduler();
  const reports = new NatsReports({
    transport: 'nats',
    onError: undefined,
    outageLevel: 'error',
    clock,
    schedule: timers.schedule,
    ...overrides,
  });
  opened.push(reports);
  return { clock, timers, reports };
};

const named = (lines: readonly Line[], msg: string): Line[] =>
  lines.filter((line) => line.msg === msg);

describe('NatsReports', () => {
  test('100 drops in one window are one warn line, one recovered line and one summary', () => {
    const lines = capture();
    const { clock, timers, reports } = harness();

    for (let i = 0; i < 100; i += 1) {
      reports.dropped(dropped());
      // The longest of them lasted 900 ms; the rest 100 ms.
      clock.advance(i === 42 ? 900 : 100);
      reports.recovered();
      clock.advance(400);
    }
    expect(timers.pending).toBe(OUTAGE_SUMMARY_WINDOW_MS);
    timers.fire();

    const errors = named(lines, 'nats transport error');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.level).toBe('warn');
    expect(named(lines, 'nats transport recovered')).toHaveLength(1);
    expect(named(lines, 'nats transport outages')).toEqual([
      {
        level: 'warn',
        msg: 'nats transport outages',
        fields: expect.objectContaining({
          transport: 'nats',
          outages: 100,
          windowMs: OUTAGE_SUMMARY_WINDOW_MS,
          longestMs: 900,
        }),
      },
    ]);
    expect(lines).toHaveLength(3);
  });

  test('a lone drop says nothing more at the window end, and the next drop is said at once', () => {
    const lines = capture();
    const { timers, reports } = harness();

    reports.dropped(dropped());
    reports.recovered();
    timers.fire();
    expect(named(lines, 'nats transport outages')).toEqual([]);
    // The window closed on a quiet flush: nothing armed, and a new drop is news again.
    expect(timers.pending).toBeNull();
    reports.dropped(dropped());
    expect(named(lines, 'nats transport error')).toHaveLength(2);
  });

  test('steady flapping is one summary per window, not one per window opener', () => {
    const lines = capture();
    const { timers, reports } = harness();

    reports.dropped(dropped());
    reports.recovered();
    reports.dropped(dropped());
    reports.recovered();
    timers.fire();
    reports.dropped(dropped());
    reports.recovered();
    timers.fire();

    expect(named(lines, 'nats transport error')).toHaveLength(1);
    expect(named(lines, 'nats transport outages').map((line) => line.fields['outages'])).toEqual([
      2, 1,
    ]);
  });

  test('a drop is a warn even for a role whose outage level is error; the budget spent is error', () => {
    const lines = capture();
    const { reports } = harness({ outageLevel: 'error' });

    reports.dropped(dropped());
    reports.outage(
      new TransportUnavailableError({ transport: 'nats', reason: 'budget spent' }),
      true,
    );

    expect(named(lines, 'nats transport error').map((line) => line.level)).toEqual([
      'warn',
      'error',
    ]);
  });

  test('a drop under a lagging event loop says the lag; under a quiet one it does not', () => {
    const lines = capture();
    let lagMs = 2_500;
    const { timers, reports } = harness({ loopLagMs: () => lagMs, lagWarnMs: 1_000 });

    reports.dropped(dropped());
    expect(named(lines, 'nats transport dropped under event-loop lag')).toEqual([
      {
        level: 'warn',
        msg: 'nats transport dropped under event-loop lag',
        fields: expect.objectContaining({ eventLoopLagMs: 2_500, thresholdMs: 1_000 }),
      },
    ]);

    reports.recovered();
    timers.fire();
    lagMs = 3;
    reports.dropped(dropped());
    expect(named(lines, 'nats transport dropped under event-loop lag')).toHaveLength(1);
  });

  // A later drop in the window is only counted, but its lag is the one worth reading: a 10 s
  // reading is gone by the time the minute's summary is said.
  test("a repeat drop's lag is kept, and the summary says the largest of the window", () => {
    const lines = capture();
    let lagMs = 3;
    const { timers, reports } = harness({ loopLagMs: () => lagMs, lagWarnMs: 1_000 });

    reports.dropped(dropped());
    lagMs = 2_500;
    reports.dropped(dropped());
    lagMs = 3;
    timers.fire();

    expect(named(lines, 'nats transport outages')).toEqual([
      expect.objectContaining({ fields: expect.objectContaining({ eventLoopLagMs: 2_500 }) }),
    ]);
  });

  // `??` passes NaN through, and `lag <= NaN` is false: every drop would blame the event loop.
  test('a lag threshold that is not a number is refused at construction, not read as "always"', () => {
    for (const lagWarnMs of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const refused = (() => {
        try {
          harness({ loopLagMs: () => 3, lagWarnMs });
          return 'constructed';
        } catch (error: unknown) {
          return isUltimateError(error) ? error.code : 'not coded';
        }
      })();
      expect(refused).toBe('X_INVARIANT');
    }
  });

  test('close() says the pending summary and disarms the window', () => {
    const lines = capture();
    const { timers, reports } = harness();

    reports.dropped(dropped());
    reports.dropped(dropped());
    reports.close();

    expect(named(lines, 'nats transport outages')).toHaveLength(1);
    expect(timers.pending).toBeNull();
  });

  // A client that outlives `close()` (a dial still landing) may still report: past the close
  // nothing re-opens a window, so no timer stays armed and no line follows the goodbye.
  test('after close() a drop or an outage says nothing and arms nothing', () => {
    const lines = capture();
    const { timers, reports } = harness();

    reports.close();
    reports.dropped(dropped());
    reports.outage(dropped());
    reports.recovered();

    expect(lines).toEqual([]);
    expect(timers.pending).toBeNull();
  });

  test('an app sink gets the opening drop, never the repeats', () => {
    capture();
    const seen: unknown[] = [];
    const { reports } = harness({ onError: (error) => seen.push(error) });

    for (let i = 0; i < 5; i += 1) reports.dropped(dropped());

    expect(seen).toHaveLength(1);
  });

  // No seam: core's real sampler, on the same frozen clock, publishes the lag on the real bus,
  // and the transport's own window hears it — the path a production drop takes.
  test('a drop under a stalled loop says so end to end, through the core sampler and the bus', () => {
    const lines = capture();
    const { clock, timers, reports } = harness({ lagWarnMs: 1_000 });
    let tick = (): void => {};
    const stopMetrics = startProcessMetrics({
      role: 'sync',
      read: () => ({
        rss: 1,
        heapUsed: 1,
        heapTotal: 1,
        external: 1,
        cpuSeconds: 0,
        uptimeSeconds: 1,
      }),
      memoryLimit: () => undefined,
      clock,
      every: (fn) => {
        tick = fn;
        return () => {};
      },
    });
    try {
      // On time, then a 2.5 s stall, then the drop it caused.
      clock.advance(1_000);
      tick();
      clock.advance(3_500);
      tick();
      reports.dropped(dropped());
      expect(named(lines, 'nats transport dropped under event-loop lag')).toEqual([
        {
          level: 'warn',
          msg: 'nats transport dropped under event-loop lag',
          fields: expect.objectContaining({ eventLoopLagMs: 2_500, thresholdMs: 1_000 }),
        },
      ]);
      // Ten quiet seconds age the stall out: the next drop blames nothing.
      for (let sample = 0; sample < 10; sample += 1) {
        clock.advance(1_000);
        tick();
      }
      reports.recovered();
      timers.fire();
      reports.dropped(dropped());
      expect(named(lines, 'nats transport dropped under event-loop lag')).toHaveLength(1);
    } finally {
      stopMetrics();
      reports.close();
    }
  });

  test('the lag window is subscribed while the reports are open and released on close', () => {
    const before = subscriberCount();
    const { reports } = harness();
    expect(subscriberCount()).toBe(before + 1);
    reports.close();
    reports.close();
    expect(subscriberCount()).toBe(before);
    // The test seam reads its own lag: nothing subscribes.
    const seamed = harness({ loopLagMs: () => 0 });
    expect(subscriberCount()).toBe(before);
    seamed.reports.close();
  });
});
