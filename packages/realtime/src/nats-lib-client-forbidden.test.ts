// A request the server denies this user and one it does not answer are two errors: the first is the
// same tomorrow, the second may pass. Against a scripted server, in the words a real one uses.

import { afterEach, expect, test } from 'bun:test';
import { TransportForbiddenError, TransportUnavailableError } from './errors';
import { openNatsClient } from './nats-lib-client';

const INFO = `INFO ${JSON.stringify({ server_id: 'x', version: '2.11.17', proto: 1, headers: true, max_payload: 1_048_576 })}\r\n`;
const DENIED = '$JS.API.STREAM.UPDATE.KV_a';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const clientOfADenyingServer = async () => {
  const server = Bun.listen<undefined>({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open: (socket) => void socket.write(INFO),
      data(socket, bytes) {
        const said = new TextDecoder().decode(bytes);
        if (said.includes('PING')) socket.write('PONG\r\n');
        if (said.includes(`PUB ${DENIED}`)) {
          socket.write(`-ERR 'Permissions Violation for Publish to "${DENIED}"'\r\n`);
        }
      },
    },
  });
  cleanups.push(() => server.stop(true));
  const client = await openNatsClient({
    url: `nats://127.0.0.1:${server.port}`,
    requestTimeoutMs: 200,
    onError: () => undefined,
  });
  cleanups.push(() => client.close());
  return client;
};

const refusalOf = (asked: Promise<unknown>): Promise<unknown> =>
  asked.then(
    () => undefined,
    (error: unknown) => error,
  );

test('a denied request is told apart from one nobody answered, under the code both always had', async () => {
  const client = await clientOfADenyingServer();
  const denied = await refusalOf(client.request(DENIED, new Uint8Array()));
  const silent = await refusalOf(client.request('$JS.API.STREAM.INFO.KV_a', new Uint8Array()));

  expect(denied).toBeInstanceOf(TransportForbiddenError);
  expect(silent).toBeInstanceOf(TransportUnavailableError);
  expect(silent).not.toBeInstanceOf(TransportForbiddenError);
  for (const refusal of [denied, silent]) {
    expect(refusal).toMatchObject({ code: 'X_TRANSPORT_UNAVAILABLE' });
  }
  expect(client.connected).toBe(true);
});
