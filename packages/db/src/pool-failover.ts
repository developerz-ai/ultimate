// Single responsibility: noticing that a pool sits on a demoted primary. After a failover the old
// node returns as a standby: it answers every read, `/readyz`'s included, and refuses every write
// (`25006`), and nothing else makes a pool let such a connection go.

import type { BunSqlDriver } from './bun-sql';
import { SQLSTATE, sqlState } from './sqlstate';

/** A pool moves at most this often: until the address leads to the new primary, moving finds the old. */
export const MOVE_OFF_EVERY_MS = 5_000;

/** On the connection that refused, once its transaction is over. */
const PINNED = 'select pg_is_in_recovery() as standby';
/**
 * On any connection of the pool: a pooled statement has no transaction of its own to be read-only,
 * so it met a standby unless the role or the database makes every transaction read-only.
 */
const POOLED =
  "select pg_is_in_recovery() or current_setting('default_transaction_read_only') = 'off' as standby";

/** Clients paired as a read replica (`replicatedClient`): a standby is what they are for. */
const replicas = new WeakSet<object>();
/** The last pairing says what a client is, and one that is both is a primary. */
export const pairClients = (primary: object, replica: object): void => {
  replicas.add(replica);
  replicas.delete(primary);
};
export const isExpectedStandby = (client: object): boolean => replicas.has(client);

export const isReadOnlyRefusal = (error: unknown): boolean =>
  sqlState(error) === SQLSTATE.readOnlyTransaction;

export interface FailoverWatchOptions<Owner> {
  /** Bounds the question as any statement of `owner` is. */
  readonly track: (owner: Owner, text: string, sending: Promise<unknown>) => Promise<unknown>;
  /** Whether `owner` is the pool in force and no replica's: any other is neither asked nor moved. */
  readonly mayMove: (owner: Owner) => boolean;
  readonly moveOff: (owner: Owner) => void;
  /** Injection seam: milliseconds that only go forward. Production passes none. */
  readonly now?: (() => number) | undefined;
}

export interface FailoverWatch<Owner> {
  /** Asks the server behind `on`, and moves `owner` when it is a standby. Never rejects. */
  ask(owner: Owner, on: Pick<BunSqlDriver, 'unsafe'>, held: 'pinned' | 'pooled'): Promise<void>;
  /** Whether `owner` reached a server that is no standby: no answer is `false`. Never rejects. */
  meetsPrimary(owner: Owner, on: Pick<BunSqlDriver, 'unsafe'>): Promise<boolean>;
}

/** `true` at most once per `MOVE_OFF_EVERY_MS`: what many callers a second may each ask for. */
export function paced(now: () => number = () => performance.now()): () => boolean {
  let last = Number.NEGATIVE_INFINITY;
  return () => {
    if (now() - last < MOVE_OFF_EVERY_MS) return false;
    last = now();
    return true;
  };
}

export function failoverWatch<Owner>(options: FailoverWatchOptions<Owner>): FailoverWatch<Owner> {
  const now = options.now ?? (() => performance.now());
  let movedAt = Number.NEGATIVE_INFINITY;
  let asking = false;

  /** No answer is no proof: the caller already holds its own, and the next one asks again. */
  async function standbyAt(
    owner: Owner,
    on: Pick<BunSqlDriver, 'unsafe'>,
    text: string,
  ): Promise<unknown> {
    try {
      const answer = await options.track(owner, text, on.unsafe(text, []));
      const row: unknown = Array.isArray(answer) ? answer[0] : undefined;
      return (row as { standby?: unknown } | undefined)?.standby;
    } catch {
      return undefined;
    }
  }

  return {
    async ask(owner, on, held) {
      // One question at a time: under a stream of refused writes the next refusal asks again. A
      // refusal on a pool already replaced is no reason to wait longer before the next move.
      if (asking || now() - movedAt < MOVE_OFF_EVERY_MS || !options.mayMove(owner)) return;
      asking = true;
      const standby = await standbyAt(owner, on, held === 'pinned' ? PINNED : POOLED);
      asking = false;
      if (standby !== true || !options.mayMove(owner)) return;
      movedAt = now();
      options.moveOff(owner);
    },
    meetsPrimary: async (owner, on) => (await standbyAt(owner, on, PINNED)) === false,
  };
}
