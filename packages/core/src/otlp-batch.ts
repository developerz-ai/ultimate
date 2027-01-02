// Single responsibility: the bounded batch queue the per-item OTLP exporters (spans, logs) share —
// at most one POST in flight, drop-OLDEST past `maxQueueSize`, a full batch sent at once and the
// rest on an unref'd timer. One copy, because the span exporter's held 100k spans once. What it
// drops it counts and says: a collector that answers, slower than the process speaks, looks healthy.

import { counter } from './metrics';
import { outageLog } from './outage-log';

export interface OtlpBatcherOptions<T> {
  /** Which signal the items are: the label of what is dropped. */
  readonly signal: 'traces' | 'logs';
  readonly maxBatchSize: number;
  readonly maxQueueSize: number;
  readonly flushIntervalMs: number;
  /** Deliver one batch. Must not reject — `postOtlp` degrades to a log line, and so must this. */
  readonly post: (batch: readonly T[]) => Promise<void>;
}

export interface OtlpBatcher<T> {
  push(item: T): void;
  /** Send whatever is queued now. Resolves once the POSTs settle. */
  flush(): Promise<void>;
  /** Stop the timer and flush. */
  shutdown(): Promise<void>;
}

export function otlpBatcher<T>(options: OtlpBatcherOptions<T>): OtlpBatcher<T> {
  const { signal, maxBatchSize, maxQueueSize, flushIntervalMs, post } = options;
  const queue: T[] = [];
  /** Dropped since the last tick. Reported per tick, never per item: a drop is the hot path. */
  let dropped = 0;
  // `otlp …`, so the logs exporter never queues the line for the collector that is behind.
  const overflow = outageLog({ event: 'otlp queue overflow', level: 'warn' });
  /** The ONE batch in flight, or `undefined`. Never a chain: see `pump`. */
  let sending: Promise<void> | undefined;

  /**
   * At most ONE batch in flight, and at most `maxBatchSize` items in it. Items WAIT IN the queue
   * while a POST is unsettled, where drop-oldest applies, so what is held is `maxQueueSize` plus
   * one batch — a stalled collector cannot grow memory. One at a time also keeps batches in the
   * order spans ended: a child is sent before its parent.
   */
  const pump = (): Promise<void> => {
    if (sending !== undefined) return sending;
    const batch = queue.splice(0, maxBatchSize);
    if (batch.length === 0) return Promise.resolve();
    const current = post(batch).then(
      () => undefined,
      () => undefined,
    );
    sending = current.then(() => {
      sending = undefined;
      // A full batch waiting behind a slow POST goes next without waiting for the timer.
      if (queue.length >= maxBatchSize) void pump();
    });
    return sending;
  };

  /** Everything queued NOW, batch by batch. Bounded, so a busy exporter cannot keep it looping. */
  const drainQueue = async (): Promise<void> => {
    let rounds = Math.ceil(queue.length / maxBatchSize) + 1;
    while (rounds > 0) {
      rounds -= 1;
      await pump();
      if (queue.length === 0 && sending === undefined) return;
    }
  };

  /**
   * One tick's drops into `otlp_dropped_total`, and a line on ticks 1, 2, 4, 8, … of an overflow.
   * One batch in flight is a ceiling (`maxBatchSize` per round trip): past it items were dropped with
   * every POST answering 200, and the only sign was a trace with spans missing. It is over once the
   * queue has room: a tick nobody exported in drops nothing behind a collector that still hangs.
   */
  const reportDrops = (): void => {
    if (dropped === 0) {
      if (queue.length < maxQueueSize) overflow.recovered({ signal });
      return;
    }
    const lost = dropped;
    dropped = 0;
    counter('otlp_dropped_total', {
      unit: '{item}',
      description: 'Spans or log records dropped from a full export queue, by signal',
    }).add(lost, { signal });
    overflow.failed({ signal, dropped: lost, maxQueueSize, maxBatchSize });
  };

  // Unref'd, so a pending flush never holds a draining process open — `shutdown()` decides the
  // last batch leaves. `pump`, never `drainQueue`: while a POST is stalled `pump` answers the send
  // already in flight and allocates nothing.
  const timer = setInterval(() => {
    reportDrops();
    void pump();
  }, flushIntervalMs);
  timer.unref();

  return {
    push(item: T): void {
      // Drop the OLDEST: the items an operator wants during an incident are the ones happening now.
      if (queue.length >= maxQueueSize) {
        queue.shift();
        dropped += 1;
      }
      queue.push(item);
      if (queue.length >= maxBatchSize) void pump();
    },
    flush: drainQueue,
    async shutdown(): Promise<void> {
      clearInterval(timer);
      // Before the drain, which a hung collector may hold past the process's end, and after it: what
      // was dropped while it waited has no tick left to be counted on.
      reportDrops();
      await drainQueue();
      reportDrops();
    },
  };
}
