// Single responsibility: a push device ends with the sign-in that made it. `installWebPush`
// registers this on `@ultimat3/auth`'s `onSessionEvent`, so signing out, revoking a session,
// signing out everywhere else and disabling an account each remove the devices they took.
//
// Before the sessions are deleted, so a failure here fails the revocation instead of leaving a device
// on. Past the five seconds anybody waits for it, the session ends without it; a failure then, or no answer within
// a minute, has this told again, and is a log line after that. A process killed meanwhile leaves the device on until
// its holder's next sign-out. No sweep closes that: `x_sessions` is empty where an app keeps its sessions elsewhere,
// and has lost the row of every sign-in that ran out, whose device nobody has ended.
//
// Told of every session of a person once those are over, this asks which ones stand: a sign-in that came since keeps
// the device it registered (`removeOrphans`).
//
// `revokeOrgSessions` names its members, and each one's devices go; a member who joined during the
// sweep is named after it. `revokeSessionsCreatedBefore` announces each session it deletes as
// `ended` when its adapter can list them (both built-in ones can); an app adapter that cannot names
// none, and those devices stay until their holder's next sign-out. An expired session's devices go when the
// expired cookie is presented again (`authenticate`); a cookie never presented again ends nothing
// this listener hears.
//
// A subscribe racing a sign-out in this process: the listener waits for subscribes already in
// flight, and a subscribe that saves after the listener ran finds its session among the ended ones
// and takes its row back (`subscribeSettled`). Across two processes the window between the
// listener and the delete is not closed: that needs the device row and the session in one store.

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

/** No session has it: in `removeForSession` it takes the rows of no sign-in alone. */
const NO_SESSION = '';

/**
 * Every device of these actors on a session that does not stand, `keepSessionId` excepted, and those of no sign-in. By
 * the session and never by the endpoint, where the store can: a browser that signed in again since has the same one.
 */
async function removeOrphans(
  store: PushSubscriptionStore,
  actorIds: readonly string[],
  listSessionIds: () => Promise<readonly string[]>,
  keepSessionId: string | null = null,
): Promise<void> {
  const rows = (await mapBounded(actorIds, (id) => store.listFor(id), { width: 4 })).flat();
  const stands = new Set([keepSessionId]);
  // Read auth after the device rows so a newly issued session is not mistaken for an orphan.
  if (rows.some(({ sessionId }) => sessionId !== undefined && !stands.has(sessionId))) {
    for (const id of await listSessionIds()) stands.add(id);
  }
  const orphaned = rows.filter(
    ({ sessionId }) => sessionId === undefined || !stands.has(sessionId),
  );
  const removeForSession = store.removeForSession?.bind(store);
  if (removeForSession === undefined) {
    await mapBounded(orphaned, (row) => store.remove(row.endpoint, row.actorId), { width: 4 });
    return;
  }
  const ends = new Map(
    orphaned.map(({ actorId, sessionId = NO_SESSION }) => [
      `${sessionId} ${actorId}`,
      { actorId, sessionId },
    ]),
  );
  await mapBounded([...ends.values()], (end) => removeForSession(end), { width: 4 });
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

/** Subscribes in flight, per actor: a session-end listener waits for these before it removes. */
const inFlight = new Map<string, Set<Promise<unknown>>>();

/**
 * Session ids this process heard end, newest last, at most `ENDED_KEPT`. Only a subscribe that
 * authenticated before the end and saved after the listener reads it, so recent is enough.
 */
const ended = new Set<string>();
const ENDED_KEPT = 1024;

function noteEnded(sessionId: string): void {
  ended.delete(sessionId);
  ended.add(sessionId);
  if (ended.size <= ENDED_KEPT) return;
  const oldest = ended.values().next();
  if (oldest.done !== true) ended.delete(oldest.value);
}

/**
 * Run one subscribe's save as in flight for `actorId`, then take the row back if its session ended
 * while it ran: the listener for that end may have removed rows before this one was written.
 */
export async function subscribeSettled(
  store: PushSubscriptionStore,
  row: { readonly endpoint: string; readonly actorId: string; readonly sessionId?: string },
  save: () => Promise<void>,
): Promise<void> {
  const work = save();
  let set = inFlight.get(row.actorId);
  if (set === undefined) {
    set = new Set();
    inFlight.set(row.actorId, set);
  }
  set.add(work);
  try {
    await work;
  } finally {
    set.delete(work);
    if (set.size === 0) inFlight.delete(row.actorId);
  }
  if (row.sessionId !== undefined && ended.has(row.sessionId)) {
    await store.remove(row.endpoint, row.actorId);
  }
}

/** Wait for the subscribes of these actors already in flight, so the cleanup sees their rows. */
async function settle(actorIds: readonly string[]): Promise<void> {
  const waiting = actorIds.flatMap((id) => [...(inFlight.get(id) ?? [])]);
  if (waiting.length > 0) await Promise.allSettled(waiting);
}

/** The listener over one store. An auth user's id is the actor id `pushSubscribe` stored. */
export function pushSessionListener(store: PushSubscriptionStore): SessionEventListener {
  return async (event, listSessionIds) => {
    switch (event.kind) {
      case 'ended':
        await settle([event.userId]);
        noteEnded(event.sessionId);
        await removeFor(store, { actorId: event.userId, sessionId: event.sessionId });
        // A failed rotation can leave a device on the deleted id, even across worker restarts.
        if (listSessionIds !== undefined) {
          await removeOrphans(store, [event.userId], listSessionIds);
        }
        return;
      case 'ended-for-user':
        await settle([event.userId]);
        // They are over already: a sign-in since has its session, and keeps its device.
        if (listSessionIds !== undefined) {
          return await removeOrphans(store, [event.userId], listSessionIds, event.keepSessionId);
        }
        return await removeFor(store, {
          actorId: event.userId,
          keepSessionId: event.keepSessionId,
        });
      case 'rotated':
        return await move(store, event);
      case 'ended-for-org':
        await settle(event.userIds);
        if (listSessionIds !== undefined) {
          return await removeOrphans(store, event.userIds, listSessionIds);
        }
        await mapBounded(
          event.userIds,
          (actorId) => removeFor(store, { actorId, keepSessionId: null }),
          { width: 4 },
        );
        return;
      case 'ended-before':
        // Each session the sweep could name was announced as `ended` first; the cutoff alone
        // names no device.
        return;
    }
  };
}
