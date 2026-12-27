// What a socket's re-decided grant does to it: the hub re-asks every channel seat under the new
// actor (each one it drops is refused under its sid, and left in presence), and the registry
// re-decides every live subscription. Split from `sync-node.ts` at its size ceiling.

import type { Actor } from '@ultimat3/core';
import type { ChannelHub, Topic } from './channel';
import type { ChannelSids } from './channel-sids';
import { detach } from './detach';
import { TopicForbiddenError } from './errors';
import type { LiveQueryRegistry } from './live-query';
import { refuseSubscription } from './live-refusal';
import { type PresenceRegistry, showSeat } from './presence';
import type { SocketRegistry } from './socket';

export interface ActorChangeDeps {
  readonly sockets: SocketRegistry;
  readonly hub: ChannelHub;
  readonly registry: LiveQueryRegistry;
  readonly channelSids: ChannelSids;
  readonly presence: PresenceRegistry | undefined;
  /** A subscription or a seat of this socket waits for a question that failed: ask at the next pass. */
  readonly askAgain: (socketId: string) => void;
}

/** The `onActor` a grant sweep calls once per socket whose grant was refreshed. */
export function actorChangeHandler(
  deps: ActorChangeDeps,
): (socketId: string, actor: Actor, decided?: () => void) => Promise<void> {
  const hasRoster = (name: Topic): boolean => deps.hub.channelOf(name)?.channel.events === true;
  return async (socketId, actor, decided) => {
    const socket = deps.sockets.get(socketId);
    if (!socket) return;
    const rooms = new Set(deps.hub.topicsOf(socket).filter(hasRoster));
    const held = new Set([...rooms].filter((name) => !socket.topics.has(name)));
    const was = socket.actorId;
    // The hub sets `socket.actor` and drops the topics this actor may no longer read; the
    // registry re-decides every live subscription (refusing each one it drops under its sid)
    // and desyncs the survivors, so the next delivery re-snapshots them under the new
    // authority rather than the old window.
    for (const name of await deps.hub.onActorChange(socket, actor, decided)) {
      // A dropped seat is SAID: unsaid, the client kept rendering the channel as live.
      const sid = deps.channelSids.sidOf(socket, name);
      deps.channelSids.delete(socket, name);
      if (sid !== undefined) {
        refuseSubscription(
          socket,
          sid,
          new TopicForbiddenError({
            topic: name,
            actorId: socket.actorId,
            reason: 'the session changed and the channel policy no longer admits it',
          }),
        );
      }
      if (deps.presence && rooms.has(name))
        detach(showSeat(deps.presence, socket, name), 'presence.leave', name);
    }
    // A room shows who is there: the new actor once they are let in, and until then nobody. So does
    // one whose seat was held before this pass, and is not any more.
    const { presence } = deps;
    for (const name of rooms) {
      if (presence === undefined || !deps.hub.topicsOf(socket).includes(name)) continue;
      if (socket.actorId === was && !(held.has(name) && socket.topics.has(name))) continue;
      detach(showSeat(presence, socket, name), 'presence.show', name);
    }
    await deps.registry.reauthorize(socket, decided);
    const waits = [...socket.queries.keys()].some((sid) => {
      const held = deps.registry.subscription(socketId, sid);
      return held !== undefined && held.admitted !== socket.actor;
    });
    const silent = deps.hub.topicsOf(socket).some((name) => !socket.topics.has(name));
    if (waits || silent) deps.askAgain(socketId);
  };
}
