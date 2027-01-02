// TEST-ONLY. One address in front of two servers, as a primary's name is around a failover: `to` is
// where the NEXT connection goes, and what is open stays where it was dialled until it is cut.

import type { Socket } from 'bun';

interface Link {
  readonly upstream: Promise<Socket<{ client: Socket<Link> }>>;
  /** Open, and nothing crosses it either way: a server gone with no word. */
  frozen: boolean;
}

export interface MovingAddress {
  readonly url: string;
  to: string;
  /** Where `to` leads once the next connection is dialled: a switch no other dial can overtake. */
  afterNext: string | undefined;
  /** How many connections were ever made, and to which of the two. */
  dials: number;
  /** Leaves every open connection half open; what is dialled after it works. */
  freeze(): void;
  /** Ends every open connection with no goodbye, as the node that held them would. */
  cut(): void;
  stop(): void;
}

/** `use` on the server's side, once it stands. A server that refuses the connection ends the client's. */
const upstreamOf = (client: Socket<Link>, use: (up: Socket<unknown>) => void): void =>
  void client.data.upstream.then(use, () => client.terminate());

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
        address.to = address.afterNext ?? address.to;
        address.afterNext = undefined;
        client.data = {
          frozen: false,
          upstream: Bun.connect<{ client: Socket<Link> }>({
            hostname,
            // A URL that names no port means Postgres' own.
            port: port === '' ? 5432 : Number(port),
            data: { client },
            socket: {
              data: ({ data }, bytes) => {
                if (!data.client.data.frozen) data.client.write(bytes);
              },
              close: ({ data }) => {
                if (!data.client.data.frozen) data.client.end();
              },
              error() {},
            },
          }),
        };
        upstreamOf(client, () => undefined);
      },
      data: (client, bytes) => {
        if (!client.data.frozen) upstreamOf(client, (up) => up.write(bytes));
      },
      close: (client) => {
        open.delete(client);
        upstreamOf(client, (up) => up.end());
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
    afterNext: undefined,
    dials: 0,
    freeze: () => {
      for (const client of open) client.data.frozen = true;
    },
    cut: () => {
      for (const client of [...open]) client.terminate();
    },
    stop: () => server.stop(true),
  };
  return address;
}
