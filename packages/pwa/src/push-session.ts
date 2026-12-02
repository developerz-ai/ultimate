// Single responsibility: a push device ends with the sign-in that made it. `installWebPush`
// registers this on `@ultimat3/auth`'s `onSessionEvent`, so signing out, revoking a session,
// signing out everywhere else and disabling an account each remove the devices they took — before
// the sessions are deleted, so a failure here fails the revocation instead of leaving a device on.
//
// The two sweeps that never name a user (`revokeOrgSessions`, `revokeSessionsCreatedBefore`) are
// not acted on: a stored device knows its holder and its session, neither an org nor an instant.

import type { SessionEvent, SessionEventListener } from '@ultimat3/auth';
import { mapBounded } from '@ultimat3/core';
import type { PushSessionEnd, PushSubscriptionStore } from './push-store';
import { sessionEndTakes } from './push-store';

/** A store with no `removeForSession`: its actor's devices, read and removed one by one. */
async function removeEach(store: PushSubscriptionStore, end: PushSessionEnd): Promise<void> {
  const taken = (await store.listFor(end.actorId)).filter((row) => sessionEndTakes(end, row));
  await mapBounded(taken, (row) => store.remove(row.endpoint, end.actorId), { width: 4 });
}

async function removeFor(store: PushSubscriptionStore, end: PushSessionEnd): Promise<void> {
  if (store.removeForSession !== undefined) await store.removeForSession(end);
  else await removeEach(store, end);
}

async function move(
  store: PushSubscriptionStore,
  event: Extract<SessionEvent, { kind: 'rotated' }>,
): Promise<void> {
  if (store.moveSession !== undefined) {
    await store.moveSession(event.userId, event.from, event.to);
    return;
  }
  const moved = (await store.listFor(event.userId)).filter((row) => row.sessionId === event.from);
  await mapBounded(moved, (row) => store.save({ ...row, sessionId: event.to }), { width: 4 });
}

/** The listener over one store. An auth user's id is the actor id `pushSubscribe` stored. */
export function pushSessionListener(store: PushSubscriptionStore): SessionEventListener {
  return async (event) => {
    switch (event.kind) {
      case 'ended':
        return await removeFor(store, { actorId: event.userId, sessionId: event.sessionId });
      case 'ended-for-user':
        return await removeFor(store, {
          actorId: event.userId,
          keepSessionId: event.keepSessionId,
        });
      case 'rotated':
        return await move(store, event);
      case 'ended-for-org':
      case 'ended-before':
        return;
    }
  };
}
