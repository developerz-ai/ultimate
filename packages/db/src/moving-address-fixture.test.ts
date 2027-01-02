// The relay the failover suites stand on: a server that refuses it is a closed connection to the
// client, as it would be without the relay, and never a rejection nobody holds.

import { expect, test } from 'bun:test';
import { movingAddress } from './moving-address-fixture';

/** Nothing of a user's can listen there, so it refuses whoever asks. */
const REFUSES = 'postgres://127.0.0.1:1';

test('a server that refuses the relay closes the client’s connection', async () => {
  const address = movingAddress('postgres://u@h/d', REFUSES);
  const closed = Promise.withResolvers<string>();
  const { hostname, port } = new URL(address.url);
  await Bun.connect({
    hostname,
    port: Number(port),
    socket: {
      open: (socket) => void socket.write('hello'),
      data() {},
      close: () => closed.resolve('closed'),
      error() {},
    },
  });
  expect(await closed.promise).toBe('closed');
  address.stop();
}, 3_000);
