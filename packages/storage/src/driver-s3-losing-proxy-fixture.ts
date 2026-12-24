// Single responsibility: a TCP proxy before a real S3 that loses a PUT, on the way in or its answer
// on the way out, which is what a dropped connection is to the client. Everything else passes.

export interface LosingProxy {
  readonly endpoint: string;
  /** Every PUT from now on: `request` never reaches the store, `answer` never comes back from it. */
  lose(what: 'request' | 'answer'): void;
  stop(): void;
}

interface Link {
  /** The connection to the store, once it is open; what came before it waits in `queued`. */
  up?: { write(chunk: Uint8Array): number; end(): void };
  readonly queued: Uint8Array[];
  deaf: boolean;
}

export function losingProxy(upstream: string): LosingProxy {
  const { hostname, port } = new URL(upstream);
  let losing: 'request' | 'answer' | undefined;
  const listener = Bun.listen<Link>({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open(socket) {
        const link: Link = { queued: [], deaf: false };
        socket.data = link;
        void Bun.connect({
          hostname,
          port: Number(port),
          socket: {
            open(up) {
              link.up = up;
              for (const chunk of link.queued.splice(0)) up.write(chunk);
            },
            data(_up, chunk) {
              if (link.deaf) socket.end();
              else socket.write(chunk);
            },
            close() {
              socket.end();
            },
          },
        }).catch(() => socket.end());
      },
      data(socket, chunk) {
        const link = socket.data;
        if (losing !== undefined && new TextDecoder().decode(chunk.subarray(0, 4)) === 'PUT ') {
          if (losing === 'request') return void socket.end();
          link.deaf = true;
        }
        if (link.up === undefined) link.queued.push(new Uint8Array(chunk));
        else link.up.write(chunk);
      },
      close(socket) {
        socket.data.up?.end();
      },
    },
  });
  return {
    endpoint: `http://127.0.0.1:${listener.port}`,
    lose: (what) => {
      losing = what;
    },
    stop: () => listener.stop(true),
  };
}
