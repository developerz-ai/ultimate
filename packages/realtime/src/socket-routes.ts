// The engine's multiplexing: which port wants which channel topic and which live query, so the
// one socket carries ONE membership per topic and every server frame is ROUTED only to the ports
// that want it — never broadcast. It holds no socket; the engine hands it `send` and `post`.

import { CHANNEL_SID_PREFIX } from './client-channels';
import type { AttachedPort, PortMessage } from './socket-port';
import { encode, type Frame, PROTOCOL_VERSION, type SubscribeFrame } from './sync-protocol';

export interface RouterDeps {
  /** To the node, when the socket is up. */
  send(frame: Frame): void;
  post(attached: AttachedPort, message: PortMessage): void;
  port(id: number): AttachedPort | undefined;
  ports(): Iterable<AttachedPort>;
}

/** The frames the router routes; the engine keeps `hello`, `update-available` and `reconnect`. */
type RoutedFrame = Extract<
  Frame,
  { readonly type: 'snapshot' | 'patch' | 'ack' | 'records' | 'replay-gap' | 'events' }
>;

export class PortRouter {
  readonly #deps: RouterDeps;
  /**
   * Topic → the ports that want it, the add frame that joined it, and the epoch the node last
   * named for it — what a later port is told to re-read in.
   */
  readonly #topics = new Map<
    string,
    {
      readonly ports: Set<number>;
      add: SubscribeFrame;
      epoch: string | null;
      positions: Map<number, Set<string>>;
    }
  >();

  constructor(deps: RouterDeps) {
    this.#deps = deps;
  }

  /** A tab's `subscribe`: a channel membership, or a live query under a port-scoped sid. */
  subscribe(attached: AttachedPort, frame: SubscribeFrame): void {
    if (frame.target.kind === 'channel') {
      this.#channel(attached, frame);
      return;
    }
    if (frame.target.kind !== 'query') return;
    // Every tab mints its own sids; the engine's sid carries the port so two tabs never collide.
    const sid = `${attached.id}|${frame.sid}`;
    const rewritten: SubscribeFrame = { ...frame, sid };
    if (frame.op === 'add') attached.lives.set(sid, rewritten);
    else attached.lives.delete(sid);
    this.#deps.send(rewritten);
  }

  /** Release what a port held: its channel wants and its live registrations. */
  release(attached: AttachedPort): void {
    for (const topic of attached.topics) {
      const add = this.#topics.get(topic)?.add;
      if (add !== undefined) this.#leave(attached.id, topic, { ...add, op: 'drop' });
    }
    attached.topics.clear();
    for (const add of attached.lives.values()) this.#deps.send({ ...add, op: 'drop' });
    attached.lives.clear();
  }

  /** One server frame to the ports it belongs to. `data` is the frame as the socket carried it. */
  route(frame: RoutedFrame, data: string): void {
    switch (frame.type) {
      case 'snapshot':
      case 'patch':
        this.#toLive(frame.sid, (sid) => ({ ...frame, sid }));
        return;
      case 'ack': {
        const ref = frame.ref;
        if (ref.includes('|')) this.#toLive(ref, (local) => ({ ...frame, ref: local }));
        else if (this.#topics.has(ref)) this.#toTopic(ref, data);
        else for (const attached of this.#deps.ports()) this.#frame(attached, data);
        return;
      }
      case 'records':
      case 'replay-gap': {
        const held = this.#topics.get(`${CHANNEL_SID_PREFIX}${frame.channel}`);
        if (frame.type === 'replay-gap' && frame.eventPosition !== undefined) {
          for (const [id, positions] of held?.positions ?? []) {
            if (!positions.has(frame.eventPosition)) continue;
            const attached = this.#deps.port(id);
            if (attached !== undefined) this.#frame(attached, data);
          }
          return;
        }
        if (held !== undefined) held.epoch = frame.epoch;
        this.#toTopic(`${CHANNEL_SID_PREFIX}${frame.channel}`, data);
        return;
      }
      case 'events':
        if (frame.comparisonSid !== undefined) {
          if (frame.comparisonSid.includes('|')) this.#toLive(frame.comparisonSid, () => frame);
          else this.#toTopic(frame.comparisonSid, data);
          return;
        }
        this.#toTopic(`${CHANNEL_SID_PREFIX}${frame.channel}`, data);
        return;
    }
  }

  /**
   * Presence never resumes records. Each held page read still needs its own comparison: a
   * transient refusal may have left it unchecked, even if another tab already has a roster.
   */
  announce(): void {
    for (const [topic, { add, positions }] of this.#topics) {
      if (positions.size === 0) this.#deps.send(withoutSince(add));
      for (const [id, tokens] of positions) {
        for (const eventPosition of tokens) {
          if (add.target.kind !== 'channel') continue;
          const heartbeat = withoutSince(add);
          if (heartbeat.target.kind !== 'channel') continue;
          this.#deps.send({
            ...heartbeat,
            sid: `${id}|${topic}`,
            target: { ...heartbeat.target, eventPosition, membershipSid: topic },
          });
        }
      }
    }
  }

  /** The socket is gone: every membership goes with it; each tab resubscribes from its cursors. */
  clear(): void {
    this.#topics.clear();
    for (const attached of this.#deps.ports()) {
      attached.topics.clear();
      attached.lives.clear();
    }
  }

  /** One membership per topic across every port; the first `add` joins, the last leave drops. */
  #channel(attached: AttachedPort, frame: SubscribeFrame): void {
    if (frame.target.kind !== 'channel') return;
    const topic = frame.sid;
    const held = this.#topics.get(topic);
    const position = frame.target.kind === 'channel' ? frame.target.eventPosition : undefined;
    if (frame.op !== 'add') {
      if (position !== undefined) {
        // A page read was released, not the port's topic membership. Never forward this drop.
        const positions = held?.positions.get(attached.id);
        positions?.delete(position);
        if (positions?.size === 0) held?.positions.delete(attached.id);
        return;
      }
      attached.topics.delete(topic);
      this.#leave(attached.id, topic, frame);
      return;
    }
    attached.topics.add(topic);
    if (held === undefined) {
      const add =
        frame.target.kind === 'channel' && frame.target.eventPosition !== undefined
          ? {
              ...frame,
              sid: `${attached.id}|${frame.sid}`,
              target: { ...frame.target, membershipSid: topic },
            }
          : frame;
      const positions = new Map<number, Set<string>>();
      if (frame.target.kind === 'channel' && frame.target.eventPosition !== undefined)
        positions.set(attached.id, new Set([frame.target.eventPosition]));
      this.#topics.set(topic, { ports: new Set([attached.id]), add, epoch: null, positions });
      this.#deps.send(add);
      return;
    }
    if (held.ports.has(attached.id) && position === undefined) return;
    held.ports.add(attached.id);
    if (position !== undefined) {
      const positions = held.positions.get(attached.id) ?? new Set<string>();
      positions.add(position);
      held.positions.set(attached.id, positions);
    }
    // Repeat the seat without a records cursor, but validate this port's own page position on
    // the node: another tab's earlier add cannot describe what this page read.
    const add =
      position === undefined
        ? withoutSince(frame)
        : {
            ...frame,
            sid: `${attached.id}|${frame.sid}`,
            target: {
              kind: 'channel' as const,
              channel: frame.target.channel,
              params: frame.target.params,
              eventPosition: position,
              membershipSid: topic,
            },
          };
    held.add = add;
    this.#deps.send(add);
    // A beat is never answered with the `replay-gap` a fresh seat gets, so the engine says it.
    // With no epoch yet, the node's own answer to the first add is on its way and reaches this
    // port too.
    if (held.epoch === null || position !== undefined) return;
    const gap: Frame = {
      type: 'replay-gap',
      v: PROTOCOL_VERSION,
      channel: topic.slice(CHANNEL_SID_PREFIX.length),
      epoch: held.epoch,
    };
    this.#frame(attached, encode(gap));
  }

  #leave(id: number, topic: string, drop: SubscribeFrame): void {
    const held = this.#topics.get(topic);
    if (held === undefined) return;
    held.ports.delete(id);
    held.positions.delete(id);
    if (held.ports.size > 0) return;
    this.#topics.delete(topic);
    this.#deps.send({ ...withoutSince(drop), sid: topic });
  }

  #toLive(engineSid: string, rewrite: (localSid: string) => Frame): void {
    const bar = engineSid.indexOf('|');
    const attached = this.#deps.port(Number(engineSid.slice(0, bar)));
    if (attached !== undefined) this.#frame(attached, encode(rewrite(engineSid.slice(bar + 1))));
  }

  #toTopic(topic: string, data: string): void {
    for (const id of this.#topics.get(topic)?.ports ?? []) {
      const attached = this.#deps.port(id);
      if (attached !== undefined) this.#frame(attached, data);
    }
  }

  #frame(attached: AttachedPort, data: string): void {
    this.#deps.post(attached, { t: 'frame', data });
  }
}

/** Beats resume nothing; a joining port still needs its own application position checked. */
function withoutSince(add: SubscribeFrame, keepPosition = false): SubscribeFrame {
  if (add.target.kind !== 'channel') return add;
  const { since: _since, eventPosition, ...target } = add.target;
  return {
    ...add,
    target: {
      ...target,
      ...(keepPosition && eventPosition !== undefined ? { eventPosition } : {}),
    },
  };
}
