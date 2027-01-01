// Single responsibility: `session-grace-postgres.ts` for the store in memory: the cookie a renewed session had
// before, good for a few seconds more, and gone with the session that took its place.

import type { AuthSession } from './adapter';
import type { Renewals } from './our-adapters';

export interface MemoryRenewals extends Renewals {
  /** The grace of one session is over, as where the others of its user are signed out. */
  forget(sessionId: string): void;
  /** And its own cookie is from before a password change, so it is given none when it is renewed. */
  outdate(sessionId: string): void;
}

interface Renewed {
  readonly from: string;
  readonly hash: string;
  readonly untilMs: number;
}

/** Over the adapter's own table. No `await` inside either: each is one step, as the statement is. */
export function memoryRenewals(sessions: Map<string, AuthSession>): MemoryRenewals {
  /** By the session that goes on, as the columns of its row are. */
  const renewed = new Map<string, Renewed>();
  const outdated = new Set<string>();
  const prune = (nowMs: number): void => {
    for (const [id, { untilMs }] of renewed) {
      if (nowMs >= untilMs || !sessions.has(id)) renewed.delete(id);
    }
  };
  return {
    renew: async (from, to, graceMs, at) => {
      const old = sessions.get(from);
      if (old === undefined || old.userId !== to.userId) return null;
      sessions.delete(from);
      sessions.set(to.id, to);
      const spared = !outdated.has(from);
      prune(at.getTime());
      if (spared) {
        renewed.set(to.id, { from, hash: old.tokenHash, untilMs: at.getTime() + graceMs });
      }
      return to;
    },
    heirOf: async (id, at) => {
      prune(at.getTime());
      for (const [sessionId, { from, hash }] of renewed) {
        if (from === id) return { sessionId, tokenHash: hash };
      }
      return null;
    },
    forget: (sessionId) => void renewed.delete(sessionId),
    outdate: (sessionId) => {
      renewed.delete(sessionId);
      for (const id of outdated) if (!sessions.has(id)) outdated.delete(id);
      outdated.add(sessionId);
    },
  };
}
