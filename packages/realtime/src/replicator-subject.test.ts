// The tenant is the one token of a change's subject the app's data spells. NATS ends a subject at a
// space and a command at a line break, so an id holding either lost the change it was on.

import { afterAll, expect, test } from 'bun:test';
import type { ChangeEvent } from './changefeed';
import { NatsTransport } from './nats-transport';
import { changeSubject } from './replicator-subject';

const changeFor = (orgId: string | null): ChangeEvent => ({
  table: 'posts',
  op: 'insert',
  before: null,
  after: { id: 'p1' },
  lsn: '0/1',
  txid: '1',
  orgId,
  at: 0,
  write: null,
});

const ODD = [
  'Acme Corp',
  'Acme Corp Ltd',
  'acme\r\nPUB x 0',
  '',
  'a..b',
  '.a',
  'a.',
  'żółw',
  '*',
  '>',
];

test('an id a uuid, a slug or a dotted name spells is on the wire as it always was', () => {
  for (const id of ['org-1', '0193d9a4-7e2b-7c11-8000-0a1b2c3d4e5f', 'acme_eu', 'acme.eu'])
    expect(changeSubject(changeFor(id))).toBe(`x.change.posts.${id}`);
  expect(changeSubject(changeFor(null))).toBe('x.change.posts._');
});

test('any other id is one plain token, and no two share one', () => {
  const subjects = ODD.map((id) => changeSubject(changeFor(id)));
  for (const subject of subjects) expect(subject).toMatch(/^x\.change\.posts\.[\w-]+$/);
  expect(new Set(subjects).size).toBe(ODD.length);
});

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
