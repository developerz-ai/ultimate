// Every change over a real NATS server, whatever its tenant is called: a space or a line break in an
// id would end the subject or the command it is on.
//
// Skips unless TEST_NATS_URL names a server (`docker/test-services.env`).

import { afterAll, expect, test } from 'bun:test';
import { NatsTransport } from './nats-transport';
import { changeSubject } from './replicator-subject';
import { changeFor, ODD } from './replicator-subject-fixture';

const url = Bun.env['TEST_NATS_URL'];
const opened: NatsTransport[] = [];
afterAll(async () => {
  for (const bus of opened) await bus.close();
});

test.skipIf(url === undefined)(
  'live · every change arrives, whatever its tenant is called',
  async () => {
    const app = `subject${crypto.randomUUID().slice(0, 8)}`;
    const open = (): NatsTransport => {
      const bus = new NatsTransport({ url: url ?? '', bucket: app, app, onError: () => undefined });
      opened.push(bus);
      return bus;
    };
    const [replicator, node] = [open(), open()];
    let drops = 0;
    replicator.onReconnect(() => {
      drops += 1;
    });
    const heard: string[] = [];
    await node.subscribe('x.change.>', (payload) => heard.push(payload));
    for (const id of ODD)
      await replicator.publish(changeSubject(changeFor(id)), JSON.stringify(id));
    // real-clock: a real nats-server delivers on its own time, not this process's
    for (let poll = 0; poll < 80 && heard.length < ODD.length; poll += 1) await Bun.sleep(25);
    expect(heard).toEqual(ODD.map((id) => JSON.stringify(id)));
    expect(drops).toBe(0);
  },
);
