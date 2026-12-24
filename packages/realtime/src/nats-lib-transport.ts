// Single responsibility: one `nats` connection owns ONE socket. The library's socket transport
// (`nats@2.29.3`, `lib/src/node_transport.js`) lets go of sockets without closing them, and then
// listens to them die; this file closes what it lets go of and stops it listening.
//
// The three ways it did, each measured:
//
// - `close()` returns at once while the dial is still waiting for the server's INFO — which is
//   exactly when a dial TIMES OUT. The socket connected later with nobody owning it.
// - `discard()`, called on the transport a new dial replaces, is an empty method.
// - `closed()` tells the client of every transport it ever made. The server ended the forgotten
//   socket as stale two minutes on, and that re-dialled a client whose connection was healthy; the
//   healthy socket was then the forgotten one. One slow dial became a storm that lasted until the
//   process restarted, every message delivered once per socket.
//
// Patched on the class and not handed in as a transport factory: the library keeps its factory in
// one module-wide slot that any other `connect()` in the process resets, and the next reconnect
// would read theirs. What changes for a client of the app's own is the same: no forgotten socket.

// why: a type only. The library dials with node:net, so its sockets are these; Bun's own `Socket`
// is another shape, and no Bun native reaches into a socket somebody else opened.
import type { Socket } from 'node:net';
import { NodeTransport } from 'nats/lib/src/node_transport';
import { TransportUnavailableError } from './errors';

/**
 * How long a forced disconnect waits for bytes already written to leave this process. The library
 * waits for the write callback with no bound, and a send buffer that filled up against a silent
 * network never gives it: the client then read as connected, and took publishes, until TCP itself
 * gave up a quarter of an hour later.
 */
export const DISCONNECT_FLUSH_MS = 1_000;

/** Transports the library is done with. Their socket is closed, and their end is nobody's news. */
const released = new WeakSet<NodeTransport>();

let owned = false;

/** Idempotent; called before every dial (`nats-lib-client.ts`). */
export function ownLibrarySockets(): void {
  if (owned) return;
  owned = true;
  const proto = NodeTransport.prototype;
  const { close, closed, dial, disconnect, startTLS, tlsFirst } = proto;

  /** A socket that connected after its dial was given up on is closed where it lands. */
  const landing = async <S extends Socket>(
    transport: NodeTransport,
    dialing: Promise<S>,
  ): Promise<S> => {
    const socket = await dialing;
    if (!released.has(transport)) return socket;
    socket.destroy();
    throw new TransportUnavailableError({
      transport: 'nats',
      reason: 'the dial connected after it had been given up on, and was closed',
    });
  };
  proto.dial = function (hp) {
    return landing(this, dial.call(this, hp));
  };
  proto.tlsFirst = function (hp) {
    return landing(this, tlsFirst.call(this, hp));
  };
  proto.startTLS = function () {
    return landing(this, startTLS.call(this));
  };

  proto.close = async function (error) {
    released.add(this);
    if (this.connected) await close.call(this, error);
    // Still dialling: destroyed here, which rejects the wait for INFO. With no socket yet, the
    // dial's own landing closes it.
    else (this.socket as Socket | undefined)?.destroy();
  };
  proto.discard = function () {
    void this.close();
  };

  proto.closed = async function () {
    const error = await closed.call(this);
    // Never answered for a released one: the library reads the answer as "the client's connection
    // dropped", and it is not the client's connection any more.
    if (released.has(this)) await new Promise<never>(() => undefined);
    return error;
  };

  proto.disconnect = function () {
    disconnect.call(this);
    const late = setTimeout(() => {
      // `close.call`, not `this.close()`: this one IS the client's connection, and its end is what
      // makes the client dial again.
      if (!this.isClosed) void close.call(this);
    }, DISCONNECT_FLUSH_MS);
    late.unref();
  };
}
