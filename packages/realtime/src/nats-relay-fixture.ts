// A TCP relay in front of a real nats-server, so a live test can break ONE connection without
// touching the server: the container is shared, and stopping it is not a test file's to do.
//
// Three breaks, because they are three different outages. `cut()` ends every relayed connection
// the way a partition with a reset does, and what was in flight is lost. `hold()` is the silent
// network: every socket stays open and accepting and no byte crosses — until `release()`, when the
// held bytes arrive LATE on the same connections, because TCP retransmits and resets nothing.
// `inject()` writes bytes the client's parser cannot frame, as if the server had sent them. A
// `-fixture.ts` file is test material and is excluded from the package tarball.
//
// `release()` used to end the held connections ("the next dial is clean"). No network does that,
// and it hid the storm `nats-lib-transport.ts` ends: a dial that timed out completed later, and
// nobody owned its socket.

import { parseNatsUrl } from './nats-client';

interface Socket {
  write(bytes: Uint8Array): number;
  end(): void;
}

interface Leg {
  /** The far side of this connection, once it is open. */
  peer: Socket | undefined;
  /** Bytes for the server that arrived before the far side opened, or while held. */
  readonly toServer: Uint8Array[];
  /** Bytes for the client, while held. */
  readonly toClient: Uint8Array[];
}

/** The verb that opens a published message, where a line begins. */
const PUBLISH = /(?:^|\r\n)H?PUB /g;

export interface NatsRelay {
  readonly port: number;
  /** Connections clients hold open through the relay right now: the sockets nobody closed. */
  readonly open: number;
  /** Connections accepted since the relay started. */
  readonly accepted: number;
  /** Messages clients published through it, a KV write, a KV read and an ack among them. */
  readonly published: number;
  /** End every relayed connection — both halves, no goodbye. Bytes held at that moment are lost. */
  cut(): void;
  /** Go silent: sockets stay open, a new one is accepted, and no byte crosses either way. */
  hold(): void;
  /** Forward again: every held byte arrives late, in order, on the connection it was sent on. */
  release(): void;
  /** Write `bytes` to every relayed client as if the server had sent them: a corrupt frame. */
  inject(bytes: Uint8Array): void;
  stop(): void;
}

export async function relayTo(
  host: string,
  port: number,
  /** Listen on this port rather than a fresh one: a relay "restarted" where the client dials. */
  listenOn = 0,
): Promise<NatsRelay> {
  const clients = new Map<Socket, Leg>();
  let held = false;
  let accepted = 0;
  let published = 0;
  const flush = (client: Socket, leg: Leg): void => {
    if (held) return;
    if (leg.peer !== undefined) for (const bytes of leg.toServer.splice(0)) leg.peer.write(bytes);
    for (const bytes of leg.toClient.splice(0)) client.write(bytes);
  };
  const listener = Bun.listen<Leg>({
    hostname: '127.0.0.1',
    port: listenOn,
    socket: {
      open(client) {
        const leg: Leg = { peer: undefined, toServer: [], toClient: [] };
        client.data = leg;
        clients.set(client, leg);
        accepted += 1;
        // Not awaited: `open` is synchronous, and the server speaks first (INFO) once this lands.
        void Bun.connect<undefined>({
          hostname: host,
          port,
          socket: {
            open(upstream) {
              // The client left while this was dialling: nothing would ever end the far half.
              if (!clients.has(client)) {
                upstream.end();
                return;
              }
              leg.peer = upstream;
              flush(client, leg);
            },
            data(_upstream, bytes) {
              // Copied: the runtime reuses the chunk's buffer once this handler returns.
              leg.toClient.push(Uint8Array.from(bytes));
              flush(client, leg);
            },
            close() {
              client.end();
            },
            error() {
              client.end();
            },
          },
        }).catch(() => client.end());
      },
      data(client, bytes) {
        published += Buffer.from(bytes).toString('latin1').match(PUBLISH)?.length ?? 0;
        client.data.toServer.push(Uint8Array.from(bytes));
        flush(client, client.data);
      },
      close(client) {
        clients.delete(client);
        client.data.peer?.end();
      },
    },
  });
  return {
    port: listener.port,
    get open() {
      return clients.size;
    },
    get accepted() {
      return accepted;
    },
    get published() {
      return published;
    },
    cut: () => {
      for (const [client, leg] of [...clients]) {
        leg.toServer.length = 0;
        leg.toClient.length = 0;
        client.end();
      }
    },
    hold: () => {
      held = true;
    },
    release: () => {
      held = false;
      for (const [client, leg] of [...clients]) flush(client, leg);
    },
    inject: (bytes) => {
      for (const client of clients.keys()) client.write(bytes);
    },
    stop: () => listener.stop(true),
  };
}

/** `url`, re-pointed at a relay on loopback — credentials kept, since the relay forwards them. */
export function throughRelay(url: string, relayPort: number): string {
  const target = parseNatsUrl(url);
  const credentials =
    target.token !== undefined
      ? `${encodeURIComponent(target.token)}@`
      : target.user !== undefined && target.pass !== undefined
        ? `${encodeURIComponent(target.user)}:${encodeURIComponent(target.pass)}@`
        : '';
  return `nats://${credentials}127.0.0.1:${relayPort}`;
}
