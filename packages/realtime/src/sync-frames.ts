// What a RECEIVED frame does to server state — the mirror of `client-frames.ts`, and the only
// inbound surface the `sync` node exposes. Every dependency is injected, so the router is
// exercisable without a socket, a bus or a server.

import { logger } from '@ultimat3/core';
import type { ChannelHub } from './channel';
import type { Topic } from './channel-decl';
import { keepsRoster } from './channel-presence';
import { ChannelSids } from './channel-sids';
import type { ChannelEventsFrame } from './channel-wire';
import { FrameRateLimitError, ProtocolVersionError, TransportUnavailableError } from './errors';
import type { Transport } from './fanout';
import { FrameLanes, laneKeyOf } from './frame-lanes';
import type { LiveQueryRegistry } from './live-query';
import { type PresenceRegistry, type PresenceRoster, presenceFrame } from './presence';
import type { SyncSocket } from './socket';
import { type Frame, PROTOCOL_VERSION } from './sync-protocol';

export interface FrameRouterOptions {
  readonly hub: ChannelHub;
  readonly registry: LiveQueryRegistry;
  readonly buildId: string;
  readonly presence?: PresenceRegistry | undefined;
  /** The hub's bus, which a beat of a channel that keeps no roster says nothing to. */
  readonly transport?: Pick<Transport, 'name' | 'connected'> | undefined;
  /** What the `hello` reply tells a client to beat at — `clientHeartbeatMs` on a real node. */
  readonly heartbeatMs?: number | undefined;
  /** Shared with the node, which names a seat's sid when a re-auth drops it. */
  readonly channelSids?: ChannelSids | undefined;
  /** Told when a presence read or write landed: the bus answered (`sync-bus-outage.ts`). */
  readonly busAnswered?: (() => void) | undefined;
}

/**
 * The longest `sid` a subscribe frame may carry. A sid is retained — in the subscription book, in
 * `ChannelSids`, and echoed in every ack — so its size is the client's to choose only up to here.
 * The bundled client sends a uuid for a live query and `channel:<topic>` for a channel, so the
 * ceiling sits well above a topic of several uuid params.
 */
export const MAX_SID_LENGTH = 512;

export type FrameRouter = (socket: SyncSocket, frame: Frame) => Promise<void>;

/**
 * What a refusal ack refers to. `ack.ref` is how a client finds the thing that failed — the sid
 * of the subscription it refused, so that one window renders `failed` and no other does. The
 * socket id is the answer for a frame nothing could read (a decode failure) and for the kinds that
 * carry no reference of their own, because there is nothing else true to say.
 */
export function ackRefOf(frame: Frame | null, socketId: string): string {
  if (frame === null) return socketId;
  // An oversized sid is the refusal's reason, never its echo.
  if (frame.type === 'subscribe' && frame.sid.length <= MAX_SID_LENGTH) return frame.sid;
  return socketId;
}

export function frameRouter(options: FrameRouterOptions): FrameRouter {
  const presence = options.presence;
  const channelSids = options.channelSids ?? new ChannelSids();

  /**
   * Subscribing to a channel declared `events: true` IS joining its presence set: presence has no
   * frame of its own (it rides that channel's `events`), so a second round trip saying "and I am
   * here" would be a second way to do one thing. A records-only channel has no roster.
   *
   * Repeating the frame is the heartbeat. A beat renews the member's TTL (`heartbeat`) instead of
   * joining again — that was a KV put and a fleet-wide `join` event per member per beat — and is
   * still answered with the whole roster: a presence delta is an ephemeral frame, so the roster a
   * beat brings back is what repairs a client that lost one. A member that had already expired is
   * joined again in full.
   *
   * A node built WITHOUT presence still answers, and so does a channel that keeps none (`presence:
   * false`), at no cost to the bus: an events-only channel is sent nothing else, so unanswered its
   * subscriber read `joining` until the first app event. The answer is the roster this node can vouch
   * for — nobody. Such a beat cannot fail on a bus that is away, so that is asked of the connection: a
   * page that reads `live` while no event can reach it would not know to poll.
   */
  const joinPresence = async (
    socket: SyncSocket,
    name: Topic,
    beat: boolean,
    comparison?: Required<
      Pick<ChannelEventsFrame, 'eventPosition' | 'comparisonSid' | 'comparisonVerdict'>
    >,
  ): Promise<void> => {
    const declared = options.hub.channelOf(name)?.channel;
    if (declared?.events !== true) return;
    let roster: PresenceRoster = { members: [], total: 0 };
    if (!keepsRoster(declared)) {
      if (options.transport?.connected === false) {
        throw new TransportUnavailableError({
          transport: options.transport.name,
          reason: `no event reaches "${name}" until it is connected again`,
        });
      }
    } else if (presence) {
      await presence.seats.settle(socket, name, { beat });
      // Asked after each await, because the race IS the awaits: a socket that closed, a seat that was
      // refused or is held for another actor now is nobody in the room, and is sent no roster.
      if (!socket.topics.has(name)) return;
      roster = await presence.roster(name);
      options.busAnswered?.();
    }
    if (!socket.topics.has(name)) return;
    // Read, though nothing here can repair it: the next beat re-sends the set, and the log is the
    // only trace a dropped one leaves anywhere.
    if (
      !socket.send({ ...presenceFrame(name, 'sync', roster.members, roster.total), ...comparison })
    ) {
      logger.warn('sync.presence_roster_dropped', { topic: name, socketId: socket.id });
    }
  };
  // Weakly keyed, so one socket's lanes die with it and no close path has to remember them.
  const lanes = new WeakMap<SyncSocket, FrameLanes>();

  const routeFrame: FrameRouter = async (socket, frame) => {
    // Before `touch()` and before every amplifier below it: a frame this node refuses to route
    // must not also renew the idle window that would otherwise close a flooding socket.
    if (!socket.frameBudget.tryAccept()) {
      throw new FrameRateLimitError({
        socketId: socket.id,
        perSecond: socket.frameBudget.perSecond,
      });
    }
    socket.touch();
    const key = laneKeyOf(frame);
    if (key === null) return await apply(socket, frame);
    // Entered synchronously — an `async` body runs to its first await on the call — so the lane
    // order is the order `sync-node.message` was called in, which is the order the bytes arrived.
    const lane = lanes.get(socket) ?? new FrameLanes();
    lanes.set(socket, lane);
    return await lane.run(key, () => apply(socket, frame));
  };
  return routeFrame;

  async function apply(socket: SyncSocket, frame: Frame): Promise<void> {
    switch (frame.type) {
      case 'hello': {
        // Before `skewed` is asked: the frame is the client's word on its build, and the upgrade
        // may have recorded none (a dial without `?build=` defaults to this node's own id).
        socket.sawHello(frame.buildId);
        socket.send({
          type: 'hello',
          v: PROTOCOL_VERSION,
          buildId: options.buildId,
          sessionId: socket.id,
          // The actor the upgrade resolved, so a client can render who the server thinks it is
          // rather than who it thinks it sent.
          actorId: socket.actorId,
          // The beat this node's REAL presence ttl and idle budget need. A client cannot read
          // either, and one beating on its own default under a shorter ttl is a false leave.
          ...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
        });
        if (socket.skewed) {
          socket.send({ type: 'update-available', v: PROTOCOL_VERSION, buildId: options.buildId });
        }
        return;
      }
      case 'subscribe': {
        if (frame.sid.length > MAX_SID_LENGTH) {
          throw new ProtocolVersionError({
            got: PROTOCOL_VERSION,
            expected: PROTOCOL_VERSION,
            detail: `subscribe.sid is ${frame.sid.length} characters; the limit is ${MAX_SID_LENGTH}`,
          });
        }
        if (frame.target.kind === 'channel') {
          const membershipSid = frame.target.membershipSid ?? frame.sid;
          if (membershipSid.length > MAX_SID_LENGTH)
            throw new ProtocolVersionError({
              got: PROTOCOL_VERSION,
              expected: PROTOCOL_VERSION,
              detail: 'membershipSid exceeds the sid limit',
            });
          if (frame.op === 'drop') {
            // Only the worker owns comparison registrations; this is not a membership drop.
            if (frame.target.eventPosition !== undefined) return;
            // The topic is the DECLARATION's to spell (`channel.topic(params)`), so a drop finds
            // it by the sid its add was answered under — never by re-deriving it from client data.
            const name = channelSids.topicOf(socket, frame.sid);
            if (name === undefined) return;
            channelSids.delete(socket, name);
            const shown = keepsRoster(options.hub.channelOf(name)?.channel);
            options.hub.unsubscribe(socket, name);
            if (presence && shown) await presence.seats.settle(socket, name);
            return;
          }
          // A seat this sid already names may be DENIED by this ask (a suspended seat re-decided):
          // the hub drops it, and the sid and the presence member must not outlive it.
          const held = channelSids.topicOf(socket, membershipSid);
          let name: Topic;
          let comparisonVerdict: ChannelEventsFrame['comparisonVerdict'];
          try {
            name = await options.hub.subscribeChannel(socket, frame.target, (verdict) => {
              comparisonVerdict = verdict;
            });
          } catch (error) {
            if (held !== undefined && !options.hub.topicsOf(socket).includes(held)) {
              channelSids.delete(socket, held);
              // The hub said so to whoever shows the room; the refusal is what this page is told.
              await presence?.seats.settle(socket, held).catch(() => undefined);
            }
            throw error;
          }
          // Not seated: the socket died while the guard was answering, and a presence member written
          // now is one no close will ever remove.
          if (socket.closed || !options.hub.topicsOf(socket).includes(name)) return;
          // A seat this socket already held makes the frame its beat, never a second join.
          const beat = channelSids.sidOf(socket, name) !== undefined;
          channelSids.set(socket, name, membershipSid);
          // SUSPENDED — nobody has decided it — and a roster is exactly what that withholds: asked in there.
          const { eventPosition } = frame.target;
          await joinPresence(
            socket,
            name,
            beat,
            eventPosition === undefined || comparisonVerdict === undefined
              ? undefined
              : { eventPosition, comparisonSid: frame.sid, comparisonVerdict },
          );
          return;
        }
        if (frame.op === 'drop') {
          // Scoped to this socket: a sid is client data, and an unscoped drop let one client
          // end another's live stream by guessing — or reusing — its id.
          options.registry.unsubscribe(socket.id, frame.sid);
          return;
        }
        await options.registry.subscribe({
          socket,
          name: frame.target.qid,
          input: frame.target.input,
          sid: frame.sid,
          cursor: frame.target.cursor,
          ...(frame.traceparent === undefined ? {} : { traceparent: frame.traceparent }),
          // A reply the socket refuses marks the subscription: it is seated and holds no rows, and
          // a patch sent to it would be folded onto nothing. The drain sends it the window whole.
          answer: (reply) => socket.send(reply),
        });
        return;
      }
      // Server-authored frames are never received from a client.
      case 'snapshot':
      case 'patch':
      case 'ack':
      case 'records':
      case 'events':
      case 'replay-gap':
      case 'reconnect':
      case 'update-available':
        return;
    }
  }
}
