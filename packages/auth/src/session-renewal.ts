// Single responsibility: a session renewed for a grant, with the cookie it had before good for the policy's grace
// (`session-grace.ts`). One step in the store, where `rotateSession` is two: the old cookie opens the new session
// from the instant the old one is over.

import type { AuthSession } from './adapter';
import { heldByTransaction, noteOpened, tellRotated } from './after-commit';
import { sessionUnknown } from './errors';
import { oursAsItCame } from './our-adapters';
import {
  type IssuedSession,
  newSession,
  replacing,
  rotateSession,
  type SessionRuntime,
} from './session';
import { endSession } from './session-events';
import { byOldCookie, graceMs } from './session-grace';

/** `rotateSession`, with the old cookie good for the policy's grace. For a change that says nothing of theft. */
export async function renewWithGrace(
  runtime: SessionRuntime,
  session: AuthSession,
): Promise<IssuedSession> {
  const ms = graceMs(runtime.policy);
  const ours = oursAsItCame(runtime.store);
  if (ms === 0 || ours === undefined) return await rotateSession(runtime, session);
  if (byOldCookie(session)) throw sessionUnknown();
  const { session: made, token } = newSession(runtime, replacing(session));
  // Said before the old one is gone, and inside a transaction once it is committed: as `rotateSession` does.
  const event = { userId: session.userId, from: session.id, to: made.id };
  const held = heldByTransaction(runtime.store);
  if (!held) await tellRotated(runtime.store, event);
  const stored = await ours.renew(session.id, made, ms, runtime.clock.now());
  if (stored === null) {
    // Nothing was stored. What the announce moved to it is said to have ended.
    await endSession(runtime.store, made);
    throw sessionUnknown();
  }
  noteOpened(stored);
  if (held) await tellRotated(runtime.store, event);
  return { session: stored, token };
}
