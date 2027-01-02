// Single responsibility: what a pooled Postgres client takes and answers. Types alone: `client.ts` is
// what builds one, and every importer finds both names there.

import type { Role, Scheduler } from '@ultimat3/core';
import type { DbConnection, ReservableClient } from './client';
import type { CopyInClient } from './copy-in';
import type { ListeningClient } from './listen';
import type { PoolProfile } from './pool-profile';
import type { PoolerMode } from './pooler';
import type { FramedReads } from './prepared-reads';

export interface PostgresClientOptions {
  readonly url?: string | undefined;
  readonly role?: Role | undefined;
  readonly profile?: Partial<PoolProfile> | undefined;
  readonly applicationName?: string | undefined;
  /**
   * The environment this pool is configured from: `DATABASE_POOLER`, `ROLE` and, with no `url`,
   * `DATABASE_URL`. `process.env` when absent. One source per client, so a caller handed an
   * environment cannot get its URL from it and its pooler from the process; `client.pooler` is
   * then the one answer to "is a pooler in the path", for everything that asks afterwards.
   */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  /**
   * How long a statement may queue in the pooler for a backend before it counts as unanswered,
   * added to the deadline only when a pooler is named. Default `POOLER_WAIT_MS`, PgBouncer's
   * `query_wait_timeout`; match it to the pooler's own if that one is set.
   */
  readonly poolerWaitMs?: number | undefined;
  /** Injection seam for the pool's deadlines; production passes none. */
  readonly schedule?: Scheduler | undefined;
}

export interface PostgresClient extends ReservableClient, ListeningClient, CopyInClient {
  /** A pin copies too: a `COPY` inside a transaction is that transaction's (`copy-in.ts`). */
  reserve(): Promise<DbConnection & CopyInClient>;
  /** The profile in force: `grow` raises its `max`, so read it, never keep a copy. */
  readonly profile: PoolProfile;
  readonly pooler: PoolerMode | undefined;
  /**
   * Raise `max` to `max` (never lower it): the pool in place stays open until the work it admitted is
   * done, at most `drainTimeoutMs`, and the next statement opens the larger one. `false` when `max` is no larger. A worker's start calls it
   * once every queue it serves is known — the boot sized the pool before the app's jobs loaded.
   */
  grow(max: number): boolean;
  /**
   * Keep a part of `max` for reads sent with their transaction in one round trip (`readFramed`,
   * `prepared-reads.ts`): what row security makes of every bare read, so its boot calls this. `false`
   * when nothing is kept: the role is not one that answers people, the pool is too small to split,
   * or a pooler is in the path, which may not carry a prepared statement.
   */
  keepForFramedReads(): boolean;
  /** A read and its transaction in one round trip, on the part `keepForFramedReads` kept. */
  readonly readFramed: FramedReads['readFramed'];
  ping(): Promise<void>;
  close(): Promise<void>;
}
