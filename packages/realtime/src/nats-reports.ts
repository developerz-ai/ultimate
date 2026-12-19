// Single responsibility: where a `NatsTransport`'s background failures go, and how often. A FAULT
// (a subscriber that threw, a re-subscribe the server refused) is said every time. A DROP inside
// the library's reconnect budget is a warn, said once and then summarised once a window.
//
// An OUTAGE past that budget (a refused re-dial, a client the library gave up on) is one fact
// however long it lasts: said on its 1st, 2nd, 4th, 8th, … failure and once more when the bus
// answers again.

import {
  type Clock,
  finiteOption,
  isOutageMilestone,
  isUltimateError,
  logger,
  renderThrowable,
  systemClock,
} from '@ultimat3/core';
import { loopLagWindow } from './loop-lag-window';
import type { Scheduler } from './thundering-herd';

/** One summary line per minute however often a connection flaps — never one line per drop. */
export const OUTAGE_SUMMARY_WINDOW_MS = 60_000;

/** A loop late by a second has stopped reading its socket long enough for a server to notice. */
export const DROP_LAG_WARN_MS = 1_000;

export interface NatsReportsOptions {
  readonly transport: string;
  /** The app's own sink. Absent, or throwing, the logger line is written instead. */
  readonly onError: ((error: unknown, subject: string) => void) | undefined;
  /**
   * The level an outage PAST the reconnect budget is said at: `'error'` for a process that cannot
   * do its job without the bus (a `sync` node, a replicator); `'warn'` for one that only
   * publishes. A drop the library is still reconnecting from is a `warn` under either.
   */
  readonly outageLevel: 'warn' | 'error';
  readonly clock?: Pick<Clock, 'monotonic'> | undefined;
  /** Arms the summary window. Default an unref'd `setTimeout`: a window never holds the exit. */
  readonly schedule?: Scheduler | undefined;
  /**
   * The event loop's recent p99 lag in ms, read when a drop is said. Default a `loopLagWindow`
   * over core's `process.event_loop_lag` events — the sampler every scraped role runs; 0 without
   * one — subscribed from construction until `close()`. A test passes its own and none is opened.
   */
  readonly loopLagMs?: (() => number) | undefined;
  /** Above this lag a drop says so. Default `DROP_LAG_WARN_MS`. */
  readonly lagWarnMs?: number | undefined;
}

/** The drops of one summary window: `said` of them already written one by one. */
interface DropWindow {
  outages: number;
  said: number;
  longestMs: number;
  /** The largest loop lag read at any of the window's drops: the summary outlives a 10 s reading. */
  lagMs: number;
  readonly cancel: () => void;
}

const unrefTimeout: Scheduler = (fn, ms) => {
  const timer = setTimeout(fn, ms);
  timer.unref();
  return () => clearTimeout(timer);
};

export class NatsReports {
  readonly #options: NatsReportsOptions;
  readonly #clock: Pick<Clock, 'monotonic'>;
  readonly #schedule: Scheduler;
  readonly #lagWarnMs: number;
  readonly #lagMs: () => number;
  /** Releases the default lag window's bus subscription; a no-op under the test seam. */
  readonly #releaseLag: () => void;
  /** Failures of the bus itself, past the reconnect budget, since it last answered. */
  #failures = 0;
  #window: DropWindow | undefined;
  /** When the drop in progress began; undefined while connected. */
  #downSince: number | undefined;
  /** The drop in progress was written on its own line, so its recovery is too. */
  #dropSaid = false;
  /**
   * Set by `close()`: a client that outlives the transport (a dial landing after it) may still
   * report, and a drop then would open a window whose timer nothing cancels.
   */
  #closed = false;

  constructor(options: NatsReportsOptions) {
    this.#options = options;
    this.#clock = options.clock ?? systemClock;
    this.#schedule = options.schedule ?? unrefTimeout;
    // `lag <= NaN` is false: an unscreened NaN would blame the event loop for every drop.
    this.#lagWarnMs = finiteOption(
      'NatsReports',
      'lagWarnMs',
      options.lagWarnMs ?? DROP_LAG_WARN_MS,
    );
    if (options.loopLagMs !== undefined) {
      this.#lagMs = options.loopLagMs;
      this.#releaseLag = () => {};
    } else {
      const window = loopLagWindow(this.#clock);
      this.#lagMs = window.lagMs;
      this.#releaseLag = window.close;
    }
  }

  /**
   * Every background failure lands here or in `outage`. Dropping it when the caller passed no
   * handler is what turns "no changes arrive" into a debugging session with nothing to read, so
   * the default emits rather than swallows.
   */
  fault(error: unknown, subject: string): void {
    this.#say(error, subject, 'error');
  }

  /**
   * One more failure of the bus itself, thinned and at the level its owner chose. `always` is for
   * a TRANSITION rather than a retry — the library giving up on a client happens once per client,
   * and it is the line that says the transport's own re-dial took over.
   */
  outage(error: unknown, always = false): void {
    if (this.#closed) return;
    this.#failures += 1;
    if (!always && !isOutageMilestone(this.#failures)) return;
    this.#say(error, this.#options.transport, this.#options.outageLevel, this.#failures);
  }

  /**
   * The connection dropped and the library is reconnecting, inside its budget. The first drop of a
   * quiet spell is said at once, at `warn`; every drop after it until a window passes with none is
   * only counted, and said as ONE `nats transport outages` line per window. One app logged 5,000
   * `failures: 1` error lines in 48 h from one flapping connection: each was a fresh outage, so no
   * per-outage thinning could fold them.
   */
  dropped(error: unknown): void {
    if (this.#closed) return;
    this.#downSince ??= this.#clock.monotonic();
    // Read at EVERY drop, the counted ones too: a stall under the window's second drop is gone
    // from the 10 s reading long before the summary is said.
    const lagMs = this.#lagMs();
    const window = this.#window;
    if (window !== undefined) {
      window.outages += 1;
      window.lagMs = Math.max(window.lagMs, lagMs);
      return;
    }
    this.#window = this.#open(1, lagMs);
    this.#dropSaid = true;
    this.#say(error, this.#options.transport, 'warn');
    this.#sayLag(lagMs);
  }

  /** The bus answers again: one line saying after how many failures, and the count starts over. */
  recovered(): void {
    if (this.#closed) return;
    this.#endDrop();
    // The drop that was said counts as one failure, so the line reads as it always has.
    const after = this.#failures + (this.#dropSaid ? 1 : 0);
    this.#dropSaid = false;
    if (after === 0) return;
    this.#failures = 0;
    logger.info('nats transport recovered', { transport: this.#options.transport, after });
  }

  /**
   * The transport closed: the window's pending summary is said, nothing stays armed, and a drop,
   * outage or recovery reported after it is neither said nor arms anything.
   */
  close(): void {
    this.#closed = true;
    const window = this.#window;
    if (window !== undefined) {
      window.cancel();
      this.#window = undefined;
      this.#summarise(window);
    }
    // After the summary, which reads the lag: the window is released with the transport.
    this.#releaseLag();
  }

  #open(said: number, lagMs = 0): DropWindow {
    return {
      outages: said,
      said,
      longestMs: 0,
      lagMs,
      cancel: this.#schedule(() => this.#flush(), OUTAGE_SUMMARY_WINDOW_MS),
    };
  }

  /** A window ends: its unsaid drops in one line, and another window only if it held any. */
  #flush(): void {
    const window = this.#window;
    if (window === undefined) return;
    this.#window = undefined;
    if (!this.#summarise(window)) return;
    this.#window = this.#open(0);
  }

  #summarise(window: DropWindow): boolean {
    if (window.outages <= window.said) return false;
    const ongoing = this.#downSince === undefined ? 0 : this.#clock.monotonic() - this.#downSince;
    logger.warn('nats transport outages', {
      transport: this.#options.transport,
      outages: window.outages,
      windowMs: OUTAGE_SUMMARY_WINDOW_MS,
      longestMs: Math.max(window.longestMs, ongoing),
      eventLoopLagMs: Math.max(window.lagMs, this.#lagMs()),
    });
    return true;
  }

  /** The drop in progress is over: its length is the window's longest if nothing outlasted it. */
  #endDrop(): void {
    const since = this.#downSince;
    if (since === undefined) return;
    this.#downSince = undefined;
    if (this.#window === undefined) return;
    this.#window.longestMs = Math.max(this.#window.longestMs, this.#clock.monotonic() - since);
  }

  /** The hypothesis a drop most often hides: the app's own loop stopped reading the socket. */
  #sayLag(eventLoopLagMs: number): void {
    const thresholdMs = this.#lagWarnMs;
    if (eventLoopLagMs <= thresholdMs) return;
    logger.warn('nats transport dropped under event-loop lag', {
      transport: this.#options.transport,
      eventLoopLagMs,
      thresholdMs,
    });
  }

  #say(error: unknown, subject: string, level: 'warn' | 'error', failures?: number): void {
    const handler = this.#options.onError;
    if (handler !== undefined) {
      // Total: the handler is injected, and its throw would land in whatever called this — the
      // dial loop (started with `void`: an unhandled rejection and no more retries), the
      // library's status loop, a subscriber's delivery. A reporter that cannot report is not a
      // reason to stop dialling; the fault falls through to the logger line below.
      try {
        handler(error, subject);
        return;
      } catch (thrown) {
        logger.error('nats transport onError threw', { error: renderThrowable(thrown) });
      }
    }
    logger[level]('nats transport error', {
      transport: this.#options.transport,
      subject,
      ...(failures === undefined ? {} : { failures }),
      code: isUltimateError(error) ? error.code : undefined,
      // `renderThrowable`, never `String(error)`: this is a reporter, and a throwable that fights
      // being read makes the report the thing that throws.
      error: renderThrowable(error),
    });
  }
}
