// A socket whose actor changed mid-connection: every subscription it holds re-decided under the
// new actor, re-seated onto the new tenant's window, and — new principal's cap first — refused
// rather than carried past a ceiling. Split from `live-query.ts` at its size ceiling: the registry
// owns the entry table, this owns what a re-authorization does to one socket's subscriptions.

import { isPolicyDenial } from './errors';
import type { LiveSubscription } from './live-contract';
import { refuseSubscription } from './live-refusal';
import type { SubscribeArgs } from './live-spend';
import { liveTenantOf, retenant } from './live-tenant';
import { isScopeRefusal } from './policy-gate';
import type { SyncSocket } from './socket';
import type { SubscriberGate } from './subscriber-gate';
import type { SubscriptionBook } from './subscription-book';
import type { Frame } from './sync-protocol';

/** What a re-authorization reaches on the registry, and nothing else. */
export interface ReauthDeps {
  readonly book: SubscriptionBook;
  readonly gate: SubscriberGate;
  unsubscribe(socketId: string, sid: string): void;
  /** The tenant a window is read for; `undefined` when no entry holds that id. */
  tenantOf(qid: string): string | null | undefined;
  /** Subscribe again under the same sid, uncharged — a re-seat is not a new subscription. */
  resubscribe(args: SubscribeArgs): Promise<unknown>;
  /** One more subscription is decided: a caller's deadline measures silence, not their number. */
  decided?(): void;
}

/**
 * The last question asked about each subscription. Two passes may be out over one socket, for one
 * actor even, and only the later one's answer is of what the store holds now.
 */
const latest = new WeakMap<LiveSubscription, symbol>();

/**
 * Actor changed mid-connection (login, logout, role change): re-run subscribe-time authz and drop
 * what is no longer allowed. Until a subscription is decided it is sent nothing (`live-send.ts`).
 * Survivors are marked desynced, so each is sent its window whole under the new actor's row policy:
 * the registry does it as this returns. Returns the sids that were dropped — a denial and nothing
 * else, so a caller may tell the client "you may no longer see this" and be right.
 *
 * An actor whose SCOPE the live window cannot serve is refused as their subscribe would be: the
 * subscription ends, the code and its fix go out under the sid, and the node reports it, since it is
 * the declaration that has to change. Not a denial, so not in the answer.
 *
 * A survivor whose actor now belongs to ANOTHER tenant cannot stay where it is: its window is the
 * old org's. It is re-seated — dropped, subscribed again under the new tenant, and sent that
 * window's snapshot under the same sid — or, when that cannot complete, refused on the socket
 * under the sid (`refuseSubscription`), never kept on the old org's window.
 */
export async function reauthorizeSocket(
  deps: ReauthDeps,
  socket: SyncSocket,
): Promise<readonly string[]> {
  const dropped: string[] = [];
  // The actor changed, so what tenant this socket's subscriptions count against may have too.
  // Told here rather than derived per lookup: the per-tenant cap is an index now, and an index
  // nobody updates is a count that drifts from the book for the rest of the process.
  refuseOverflow(deps, socket);
  deps.book.retenant(socket);
  for (const subscription of deps.book.ofSocket(socket.id)) {
    deps.decided?.();
    const { sid, qid, input, definition } = subscription;
    let failed: { readonly error: unknown } | undefined;
    const asked = socket.actor;
    const question = Symbol(sid);
    latest.set(subscription, question);
    try {
      await definition.authorize?.({ actor: asked, input });
    } catch (error) {
      failed = { error };
    }
    const denied = failed !== undefined && isPolicyDenial(failed.error);
    // Not a decision — the gate never reached one. Destroying the subscription would report a
    // database timeout as a revoked grant, and a client does not resubscribe to a denial. It
    // survives and waits: `admitted` stays the one last answered for, so an actor nobody answered
    // for is sent nothing until the node has asked again (`GrantBook.askAgain`). The failure is
    // counted and reported rather than silently absorbed.
    if (failed !== undefined && !denied) {
      deps.gate.failedAuthorize(qid, { sid, actor: asked }, failed.error);
    }
    // An answer that comes after the next change decides nothing: it says nothing of the actor that
    // change brought, whose own pass is under way. Nor one that a later question has overtaken, nor
    // one of another subscription by the same name.
    if (socket.actor !== asked || latest.get(subscription) !== question) continue;
    if (deps.book.get(socket.id, sid) !== subscription) continue;
    if (failed !== undefined && (denied || isScopeRefusal(failed.error))) {
      deps.unsubscribe(socket.id, sid);
      // Said under the sid, as a refused subscribe is: unsaid, the client kept the rows on
      // screen in state `live` for a subscription this node no longer serves.
      refuseSubscription(socket, sid, failed.error);
      if (denied) dropped.push(sid);
      continue;
    }
    if (failed === undefined) subscription.admitted = asked;
    if (await reseat(deps, socket, subscription, failed)) continue;
    socket.markDesynced(sid);
  }
  return dropped;
}

/**
 * Move one subscription onto its actor's CURRENT tenant's window. `false` when it is already
 * there. A re-seat that cannot complete leaves the subscription dropped — never attached to the
 * window of an org its actor has left — and REFUSED on the socket under its sid, the frame a
 * refused subscribe gets, so the client's window renders `failed` instead of going quiet.
 *
 * `failed` is the `authorize` this pass already saw fail: it is not asked again — the store that
 * just timed out is the one `subscribe` would ask — and it is not counted twice.
 */
async function reseat(
  deps: ReauthDeps,
  socket: SyncSocket,
  subscription: LiveSubscription,
  failed: { readonly error: unknown } | undefined,
): Promise<boolean> {
  const { sid, input, definition } = subscription;
  const tenant = liveTenantOf(socket.actor);
  const seated = deps.tenantOf(subscription.qid);
  // Derived from the window held, never re-hashed from the input: a window is keyed by the PARSED
  // input (`LiveQueryDefinition.queryId`), so a hash of the input as sent names another id whenever
  // the schema stripped a key, and every re-auth re-seated that subscription for nothing.
  if (seated === tenant) return false;
  const wanted =
    seated === undefined ? subscription.qid : retenant(subscription.qid, seated, tenant);
  deps.unsubscribe(socket.id, sid);
  if (failed !== undefined) {
    refuseSubscription(socket, sid, failed.error);
    return true;
  }
  try {
    const answer = (frame: Frame): boolean => socket.send(frame);
    await deps.resubscribe({ socket, name: definition.name, input, sid, answer });
  } catch (error) {
    deps.gate.failedAuthorize(wanted, { sid, actor: socket.actor }, error);
    refuseSubscription(socket, sid, error);
  }
  return true;
}

/**
 * The subscriptions the socket's NEW tenant or actor has no room for, refused under their sids
 * before the move — so the move never carries a key past its cap, and filling an address then
 * signing in cannot be repeated to stack one actor past it. The newest go first: the client's
 * oldest windows are the ones it has been rendering longest. Not a denial, so not in `dropped`.
 */
function refuseOverflow(deps: ReauthDeps, socket: SyncSocket): void {
  const overflow = deps.book.overflowOnRekey(socket);
  if (overflow === null) return;
  for (const subscription of deps.book.ofSocket(socket.id).slice(-overflow.excess)) {
    deps.unsubscribe(socket.id, subscription.sid);
    refuseSubscription(socket, subscription.sid, overflow.error);
  }
}
