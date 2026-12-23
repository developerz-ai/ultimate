// A change reaches the nodes whatever its tenant is called, against a real nats-server: the
// in-process bus delivers any subject, so nothing short of one can say. Skips without
// `TEST_NATS_URL`.

import { afterAll, describe, expect, test } from 'bun:test';
import type { ChangeEvent } from './changefeed';
import { NatsTransport } from './nats-transport';
import { changeSubject } from './replicator-subject';

const url = Bun.env['TEST_NATS_URL'];
/** In front of every subject here, so no other suite on this server hears one. */
const OWN = `subject${crypto.randomUUID().slice(0, 8)}`;
const OTHER = `${OWN}.other`;

const IDS = [
  'a'.repeat(4_100),
  'Acme Corp Ltd',
  `a 0\r\n\r\nPUB ${OTHER} 5\r\nhello\r\nPUB ${OWN}.x`,
];

const opened: NatsTransport[] = [];
const open = async (): Promise<NatsTransport> => {
  const bus = new NatsTransport({
    url: url ?? '',
    bucket: OWN,
    presenceBucket: 'first-use',
    onError: () => undefined,
  });
  opened.push(bus);
  await bus.connect();
  return bus;
};

afterAll(async () => {
  for (const bus of opened) await bus.close();
});

describe.skipIf(url === undefined)('a tenant id on a real nats-server', () => {
  for (const [index, id] of IDS.entries()) {
    test(`id ${index + 1}: its change arrives, alone, and the connection holds`, async () => {
      const [replicator, node] = [await open(), await open()];
      let reconnects = 0;
      replicator.onReconnect(() => {
        reconnects += 1;
      });
      const heard: string[] = [];
      const other: string[] = [];
      await node.subscribe(`${OWN}.x.change.>`, (payload) => heard.push(payload));
      await node.subscribe(OTHER, (payload) => other.push(payload));

      const change = { table: 'posts', orgId: id } as ChangeEvent;
      await replicator.publish(`${OWN}.${changeSubject(change)}`, 'the change');
      // real-clock: a real nats-server delivers, or hangs up, on its own time.
      await Bun.sleep(600);

      // Both: a drop still being redialled has not counted as a reconnect yet.
      const { connected } = replicator;
      expect({ heard, other, connected, reconnects }).toEqual({
        heard: ['the change'],
        other: [],
        connected: true,
        reconnects: 0,
      });
    });
  }
});
