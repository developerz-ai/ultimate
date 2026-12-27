// A record type, a record key and a channel param are DATA: a frame naming one `__proto__` must
// carry it as a key, never lose it into the prototype of the map that holds it.

import { describe, expect, test } from 'bun:test';
import type { ChannelEventsFrame } from './channel-wire';
import type { AttachedPort, PortMessage } from './socket-port';
import { PortRouter } from './socket-routes';
import { decode, type SubscribeFrame } from './sync-protocol';
import { PROTOCOL_VERSION } from './wire-version';

const frame = (body: string): string =>
  `{"type":"records","v":${String(PROTOCOL_VERSION)},"channel":"org-feed.o1","seq":1,"epoch":"e1",${body}}`;

test('event positions round trip on events, gaps and joins, with legacy fields optional', () => {
  const bodies = [
    { type: 'events', channel: 'org-feed.o1', event: {} },
    { type: 'replay-gap', channel: 'org-feed.o1', epoch: 'events' },
    {
      type: 'subscribe',
      op: 'add',
      sid: 'channel:t',
      target: { kind: 'channel', channel: 'org-feed', params: {} },
    },
  ];
  for (const body of bodies) {
    for (const position of [undefined, 'opaque-token', '', null, 4, {}, 'x'.repeat(129)]) {
      const supplied = position === undefined ? {} : { eventPosition: position };
      const encoded = JSON.stringify({
        ...body,
        v: PROTOCOL_VERSION,
        ...(body.target === undefined ? supplied : { target: { ...body.target, ...supplied } }),
      });
      if (position !== undefined && position !== 'opaque-token') {
        expect(() => decode(encoded)).toThrow();
      } else {
        const decoded = decode(encoded);
        const target = decoded.type === 'subscribe' ? decoded.target : decoded;
        expect(target).toMatchObject(supplied);
        if (position === undefined) expect(Object.hasOwn(target, 'eventPosition')).toBe(false);
      }
    }
  }
});

test('comparison verdicts are optional but validated when present', () => {
  const roster: ChannelEventsFrame = {
    type: 'events',
    v: PROTOCOL_VERSION,
    channel: 'feed',
    event: { presence: 'sync', members: [] },
    eventPosition: 'page',
    comparisonSid: '1|channel:feed',
  };
  const legacy = decode(JSON.stringify(roster));
  if (legacy.type !== 'events') return expect.unreachable('not a legacy roster');
  expect(legacy).toEqual(roster);
  expect(Object.hasOwn(legacy, 'comparisonVerdict')).toBe(false);
  for (const comparisonVerdict of ['unchanged', 'changed', 'unknown'] as const) {
    const expected: ChannelEventsFrame = { ...roster, comparisonVerdict };
    const decoded = decode(JSON.stringify(expected));
    if (decoded.type !== 'events') return expect.unreachable('not a comparison roster');
    expect(decoded).toEqual(expected);
  }
  for (const comparisonVerdict of ['', 'current', null, 1, {}, []]) {
    expect(() => decode(JSON.stringify({ ...roster, comparisonVerdict }))).toThrow();
  }
});

test('comparison routing and membership identities survive decoding', () => {
  expect(
    decode(
      JSON.stringify({
        type: 'events',
        v: PROTOCOL_VERSION,
        channel: 'feed',
        event: {},
        eventPosition: 'page',
        comparisonSid: '1|channel:feed',
      }),
    ),
  ).toMatchObject({ comparisonSid: '1|channel:feed', eventPosition: 'page' });
  expect(
    decode(
      JSON.stringify({
        type: 'subscribe',
        v: PROTOCOL_VERSION,
        op: 'add',
        sid: '1|channel:feed',
        target: {
          kind: 'channel',
          channel: 'feed',
          params: {},
          eventPosition: 'page',
          membershipSid: 'channel:feed',
        },
      }),
    ),
  ).toMatchObject({ target: { membershipSid: 'channel:feed' } });
});

describe('decoding channel frames keyed by a prototype name', () => {
  test('adopt keeps a record TYPE named __proto__', () => {
    const decoded = decode(
      frame('"adopt":{"__proto__":{"p1":{"id":"p1"}},"posts":{"p2":{"id":"p2"}}}'),
    );
    if (decoded.type !== 'records') return expect.unreachable('not a records frame');
    expect(Object.keys(decoded.adopt ?? {})).toEqual(['__proto__', 'posts']);
    expect(Object.entries(decoded.adopt ?? {})[0]?.[1]).toEqual({ p1: { id: 'p1' } });
  });

  test('adopt keeps a record KEY named __proto__', () => {
    const decoded = decode(frame('"adopt":{"posts":{"__proto__":{"id":"x"},"p2":{"id":"p2"}}}'));
    if (decoded.type !== 'records') return expect.unreachable('not a records frame');
    const posts = Object.entries(decoded.adopt ?? {})[0]?.[1] ?? {};
    expect(Object.keys(posts)).toEqual(['__proto__', 'p2']);
    expect(Object.getPrototypeOf(posts)).toBeNull();
  });

  test('remove keeps a record TYPE named __proto__', () => {
    const decoded = decode(frame('"remove":{"__proto__":["p1"],"posts":["p2"]}'));
    if (decoded.type !== 'records') return expect.unreachable('not a records frame');
    expect(Object.keys(decoded.remove ?? {})).toEqual(['__proto__', 'posts']);
    expect(Object.entries(decoded.remove ?? {})[0]?.[1]).toEqual(['p1']);
  });

  test('a channel subscribe keeps a PARAM named __proto__', () => {
    const decoded = decode(
      `{"type":"subscribe","v":${String(PROTOCOL_VERSION)},"op":"add","sid":"channel:t","target":{"kind":"channel","channel":"org-feed","params":{"__proto__":"x","orgId":"o1"}}}`,
    );
    if (decoded.type !== 'subscribe' || decoded.target.kind !== 'channel') {
      return expect.unreachable('not a channel subscribe');
    }
    expect(Object.keys(decoded.target.params)).toEqual(['__proto__', 'orgId']);
  });
});

test('shared socket position gaps and comparison refusals belong only to asking tabs', () => {
  const sent: SubscribeFrame[] = [];
  const received = new Map<number, PortMessage[]>();
  const ports: AttachedPort[] = [1, 2, 3].map((id) => ({
    id,
    open: true,
    asked: true,
    unanswered: false,
    lastSeen: 0,
    pinged: false,
    topics: new Set<string>(),
    lives: new Map<string, SubscribeFrame>(),
    port: { postMessage: () => undefined, onmessage: null },
  }));
  const router = new PortRouter({
    send: (frame) => {
      if (frame.type === 'subscribe') sent.push(frame);
    },
    post: (port, message) => {
      const list = received.get(port.id) ?? [];
      list.push(message);
      received.set(port.id, list);
    },
    port: (id) => ports.find((port) => port.id === id),
    ports: () => ports,
  });
  const add = (position: string): SubscribeFrame => ({
    type: 'subscribe',
    v: PROTOCOL_VERSION,
    op: 'add',
    sid: 'channel:org-feed.o1',
    target: {
      kind: 'channel',
      channel: 'org-feed',
      params: { orgId: 'o1' },
      eventPosition: position,
    },
  });
  const first = ports[0] ?? expect.unreachable('first port');
  const second = ports[1] ?? expect.unreachable('second port');
  const third = ports[2] ?? expect.unreachable('third port');
  router.subscribe(first, add('current'));
  router.subscribe(second, add('stale'));
  const gap = {
    type: 'replay-gap',
    v: PROTOCOL_VERSION,
    channel: 'org-feed.o1',
    epoch: 'events',
    eventPosition: 'stale',
  } as const;
  router.route(gap, JSON.stringify(gap));
  expect(received.get(1)).toBeUndefined();
  expect(received.get(2)).toHaveLength(1);
  router.subscribe(third, add('current'));
  expect(received.get(3)).toBeUndefined();
  const ack = {
    type: 'ack',
    v: PROTOCOL_VERSION,
    ref: sent[1]?.sid ?? '',
    lsn: null,
    error: { code: 'X_TRANSPORT_UNAVAILABLE', cause: 'away', fix: 'x doctor' },
  } as const;
  router.route(ack, JSON.stringify(ack));
  expect(received.get(1)).toBeUndefined();
  expect(received.get(2)).toHaveLength(2);
  expect(received.get(3)).toBeUndefined();
  router.subscribe(second, add('older-island'));
  sent.length = 0;
  router.announce();
  expect(sent.map((frame) => [frame.sid, frame.target])).toEqual([
    ['1|channel:org-feed.o1', expect.objectContaining({ eventPosition: 'current' })],
    ['2|channel:org-feed.o1', expect.objectContaining({ eventPosition: 'stale' })],
    ['2|channel:org-feed.o1', expect.objectContaining({ eventPosition: 'older-island' })],
    ['3|channel:org-feed.o1', expect.objectContaining({ eventPosition: 'current' })],
  ]);
  received.clear();
  const roster: ChannelEventsFrame = {
    type: 'events',
    v: PROTOCOL_VERSION,
    channel: 'org-feed.o1',
    event: { presence: 'sync', members: [] },
    eventPosition: 'stale',
    comparisonSid: '2|channel:org-feed.o1',
    comparisonVerdict: 'changed',
  };
  const decoded = decode(JSON.stringify(roster));
  if (decoded.type !== 'events') return expect.unreachable('not a comparison roster');
  router.route(decoded, JSON.stringify(roster));
  expect(received.size).toBe(1);
  const message = received.get(2)?.[0];
  if (message?.t !== 'frame') return expect.unreachable('no comparison roster');
  const routed = decode(message.data);
  if (routed.type !== 'events') return expect.unreachable('not a routed comparison roster');
  expect(routed).toEqual(roster);
  received.clear();
  router.route(gap, JSON.stringify(gap));
  expect(received.get(2)).toHaveLength(1);
  expect(received.get(1)).toBeUndefined();
  const beforeDrop = sent.length;
  router.subscribe(second, { ...add('stale'), op: 'drop' });
  expect(sent).toHaveLength(beforeDrop);
  received.clear();
  router.route(gap, JSON.stringify(gap));
  expect(received.size).toBe(0);
  router.route({ ...gap, eventPosition: 'older-island' }, JSON.stringify(gap));
  expect(received.get(2)).toHaveLength(1);
  router.release(second);
  router.release(third);
  router.release(first);
  expect(sent.at(-1)).toMatchObject({ op: 'drop', sid: 'channel:org-feed.o1' });
});
