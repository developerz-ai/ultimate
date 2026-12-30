// TEST-ONLY. One address in front of two servers, as a primary's name is around a failover: `to` is
// where the NEXT connection goes, and what is open stays where it was dialled until it is cut.

import type { Socket } from 'bun';

interface Link {
  readonly upstream: Promise<Socket<{ client: Socket<Link> }>>;
}

export interface MovingAddress {
  readonly url: string;
  to: string;
  /** How many connections were ever made, and to which of the two. */
  dials: number;
  /** Ends every open connection with no goodbye, as the node that held them would. */
  cut(): void;
  stop(): void;
}

/** `first` is where it leads now; `login` names the user, the password and the database. */
export function movingAddress(login: string, first: string): MovingAddress {
  const open = new Set<Socket<Link>>();
  const server = Bun.listen<Link>({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open(client) {
        address.dials += 1;
        open.add(client);
        const { hostname, port } = new URL(address.to);
        client.data = {
          upstream: Bun.connect<{ client: Socket<Link> }>({
            hostname,
            port: Number(port),
            data: { client },
            socket: {
              data: (socket, bytes) => void socket.data.client.write(bytes),
              close: (socket) => void socket.data.client.end(),
              error() {},
            },
          }),
        };
      },
      data: (client, bytes) => void client.data.upstream.then((up) => up.write(bytes)),
      close: (client) => {
        open.delete(client);
        void client.data.upstream.then((up) => up.end());
      },
      error() {},
    },
  });
  const url = new URL(login);
  url.hostname = '127.0.0.1';
  url.port = String(server.port);
  const address: MovingAddress = {
    url: url.href,
    to: first,
    dials: 0,
    cut: () => {
      for (const client of [...open]) client.terminate();
    },
    stop: () => server.stop(true),
  };
  return address;
}
