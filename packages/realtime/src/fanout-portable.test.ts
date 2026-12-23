// The in-process bus where NATS differs: a subscription is a subscription even when two share one
// handler, a message in flight is not for whoever subscribes while it is delivered, and what a
// server would not carry is said out loud on a bus that carries anything.

import { describe, expect, test } from 'bun:test';
import { installLogSink } from '@ultimat3/core';
import { InProcessTransport } from './fanout';

describe('InProcessTransport subscriptions', () => {
  test('one handler subscribed twice is two subscriptions, each ended on its own', async () => {
    const bus = new InProcessTransport();
    let heard = 0;
    const handler = (): void => {
      heard += 1;
    };
    const first = await bus.subscribe('a.b', handler);
    const second = await bus.subscribe('a.b', handler);
    await bus.publish('a.b', 'x');
    expect(heard).toBe(2);
    first.unsubscribe();
    first.unsubscribe();
    await bus.publish('a.b', 'x');
    expect(heard).toBe(3);
    second.unsubscribe();
    expect(bus.subjectCount).toBe(0);
  });

  test('a subscriber added while a message is delivered hears the next one, not that one', async () => {
    const bus = new InProcessTransport();
    const heard: string[] = [];
    let added = false;
    await bus.subscribe('a.b', (payload) => {
      if (added) return;
      added = true;
      void bus.subscribe('a.b', (inner) => heard.push(`same subject ${inner}`));
      void bus.subscribe('a.*', (inner) => heard.push(`new pattern ${inner}`));
      heard.push(payload);
    });
    await bus.publish('a.b', 'one');
    expect(heard).toEqual(['one']);
    await bus.publish('a.b', 'two');
    expect(heard).toEqual(['one', 'same subject two', 'new pattern two']);
  });

  test('one removed while a message is delivered does not hear it', async () => {
    const bus = new InProcessTransport();
    const heard: string[] = [];
    const subs = [await bus.subscribe('a', () => subs[1]?.unsubscribe())];
    subs.push(await bus.subscribe('a', () => heard.push('late')));
    await bus.publish('a', 'x');
    expect(heard).toEqual([]);
  });
});

describe('what a NATS server would not carry', () => {
  const said = async (publish: (bus: InProcessTransport) => Promise<void>) => {
    const lines: Record<string, unknown>[] = [];
    const release = installLogSink((line) => lines.push(JSON.parse(line)));
    const heard: string[] = [];
    try {
      const bus = new InProcessTransport();
      await bus.subscribe('>', (_payload, subject) => heard.push(subject));
      await publish(bus);
      await publish(bus);
    } finally {
      release();
    }
    return {
      heard: heard.length,
      lines: lines.filter((l) => String(l['msg']).startsWith('fake.')),
    };
  };

  test('a payload past the 1 MiB a server takes is delivered, and said once', async () => {
    const { heard, lines } = await said((bus) => bus.publish('big.one', 'é'.repeat(600 << 10)));
    expect(heard).toBe(2);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: 'warn', msg: 'fake.realtime.payload' });
    expect(String(lines[0]?.['cause'])).toContain('1228800 bytes');
  });

  test('a payload under it is not', async () => {
    const { lines } = await said((bus) => bus.publish('big.two', 'x'.repeat(1 << 20)));
    expect(lines).toEqual([]);
  });

  test.each([
    ['a space', 'spaced.a b'],
    ['a line break', 'broken.a\r\nPUB x 0'],
    ['an empty token', 'emptied..a'],
    ['a trailing dot', 'trailing.'],
  ])('a subject with %s is delivered, and said once', async (_what, subject) => {
    const { heard, lines } = await said((bus) => bus.publish(subject, 'x'));
    expect(heard).toBe(2);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: 'warn', msg: 'fake.realtime.subject' });
    // Whatever broke the subject never reaches a log line raw.
    expect(String(lines[0]?.['cause'])).not.toContain(subject);
  });

  test('every subject the framework spells is silent', async () => {
    const { lines } = await said(async (bus) => {
      for (const subject of ['x.change.posts.org-1', 'x.change.-tail', 'x.channel.chat.żółw'])
        await bus.publish(subject, 'x');
    });
    expect(lines).toEqual([]);
  });
});
