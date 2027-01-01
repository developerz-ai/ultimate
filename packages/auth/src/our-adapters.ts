// Single responsibility: what the two shipped adapters can do in one step that the `AuthAdapter` seam does not
// ask of anybody, and whether the object in hand is one of them as it came. A subclass or a wrapper that replaces
// a member would be gone past, so it is asked member by member, as any other adapter is.

import type { DbClient } from '@ultimat3/db';
import type { AuthAdapter, AuthSession, AuthUser, UserPatch } from './adapter';

/** A patch and the end of every session of the user but `keepSessionId`; `null` for nobody, nothing written. */
export type OneWrite = (
  userId: string,
  patch: UserPatch,
  keepSessionId: string | null,
) => Promise<{ readonly user: AuthUser; readonly sessionsRevoked: number } | null>;

/** The session that took the place of another, and the hash the other's cookie is checked against. */
export interface Heir {
  readonly sessionId: string;
  readonly tokenHash: string;
}

/** A session renewed while its old cookie may still be on its way (`session-grace.ts`). */
export interface Renewals {
  /**
   * `to` in the place of the session `from`, in one step, and only while that one stands. Its cookie opens `to`
   * for `graceMs` from `at`. `null`: it was over, and nothing is stored.
   */
  renew(from: string, to: AuthSession, graceMs: number, at: Date): Promise<AuthSession | null>;
  /** What `id` was renewed into, while the grace lasts and the account's sessions have not been ended since. */
  heirOf(id: string, at: Date): Promise<Heir | null>;
}

interface Ours extends Renewals {
  /** The prototype, to see whether a member is still the one that shipped. */
  readonly own: AuthAdapter;
  readonly endSessions: OneWrite;
  /** The client its next write is sent on; absent where there is none, and a write is there at once. */
  readonly sendsOn?: (() => DbClient) | undefined;
}

const OURS = new WeakMap<object, Ours>();

/** Said by the constructor of each of the two. */
export const isOurs = (adapter: AuthAdapter, ours: Ours): void => void OURS.set(adapter, ours);

/** What the one step does in the place of: with any of them replaced it would go past whoever replaced it. */
const STOOD_IN_FOR = [
  'updateUser',
  'createSession',
  'getSession',
  'getSessionWithUser',
  'listSessions',
  'deleteSession',
  'deleteOtherSessions',
  'deleteSessionsForUser',
] as const satisfies readonly (keyof AuthAdapter)[];

/** Any store handed here, a `SessionStore` too: nothing but an adapter of ours is ever in the map. */
export function oursAsItCame(store: object): Ours | undefined {
  const ours = OURS.get(store);
  if (ours === undefined) return undefined;
  return STOOD_IN_FOR.every((name) => Reflect.get(store, name) === ours.own[name])
    ? ours
    : undefined;
}

/** Whoever keeps sessions elsewhere replaces these, or nothing would end there. One that only watches `createSession` does not. */
const ENDS_SESSIONS = ['deleteSession', 'deleteOtherSessions', 'deleteSessionsForUser'] as const;

/**
 * Which of them a subclass of ours replaces while `replaceSecondFactor` is still ours: that one ends the sessions
 * it knows of, and there it knows of none.
 */
export function sessionsElsewhere(adapter: AuthAdapter): readonly string[] {
  const own = OURS.get(adapter)?.own;
  if (own === undefined || adapter.replaceSecondFactor !== own.replaceSecondFactor) return [];
  return ENDS_SESSIONS.filter((member) => adapter[member] !== own[member]);
}
