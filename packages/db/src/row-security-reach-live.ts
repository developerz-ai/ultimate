// Single responsibility: the catalog reading `rowSecureClient` judges bare reads by, kept current:
// dropped (every bare statement framed) when the schema is announced changed or the session is
// re-dialled, then read anew. A client that cannot hear the announcement (no LISTEN, a
// transaction-mode pooler) never gets one, so every bare statement is framed there.

import { logger, renderThrowable } from '@ultimat3/core';
import type { DbClient } from './client';
import { canListen, type DbSubscription } from './listen';
import type { PoolerMode } from './pooler';
import type { RowSecurityReach } from './row-security-reach';
import { rowSecurityReachOf } from './row-security-reach-catalog';
import { SCHEMA_CHANGED_CHANNEL } from './schema-changed';

export interface RowSecurityReachWatch {
  /** The reading to judge by now, or `undefined`: frame every bare statement. */
  readonly current: () => RowSecurityReach | undefined;
  /** Settles when the latest reading has, whatever it answered: a test's way to wait for one. */
  readonly settled: () => Promise<void>;
  readonly stop: () => Promise<void>;
}

const NEVER: RowSecurityReachWatch = {
  current: () => undefined,
  settled: async () => undefined,
  stop: async () => undefined,
};

/**
 * Read the catalog on `client` (the role the app serves as) and keep reading it on every schema
 * announcement. Resolves once the LISTEN is up, the first reading still in flight (`settled()`).
 * One reading is in flight at a time: announcements during it drop its answer and ask for one more.
 */
export async function watchRowSecurityReach(
  client: DbClient & { readonly pooler?: PoolerMode | undefined },
): Promise<RowSecurityReachWatch> {
  if (!canListen(client) || client.pooler === 'transaction') return NEVER;
  let reach: RowSecurityReach | undefined;
  let generation = 0;
  let stopped = false;
  let inFlight: Promise<void> | undefined;
  const readUntilCurrent = async (): Promise<void> => {
    try {
      let mine: number;
      do {
        mine = generation;
        try {
          const next = await rowSecurityReachOf(client);
          if (mine === generation && !stopped) reach = next;
        } catch (error) {
          // A reading already superseded failing loses nothing: the newer one is read below. The
          // latest one failing is the caller's to report.
          if (mine === generation || stopped) throw error;
        }
      } while (mine !== generation && !stopped);
    } finally {
      inFlight = undefined;
    }
  };
  /** Drop the reading at once, then read: the one in flight re-reads when it lands, once. */
  const refresh = (): Promise<void> => {
    reach = undefined;
    generation += 1;
    inFlight ??= readUntilCurrent();
    return inFlight;
  };
  // A reading that fails in the background leaves every bare statement framed until the next
  // announcement — the state before this optimisation, never a guess — and says so.
  const refreshLogged = (): void => {
    refresh().catch((error: unknown) => {
      logger.warn('db.row_security_reach_failed', { error: renderThrowable(error) });
    });
  };
  let subscription: DbSubscription;
  try {
    subscription = await client.listen(SCHEMA_CHANGED_CHANNEL, refreshLogged, refreshLogged);
  } catch (error) {
    // No announcement can be heard: serve with every bare statement framed, and say why.
    logger.warn('db.row_security_reach_unwatched', { error: renderThrowable(error) });
    return NEVER;
  }
  // The boot never waits on a reading: until the first lands, every bare statement is framed, as a
  // schema that keeps changing would otherwise hold the boot for as long as it did.
  if (inFlight === undefined) refreshLogged();
  return {
    current: () => reach,
    settled: () => (inFlight ?? Promise.resolve()).catch(() => undefined),
    stop: async () => {
      stopped = true;
      generation += 1;
      reach = undefined;
      await subscription.unlisten();
      // A reading in flight sends its remaining catalog queries before this returns, never after
      // the caller closed the client.
      await (inFlight ?? Promise.resolve()).catch(() => undefined);
    },
  };
}
