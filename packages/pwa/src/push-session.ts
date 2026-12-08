// Single responsibility: a push device ends with the sign-in that made it. `installWebPush`
// registers this on `@ultimat3/auth`'s `onSessionEvent`, so signing out, revoking a session,
// signing out everywhere else and disabling an account each remove the devices they took — before
// the sessions are deleted, so a failure here fails the revocation instead of leaving a device on.
//
// `revokeOrgSessions` names its members, and each one's devices go. A member who joined during the
// sweep is announced in a second `ended-for-user` event after the delete; that event carries their
// id, so the listener cleans them too. `revokeSessionsCreatedBefore` names the sessions it is about
// to delete when its adapter can list them; a legacy adapter that cannot falls back to the device's
// subscription creation instant, which is not the session's.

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

/**
 * Remove devices created before `cutoff`, for an adapter that could not name the sessions it swept.
 * A store with the statement does it in one go; a store without it can only reach the actors whose
 * devices it can list, so the cutoff is applied to the named actor's rows. A global cutoff with no
 * actor to list is handled by the store's statement.
 */
async function removeBefore(
  store: PushSubscriptionStore,
  cutoff: number,
  actorId?: string,
): Promise<void> {
  if (store.removeForSessionsBefore !== undefined) {
    await store.removeForSessionsBefore(cutoff, actorId);
    return;
  }
  if (actorId === undefined) return;
  const rows = (await store.listFor(actorId)).filter((row) => row.createdAt < cutoff);
  await mapBounded(rows, (row) => store.remove(row.endpoint, actorId), { width: 4 });
}

/**
 * The authoritative creation-time sweep: the event names the sessions the delete will take. Every
 * device on those sessions goes, and every sessionless row of their actors — the same rule as a
 * sign-out — while a live session of the same actor keeps its device whatever its row's `createdAt`.
 */
async function removeEndedBefore(
  store: PushSubscriptionStore,
  event: Extract<SessionEvent, { kind: 'ended-before' }>,
): Promise<void> {
  const sessionIds = event.sessionIds ?? [];
  const userIds = event.userIds ?? [];
  if (sessionIds.length === 0 || userIds.length === 0) {
    // No sessions named: the legacy adapter knows only its cutoff. The named user ids are still
    // worth settling, so a subscribe racing the sweep cannot save onto an ended session.
    await settleSubscribes(userIds);
    return await removeBefore(store, event.before.getTime());
  }
  await settleSubscribes(userIds);
  // Paired ends: a session id is only meaningful under the actor that owned it. Same ids for a
  // different actor must not take that actor's device.
  const ends: PushSessionEnd[] = userIds.flatMap((actorId) =>
    [...sessionIds].map((sessionId) => ({ actorId, sessionId })),
  );
  if (store.removeForSessionsById !== undefined) await store.removeForSessionsById(ends);
  // `removeForSession` covers the built-in stores and any app store that implements it, and its
  // fallback lists and removes per row. When the store has the bulk statement as well, that has
  // already taken the matching session rows; the per-session pass still takes sessionless rows.
  await mapBounded(ends, (end) => removeFor(store, end), { width: 4 });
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

/**
 * Subscribes in flight, one promise each. `pushSubscribe` joins BEFORE it saves and leaves only
 * after its post-save session check; a session-end listener waits for these first. Without this a
 * save landing after the sign-out listener but before the delete sees a still-live row, and the
 * device survives the sign-out.
 */
const inFlight = new Map<string, Set<Promise<void>>>();

/** Join an actor's in-flight set; the answer leaves it when the subscribe settles. */
export function joinSubscribe(actorId: string, work: Promise<void>): void {
  let set = inFlight.get(actorId);
  if (set === undefined) {
    set = new Set();
    inFlight.set(actorId, set);
  }
  set.add(work);
  void work.finally(() => {
    set?.delete(work);
    if (set?.size === 0) inFlight.delete(actorId);
  });
}

/** Wait for subscribes that started before this listener ran, so cleanup sees their rows. */
async function settleSubscribes(actorIds: readonly string[]): Promise<void> {
  const waiting = actorIds.flatMap((id) => [...(inFlight.get(id) ?? [])]);
  if (waiting.length > 0) await Promise.allSettled(waiting);
}

/** The listener over one store. An auth user's id is the actor id `pushSubscribe` stored. */
export function pushSessionListener(store: PushSubscriptionStore): SessionEventListener {
  return async (event) => {
    switch (event.kind) {
      case 'ended':
        await settleSubscribes([event.userId]);
        return await removeFor(store, { actorId: event.userId, sessionId: event.sessionId });
      case 'ended-for-user':
        await settleSubscribes([event.userId]);
        // A `keepSessionId` of `null` is a full cleanup: `revokeUserSessions`, `disableUser` and
        // the follow-up event for an org member who joined after member lookup all use it. No
        // session id is needed to know every device of that user must go.
        return await removeFor(store, {
          actorId: event.userId,
          keepSessionId: event.keepSessionId,
        });
      case 'ended-for-org':
        await settleSubscribes(event.userIds);
        await mapBounded(
          event.userIds,
          (actorId) => removeFor(store, { actorId, keepSessionId: null }),
          { width: 4 },
        );
        return;
      case 'ended-before':
        return await removeEndedBefore(store, event);
      case 'rotated':
        return await move(store, event);
    }
  };
}
