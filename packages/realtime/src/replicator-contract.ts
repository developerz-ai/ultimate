// Single responsibility: what a replicator is built from and what it answers. Behaviour is
// `replicator.ts`'s, which re-exports these so their importers keep that path.

import type { AdvisoryLock } from './advisory-lock';
import type { ChangeEvent, ChangeFeed } from './changefeed';
import type { Transport } from './fanout';
import type { PassHeartbeat } from './replicator-heartbeat';
import type { ReconnectBackoff, Rng, Scheduler } from './thundering-herd';

export interface ReplicatorOptions {
  readonly feed: ChangeFeed;
  readonly transport: Transport;
  readonly lock: AdvisoryLock;
  /** Resume position, normally the last lsn this replicator persisted. */
  readonly from?: string;
  readonly subjectOf?: (change: ChangeEvent) => string;
  readonly backoff?: ReconnectBackoff;
  readonly rng?: Rng;
  /** The timer a restart waits on. Injected so a test proves the takeover loop without sleeping. */
  readonly schedule?: Scheduler;
  /** Each change handled is a pass held open on it: the role's liveness sees a wedged publish. */
  readonly heartbeat?: PassHeartbeat;
}

export interface ReplicatorStats {
  readonly published: number;
  readonly skipped: number;
  readonly outOfOrder: number;
  /** Streams this replicator brought back after one ended on its own. */
  readonly restarts: number;
  /**
   * Why this replicator is not running although nothing stopped it — the stream's own reason, the
   * last restart's, or the change (table, lsn, how many times) the bus keeps refusing. `null`
   * while it runs, and after a `stop()`.
   */
  readonly failure: string | null;
}

export interface Replicator {
  /** `false` = another replicator holds the lock; this process must stay `/readyz` false. */
  start(): Promise<boolean>;
  stop(): Promise<void>;
  /**
   * `true` only while this process is REPLICATING: a stream is pumping under the lock, and no
   * change is waiting on a publish the bus keeps refusing. `false` the moment the stream ends or
   * the lock is lost, and through every restart that has yet to publish the change it owes — the
   * one fact a readiness check has to read.
   */
  readonly running: boolean;
  lastLsn(): string | null;
  stats(): ReplicatorStats;
  /** Delay before the next takeover attempt, jittered so N standbys do not collide. */
  retryDelayMs(attempt: number): number;
}
