// The channel book's STATE: every answer the node can give a (re)subscribe ends `joining`. An
// up-to-date resume is answered with the frame at the cursor; an events channel with its roster.

import { describe, expect, test } from 'bun:test';
import { ChannelBook, type ChannelBookDeps, type ChannelMembership } from './client-channels';
import { RecordStore } from './record-store';
import {
  type ChannelEventsFrame,
  type ChannelRecordsFrame,
  PROTOCOL_VERSION,
  type SubscribeFrame,
} from './sync-protocol';

const orgFeed = {
  name: 'org-feed',
  catchUp: 'orgFeedCatchUp',
  topic: (params: Readonly<Record<'orgId', string>>) => `org-feed.${params.orgId}`,
};
const TOPIC = 'org-feed.o1';

function harness(catchUp: ChannelBookDeps['catchUp'] = async () => undefined) {
  const sent: SubscribeFrame[] = [];
  const store = new RecordStore();
  const book = new ChannelBook({
    store,
    send: (frame) => sent.push(frame),
    connected: () => true,
    catchUp,
    report: () => undefined,
  });
  const membership: ChannelMembership = book.hold(orgFeed, { orgId: 'o1' });
  return { book, store, sent, membership };
}

const records = (seq: number, rows = true): ChannelRecordsFrame => ({
  type: 'records',
  v: PROTOCOL_VERSION,
  channel: TOPIC,
  seq,
  epoch: 'e1',
  ...(rows ? { adopt: { posts: { p1: { id: 'p1', likes: seq } } } } : {}),
});

const event = (body: Record<string, string>) =>
  ({ type: 'events', v: PROTOCOL_VERSION, channel: TOPIC, event: body }) as const;

test('releasing a stale position recomputes state from the remaining comparisons', () => {
  const { book } = harness();
  const old = book.hold(orgFeed, { orgId: 'o1' }, { position: 'old' });
  book.gap({
    type: 'replay-gap',
    v: PROTOCOL_VERSION,
    channel: TOPIC,
    epoch: 'events',
    eventPosition: 'old',
  });
  const fresh = book.hold(orgFeed, { orgId: 'o1' }, { position: 'fresh' });
  book.event({
    ...event({}),
    event: { presence: 'sync', members: [] },
    eventPosition: 'fresh',
    comparisonVerdict: 'unchanged',
  });
  expect(fresh.state()).toBe('catching-up');
  old.release();
  expect(fresh.state()).toBe('live');
});

test('only a successful comparison for every held position permits live', () => {
  const { book, sent } = harness();
  const first = book.hold(orgFeed, { orgId: 'o1' }, { position: 'first' });
  book.hold(orgFeed, { orgId: 'o1' }, { position: 'second' });
  book.event({
    ...event({}),
    event: { presence: 'sync', members: [] },
    eventPosition: 'second',
    comparisonVerdict: 'unchanged',
  });
  expect(first.state()).toBe('joining');
  book.event({ ...event({ changed: 'true' }), eventPosition: 'first' });
  book.event(event({ presence: 'sync' }));
  book.records(records(1));
  expect(first.state()).toBe('joining');
  book.beat();
  expect(sent.slice(-2).map((frame) => frame.target)).toContainEqual(
    expect.objectContaining({ eventPosition: 'first' }),
  );
  book.event({
    ...event({}),
    event: { presence: 'sync', members: [] },
    eventPosition: 'first',
    comparisonVerdict: 'unchanged',
  });
  expect(first.state()).toBe('live');
});

for (const comparisonVerdict of ['changed', 'unknown'] as const) {
  test(`${comparisonVerdict} rosters invalidate only matching holders, once`, () => {
    const { book } = harness();
    const gaps: string[] = [];
    const held = book.hold(
      orgFeed,
      { orgId: 'o1' },
      { position: 'page', onGap: () => gaps.push('page') },
    );
    book.hold(orgFeed, { orgId: 'o1' }, { position: 'other', onGap: () => gaps.push('other') });
    const roster: ChannelEventsFrame = {
      ...event({}),
      event: { presence: 'sync', members: [] },
      eventPosition: 'page',
      comparisonVerdict,
    };
    book.event({ ...roster, eventPosition: 'unheld' });
    expect(gaps).toEqual([]);
    book.event(roster);
    book.event(roster);
    expect(gaps).toEqual(['page']);
    expect(held.state()).toBe('catching-up');
  });

  test(`a later ${comparisonVerdict} verdict invalidates a previously confirmed token`, () => {
    const { book } = harness();
    let gaps = 0;
    const held = book.hold(
      orgFeed,
      { orgId: 'o1' },
      {
        position: 'page',
        onGap: () => {
          gaps += 1;
        },
      },
    );
    const roster: ChannelEventsFrame = {
      ...event({}),
      event: { presence: 'sync', members: [] },
      eventPosition: 'page',
      comparisonVerdict: 'unchanged',
    };
    book.event(roster);
    expect(held.state()).toBe('live');
    expect(gaps).toBe(0);

    // A shared worker can compare this held token again without resetting the page's state.
    book.event({ ...roster, comparisonVerdict });
    expect({ gaps, state: held.state() }).toEqual({ gaps: 1, state: 'catching-up' });
    book.event(roster);
    book.event({ ...roster, comparisonVerdict });
    expect({ gaps, state: held.state() }).toEqual({ gaps: 1, state: 'catching-up' });
  });
}

test('a bare echoed position stays pending until an explicit verdict', () => {
  const { book, sent } = harness();
  let gaps = 0;
  const held = book.hold(
    orgFeed,
    { orgId: 'o1' },
    {
      position: 'page',
      onGap: () => {
        gaps += 1;
      },
    },
  );
  const roster: ChannelEventsFrame = {
    ...event({}),
    event: { presence: 'sync', members: [] },
    eventPosition: 'page',
  };
  book.event(roster);
  expect(held.state()).toBe('joining');
  book.beat();
  expect(sent.at(-1)?.target).toMatchObject({ eventPosition: 'page' });
  book.event({ ...roster, comparisonVerdict: 'unchanged' });
  expect(held.state()).toBe('live');
  expect(gaps).toBe(0);
});

test('offline holders compare every distinct page position and invalidate only its holders', () => {
  const sent: SubscribeFrame[] = [];
  const gaps: string[] = [];
  const book = new ChannelBook({
    store: new RecordStore(),
    connected: () => false,
    send: (frame) => sent.push(frame),
    catchUp: async () => undefined,
    report: () => undefined,
  });
  const old = book.hold(
    orgFeed,
    { orgId: 'o1' },
    { position: 'old', onGap: () => gaps.push('old') },
  );
  book.hold(orgFeed, { orgId: 'o1' }, { position: 'old', onGap: () => gaps.push('twin') });
  book.hold(orgFeed, { orgId: 'o1' }, { position: 'current', onGap: () => gaps.push('current') });
  book.resubscribe();
  expect(sent.map((frame) => frame.target)).toEqual([
    expect.objectContaining({ eventPosition: 'old' }),
    expect.objectContaining({ eventPosition: 'current' }),
  ]);
  const gap = {
    type: 'replay-gap',
    v: PROTOCOL_VERSION,
    channel: TOPIC,
    epoch: 'events',
    eventPosition: 'old',
  } as const;
  book.gap(gap);
  book.gap(gap);
  expect(gaps).toEqual(['old', 'twin']);
  expect(old.state()).toBe('catching-up');
});

test('an event never substitutes for the page read a positioned holder still displays', () => {
  const { book, sent } = harness();
  let gaps = 0;
  book.hold(
    orgFeed,
    { orgId: 'o1' },
    {
      position: 'page',
      onGap: () => {
        gaps += 1;
      },
    },
  );
  book.event({ ...event({ changed: 'true' }), eventPosition: 'unread' });
  book.offline();
  book.resubscribe();
  expect(sent.at(-1)?.target).toMatchObject({ eventPosition: 'page' });
  book.gap({
    type: 'replay-gap',
    v: PROTOCOL_VERSION,
    channel: TOPIC,
    epoch: 'events',
    eventPosition: 'page',
  });
  expect(gaps).toBe(1);
});

describe('a resubscribe whose cursor is already current', () => {
  test("goes live on the node's answer — the frame at the cursor — and changes nothing else", () => {
    const { book, store, sent, membership } = harness();
    book.records(records(1));
    book.records(records(2));
    expect(membership.state()).toBe('live');

    book.offline();
    book.resubscribe();
    expect(membership.state()).toBe('joining');
    expect(sent.at(-1)?.target).toMatchObject({ since: { epoch: 'e1', seq: 2 } });

    book.records(records(2, false));
    expect(membership.state()).toBe('live');
    expect(book.since(TOPIC)).toEqual({ epoch: 'e1', seq: 2 });
    expect(store.peek('posts', 'p1')).toEqual({ id: 'p1', likes: 2 });
  });

  test('tells its listeners once', () => {
    const { book, membership } = harness();
    book.records(records(1));
    book.offline();
    book.resubscribe();
    let told = 0;
    membership.onChange(() => {
      told += 1;
    });
    book.records(records(1, false));
    book.records(records(1, false));
    expect(told).toBe(1);
  });
});

describe('an events frame', () => {
  test('makes a JOINING channel live: the node only delivers one to a seated member', () => {
    const { book, membership } = harness();
    const seen: unknown[] = [];
    book.hold(orgFeed, { orgId: 'o1' }, { onEvent: (body) => seen.push(body) });
    expect(membership.state()).toBe('joining');
    book.event(event({ typing: 'alice' }));
    expect(membership.state()).toBe('live');
    expect(seen).toEqual([{ typing: 'alice' }]);
  });

  // What a node with NO presence registry answers every add and every beat on an events-only
  // channel with: an empty roster. It is the only answer such a channel ever gets.
  test('the empty roster of a node without presence is enough: joining → live, once', () => {
    const { book, membership } = harness();
    const rosters: unknown[] = [];
    book.hold(orgFeed, { orgId: 'o1' }, { onPresence: (roster) => rosters.push(roster) });
    let told = 0;
    membership.onChange(() => {
      told += 1;
    });
    const empty: ChannelEventsFrame = {
      type: 'events',
      v: PROTOCOL_VERSION,
      channel: TOPIC,
      event: { presence: 'sync', members: [], total: 0 },
    };
    book.event(empty);
    book.event(empty); // the next beat's answer
    expect(membership.state()).toBe('live');
    expect(told).toBe(1);
    expect(rosters).toHaveLength(2);
  });

  test('never ends a catch-up read early', async () => {
    let land: () => void = () => undefined;
    const { book, membership } = harness(
      () =>
        new Promise<undefined>((resolve) => {
          land = () => resolve(undefined);
        }),
    );
    book.gap({ type: 'replay-gap', v: PROTOCOL_VERSION, channel: TOPIC, epoch: 'e1' });
    expect(membership.state()).toBe('catching-up');
    book.event(event({ typing: 'alice' }));
    expect(membership.state()).toBe('catching-up');
    land();
    for (let turn = 0; turn < 4; turn += 1) await Promise.resolve();
    expect(membership.state()).toBe('live');
  });

  test('never revives a refused channel, nor one that is offline', () => {
    const refused = harness();
    refused.book.refused(`channel:${TOPIC}`, { code: 'X_TOPIC_FORBIDDEN' });
    refused.book.event(event({ typing: 'alice' }));
    expect(refused.membership.state()).toBe('failed');

    const offline = harness();
    offline.book.offline();
    offline.book.event(event({ typing: 'alice' }));
    expect(offline.membership.state()).toBe('offline');
  });
});

// Two holders passing ONE handlers object (a module-level const) are two holds: the first release
// dropped the topic under the second, whose events then stopped with no error on either side.
describe('two holders sharing one handlers object', () => {
  test('releasing one keeps the membership, and its handler, for the other', () => {
    const { book, sent, membership } = harness();
    const seen: unknown[] = [];
    const shared = { onEvent: (body: unknown) => seen.push(body) };
    const first = book.hold(orgFeed, { orgId: 'o1' }, shared);
    book.hold(orgFeed, { orgId: 'o1' }, shared);
    membership.release();
    first.release();
    first.release();
    expect(sent.filter((frame) => frame.op === 'drop')).toEqual([]);
    book.event(event({ kind: 'typing' }));
    expect(seen).toEqual([{ kind: 'typing' }]);
  });
});
