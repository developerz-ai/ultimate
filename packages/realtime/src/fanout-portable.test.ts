// The in-process bus where NATS differs: a subscription is a subscription even when two share one
// handler, a message in flight is not for whoever subscribes while it is delivered, and what a
// server would not carry is said out loud on a bus that carries anything.

import { describe, expect, test } from 'bun:test';
import { installLogSink } from '@ultimat3/core';
import { InProcessTransport } from './fanout';
import { selectTransport } from './transport-env';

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

  const keep = (key: string, ttlMs: number) => (bus: InProcessTransport) =>
    bus.shared.put(key, 'ada', 'here', ttlMs);

  // `nats-kv.ts` refuses it, by the same rule: `shared-ttl.ts`.
  test('a presence key kept past what its bucket keeps is stored, and said once', async () => {
    const { lines } = await said(async (bus) => {
      await keep('presence.room', 60_001)(bus);
      expect(await bus.shared.touch('presence.room', 'ada', 60_001)).toBe(true);
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: 'warn', msg: 'fake.realtime.ttl' });
    expect(String(lines[0]?.['cause'])).toContain('60000 ms at most');
  });

  test.each([
    ['presence.room', 'presenceTtlMs: 86400001 where the bus is built'],
    ['channel-position:chat', 'NATS_RETAINED_KV_BUCKET'],
  ])('the fix for %s names what decides that key’s limit', async (key, knob) => {
    const { lines } = await said(keep(key, 86_400_001));
    expect(lines).toHaveLength(1);
    expect(String(lines[0]?.['fix'])).toContain(knob);
    // The limit of a position is its bucket's own: the presence TTL raises nothing there.
    expect(String(lines[0]?.['fix']).includes('presenceTtlMs')).toBe(key === 'presence.room');
  });

  test.each([
    ['a presence key at the limit', 'presence.room', 60_000],
    ['a channel position, in a bucket of its own', 'channel-position:chat', 86_400_000],
    ['what a device holds, which no stream age is asked about', 'device.open."/d"', 600_000],
  ])('%s is not', async (_what, key, ttlMs) => {
    const { lines } = await said(keep(key, ttlMs));
    expect(lines).toEqual([]);
  });

  test('a bus built for a longer presence TTL keeps that one in silence', async () => {
    const lines: string[] = [];
    const release = installLogSink((line) => lines.push(line));
    try {
      const { transport } = selectTransport({}, { presenceTtlMs: 120_000 });
      await transport.shared.put('presence.room', 'ada', 'here', 120_000);
      expect(lines).toEqual([]);
      await transport.shared.put('presence.room', 'ada', 'here', 120_001);
      expect(lines).toHaveLength(1);
    } finally {
      release();
    }
  });
});
