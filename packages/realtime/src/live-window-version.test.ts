// A window has one version and every page on it holds that one: whatever read replaced its rows, a
// page that is open is told what moved, at once, and one that came while they moved is brought level.

import { beforeEach, describe, expect, test } from 'bun:test';
import { type Actor, ctxOf, userActor } from '@ultimat3/core';
import { from, type QueryPolicy, query, resetQueries, t } from '@ultimat3/query';
import { registerQuery } from '@ultimat3/query/loader';
import { applyPatches } from './apply-patches';
import { RingChangeBuffer } from './change-buffer';
import { type ChangeEvent, type ChangeOp, formatLsn } from './changefeed';
import type { LiveCursor } from './cursor';
import type { LiveRow } from './json';
import type { LiveQueryDefinition } from './live-contract';
import { liveQueryDefinition } from './live-definition';
import { LiveQueryRegistry } from './live-query';
import { SyncSocket, type WsLike } from './socket';
import { decode, type Frame } from './sync-protocol';
import { turns, untilTurn } from './turns-fixture';

interface Order extends LiveRow {
  readonly rank: number;
  readonly state: string;
  readonly owner: string;
}
const order = (id: string, rank: number, more: Partial<Order> = {}): Order => ({
  id,
  rank,
  state: 'open',
  owner: 'alice',
  ...more,
});

/** The database: a write lands here first, and its change is delivered when the test says so. */
let table: Order[] = [];
let position = 1;
/** Reads of it. */
let made = 0;

const commit = (op: ChangeOp, id: string, more: Partial<Order> = {}): ChangeEvent => {
  position += 1;
  const before = table.find((row) => row.id === id) ?? null;
  const after: Order | null =
    op === 'delete' ? null : order(id, before?.rank ?? 0, { ...before, ...more });
  table = [...table.filter((row) => row.id !== id), ...(after === null ? [] : [after])];
  const lsn = formatLsn(position);
  const facts = { txid: String(position), orgId: null, at: 1_000, write: null };
  return { table: 'orders', op, before, after, lsn, ...facts };
};

/** What the same read answers over HTTP now. */
const truth = (): readonly Order[] =>
  table
    .filter((row) => row.state === 'open')
    .sort((a, b) => a.rank - b.rank || (a.id < b.id ? -1 : 1));

const own: QueryPolicy = {
  kind: 'allow',
  label: 'order:read',
  permissions: [],
  children: [],
  run: ({ actor, row }) => {
    const owner: unknown = row === null || row === undefined ? null : Reflect.get(row, 'owner');
    if (owner === null || actor?.id === 'staff' || owner === actor?.id) return { allowed: true };
    return { allowed: false, code: 'X_FORBIDDEN', reason: 'not the owner' };
  },
};

const declare = () =>
  registerQuery(
    'orders',
    query({
      input: t.object({ room: t.string }),
      policy: own,
      live: true,
      sql: () =>
        from('orders', async () => {
          made += 1;
          return [...truth()];
        })
          .where({ state: 'open' })
          .orderBy('rank')
          .orderBy('id')
          .limit(50),
    }),
  );

let declared: ReturnType<typeof declare> | undefined;
/** One node: every node of an app serves the one query it declares. */
function node(): LiveQueryRegistry {
  declared ??= declare();
  const registry: LiveQueryRegistry = new LiveQueryRegistry({ source: new RingChangeBuffer() });
  const ctx = ctxOf({ role: 'sync', buildId: 'b' });
  return registry.register(liveQueryDefinition(declared, { ctx, lsn: () => registry.lastLsn }));
}

/** A node whose query reads or judges as `changed` says. */
const nodeWith = (
  changed: (definition: LiveQueryDefinition) => Partial<LiveQueryDefinition>,
): LiveQueryRegistry => {
  const registry = node();
  const definition = registry.definition('orders');
  if (definition === undefined) return expect.unreachable('orders is registered');
  return registry.register({ ...definition, ...changed(definition) });
};

let sockets = 0;
/** One open page: what it shows, folded from what its socket was sent, in the order it was sent. */
class Page {
  readonly frames: Frame[] = [];
  readonly socket: SyncSocket;
  constructor(
    readonly registry: LiveQueryRegistry,
    actor: Actor = userActor({ id: 'staff' }),
  ) {
    sockets += 1;
    const ws: WsLike = {
      send: (data) => {
        this.frames.push(decode(data));
        return data.length;
      },
      close: () => undefined,
      subscribe: () => undefined,
      unsubscribe: () => undefined,
      getBufferedAmount: () => 0,
    };
    const id = `s-${String(sockets)}`;
    this.socket = new SyncSocket({ ws, id, clientBuildId: 'b', serverBuildId: 'b', actor });
  }
  async open(cursor?: LiveCursor): Promise<this> {
    await this.registry.subscribe({
      socket: this.socket,
      name: 'orders',
      input: { room: 'r' },
      sid: 'one',
      answer: (frame) => this.socket.send(frame),
      ...(cursor === undefined ? {} : { cursor }),
    });
    return this;
  }
  get cursor(): LiveCursor | undefined {
    return this.registry.subscription(this.socket.id, 'one')?.cursor;
  }
  get types(): readonly string[] {
    return this.frames.map((frame) => frame.type);
  }
  get rows(): readonly LiveRow[] {
    let rows: readonly LiveRow[] = [];
    for (const frame of this.frames) {
      if (frame.type === 'snapshot') rows = frame.rows;
      if (frame.type === 'patch') rows = applyPatches(rows, frame.patches);
    }
    return rows;
  }
}

beforeEach(() => {
  resetQueries();
  declared = undefined;
  table = [order('a', 1), order('b', 2), order('c', 3)];
  position = 1;
});

/** One write each, by what it does to a page that shows a, b and c. */
const WRITES: Readonly<Record<string, () => ChangeEvent>> = {
  'a column of a row changed': () => commit('update', 'b', { owner: 'bob' }),
  'a row moved': () => commit('update', 'c', { rank: 0 }),
  'a row left the filter': () => commit('update', 'b', { state: 'closed' }),
  'a row was deleted': () => commit('delete', 'a'),
  'a row was added': () => commit('insert', 'd', { rank: 2 }),
};

describe('a page opened after a write and before its change', () => {
  test.each(Object.keys(WRITES))('leaves no open page without it: %s', async (name) => {
    const registry = node();
    const first = await new Page(registry).open();
    await registry.deliver(commit('update', 'a', { rank: 1 }));

    const change = WRITES[name]?.();
    if (change === undefined) return expect.unreachable(name);
    const second = await new Page(registry).open();
    expect(second.rows).toEqual(truth());
    // Told by the read that saw it, not at some later change: this one may be long in coming.
    expect(first.rows).toEqual(truth());

    await registry.deliver(change);
    expect(first.rows).toEqual(truth());
    expect(second.rows).toEqual(truth());
    // What moved, never the whole window again.
    expect(first.types.slice(1)).not.toContain('snapshot');
  });

  test('leaves none without it when the change is delivered while that page is read', async () => {
    const registry = node();
    const first = await new Page(registry).open();
    await registry.deliver(commit('update', 'a', { rank: 1 }));
    const change = commit('delete', 'b');
    const second = new Page(registry);
    await Promise.all([second.open(), registry.deliver(change)]);
    await turns(3);
    expect(first.rows).toEqual(truth());
    expect(second.rows).toEqual(truth());
  });

  test('shows each open page its own rows of it', async () => {
    const registry = node();
    const alice = await new Page(registry, userActor({ id: 'alice' })).open();
    const bob = await new Page(registry, userActor({ id: 'bob' })).open();
    await registry.deliver(commit('update', 'a', { rank: 1 }));
    commit('update', 'b', { owner: 'bob' });
    await new Page(registry).open();
    expect(alice.rows.map((row) => row.id)).toEqual(['a', 'c']);
    expect(bob.rows).toEqual([order('b', 2, { owner: 'bob' })]);
    expect(JSON.stringify(alice.frames.slice(1))).not.toContain('bob');
  });

  test('is no hole for a page that was away and comes back with its cursor', async () => {
    const registry = node();
    await new Page(registry).open();
    await registry.deliver(commit('update', 'a', { rank: 1 }));
    const away = await new Page(registry).open();
    const { cursor } = away;
    registry.unsubscribeSocket(away.socket.id);
    const change = commit('update', 'b', { state: 'closed' });
    await new Page(registry).open();

    const back = new Page(registry);
    back.frames.push(...away.frames);
    await back.open(cursor);
    expect(back.types.at(-1)).toBe('patch');
    expect(back.rows).toEqual(truth());
    await registry.deliver(change);
    expect(back.rows).toEqual(truth());
  });
});

test('a page that comes as the last one leaves is on the window the next change reaches', async () => {
  const held = Promise.withResolvers<void>();
  let read: Promise<void> | undefined;
  const registry = nodeWith((definition) => ({
    snapshot: async (asked) => {
      await read;
      return definition.snapshot(asked);
    },
  }));
  const first = await new Page(registry).open();
  read = held.promise;
  const second = new Page(registry);
  const opening = second.open();
  await turns(2);
  registry.unsubscribeSocket(first.socket.id);
  held.resolve();
  await opening;
  await registry.deliver(commit('delete', 'b'));
  expect(second.rows).toEqual(truth());
  expect(registry.subscriberCount(second.cursor?.qid ?? '')).toBe(1);
});

describe('a page that comes back', () => {
  /** A page that was on `registry` and left, with what it showed and its cursor. */
  const awayFrom = async (registry: LiveQueryRegistry) => {
    const page = await new Page(registry).open();
    const { cursor, frames } = page;
    registry.unsubscribeSocket(page.socket.id);
    return async (to: LiveQueryRegistry): Promise<Page> => {
      const back = new Page(to);
      back.frames.push(...frames);
      return await back.open(cursor);
    };
  };

  /** Two nodes at one position. */
  const two = async () => {
    const nodes = [node(), node()] as const;
    const first = commit('update', 'a', { rank: 1 });
    await Promise.all(nodes.map((each) => each.deliver(first)));
    return nodes;
  };

  test('after several changes is sent what they come to, in the order of the query', async () => {
    const registry = node();
    await new Page(registry).open();
    await registry.deliver(commit('update', 'a', { rank: 1 }));
    const back = await awayFrom(registry);
    // It came before a row that then moved ahead of it.
    await registry.deliver(commit('insert', 'd', { rank: 0 }));
    await registry.deliver(commit('update', 'c', { rank: -1 }));
    const page = await back(registry);
    expect(page.types.at(-1)).toBe('patch');
    expect(page.rows).toEqual(truth());
  });

  test('to another node, which stands where the first did and saw something else', async () => {
    const [here, there] = await two();
    await Promise.all([new Page(there).open(), new Page(here).open()]);
    // Read there and not here: committed, and its change still to come.
    const back = await awayFrom(here);
    const change = commit('delete', 'b');
    const other = await awayFrom(there);
    const reads = made;
    const page = await back(there);
    expect(page.rows).toEqual(truth());
    // Out of the window that node keeps level: nobody reads for it, and nobody pays.
    expect(made).toBe(reads);
    // The other way about, the row held here is one that page saw go: read, and not brought back.
    expect((await other(here)).rows).toEqual(truth());
    expect(made).toBe(reads + 1);
    await there.deliver(change);
    expect(page.rows).toEqual(truth());
  });

  // The names are the same and no read is made; the change that tells of the rest is on its way there.
  test.each([
    ['value', { owner: 'bob' }],
    ['order', { rank: 9 }],
  ])('to another node with the same rows in another %s', async (_, more) => {
    const [here, there] = await two();
    await new Page(there).open();
    const change = commit('update', 'a', more);
    await new Page(here).open();
    const back = await awayFrom(here);
    const reads = made;
    const page = await back(there);
    expect(made).toBe(reads);
    await there.deliver(change);
    expect(page.rows).toEqual(truth());
  });

  test('to another node that is behind it, and is not taken back to what was there', async () => {
    const [here, there] = await two();
    await new Page(there).open();
    await new Page(here).open();
    // Heard here, and on its way there: the window there still holds the row.
    const change = commit('delete', 'b');
    await here.deliver(change);
    const back = await awayFrom(here);
    const reads = made;
    const page = await back(there);
    expect(page.rows).toEqual(truth());
    expect(made).toBe(reads + 1);
    await there.deliver(change);
    expect(page.rows).toEqual(truth());
    // It has heard the change by now, so whoever comes next costs one read at most, however many come.
    const more = [await awayFrom(here), await awayFrom(here), await awayFrom(here)];
    const settled = made;
    for (const come of more) expect((await come(there)).rows).toEqual(truth());
    expect(made).toBeLessThanOrEqual(settled + 1);
  });

  test('to another node from one that had heard of no change yet: its cursor says nothing of when', async () => {
    const [here, there] = [node(), node()];
    await there.deliver(commit('update', 'a', { rank: 1 }));
    await new Page(there).open();
    const change = commit('delete', 'b');
    const page = await (await awayFrom(here))(there);
    expect(page.rows).toEqual(truth());
    await there.deliver(change);
    expect(page.rows).toEqual(truth());
  });
});

test('an actor who becomes another while its rows are judged is never sent the first one’s', async () => {
  const held = Promise.withResolvers<void>();
  const registry = nodeWith((definition) => ({
    visible: async (asked) => {
      const answer = await definition.visible(asked);
      if (asked.actor?.id === 'alice') await held.promise;
      return answer;
    },
  }));
  table = [order('a', 1), order('b', 2, { owner: 'bob' })];
  const page = new Page(registry, userActor({ id: 'alice' }));
  const opening = page.open();
  await turns(2);
  page.socket.actor = userActor({ id: 'bob' });
  held.resolve();
  await opening;
  expect(page.types).toEqual(['snapshot']);
  expect(page.rows.map((row) => row.id)).toEqual(['b']);
});

describe('a page whose rows were judged while the window moved', () => {
  test('is brought level at once, and never before its own answer', async () => {
    let release = (): void => undefined;
    let held: Promise<void> | undefined;
    const registry = nodeWith(() => ({
      visible: async (asked) => {
        if (asked.actor?.id === 'slow') await held;
        return true;
      },
    }));
    await new Page(registry).open();
    await registry.deliver(commit('update', 'a', { rank: 1 }));

    held = new Promise((resolve) => {
      release = resolve;
    });
    const slow = new Page(registry, userActor({ id: 'slow' }));
    const opening = slow.open();
    await turns(3);
    await registry.deliver(commit('delete', 'b'));
    release();
    await opening;
    await untilTurn(() => slow.frames.length > 1, 'the page is sent what moved');
    expect(slow.types).toEqual(['snapshot', 'snapshot']);
    expect(slow.rows).toEqual(truth());
    expect(slow.socket.desynced.size).toBe(0);
  });

  test('though another page is being read for meanwhile', async () => {
    const held: (() => void)[] = [];
    let judged = false;
    let hold = false;
    const registry = nodeWith((definition) => ({
      visible: async (asked) => {
        if (asked.actor?.id === 'slow') while (!judged) await turns(1);
        return true;
      },
      snapshot: async (asked) => {
        const answer = await definition.snapshot(asked);
        if (hold) await new Promise<void>((go) => held.push(go));
        return answer;
      },
    }));
    await new Page(registry).open();
    await registry.deliver(commit('update', 'a', { rank: 1 }));
    const slow = new Page(registry, userActor({ id: 'slow' }));
    const opening = slow.open();
    await turns(3);
    await registry.deliver(commit('delete', 'b'));
    // One more page asks, and its read is out as the slow one is seated behind.
    hold = true;
    const third = new Page(registry).open();
    await turns(2);
    judged = true;
    await opening;
    await untilTurn(() => slow.rows.length === truth().length, 'the page is sent what moved');
    expect(slow.rows).toEqual(truth());
    expect(slow.socket.desynced.size).toBe(0);
    // All of that while the other page's read was out.
    expect(held).toHaveLength(1);
    for (const go of held) go();
    await third;
  });

  test('is not sent its window twice for a change that moved nothing in it', async () => {
    const registry = node();
    await new Page(registry).open();
    await registry.deliver(commit('update', 'a', { rank: 1 }));
    // Not in the window, before or after.
    commit('insert', 'x', { state: 'closed' });
    const page = new Page(registry);
    await Promise.all([page.open(), registry.deliver(commit('update', 'x', { rank: 9 }))]);
    await turns(3);
    expect(page.types).toEqual(['snapshot']);
    expect(page.socket.desynced.size).toBe(0);
  });
});

test.each(['a change', 'a repair'])(
  'an actor who becomes another while %s is judged for it is shown nothing of the first one’s',
  async (what) => {
    let go = (): void => undefined;
    let held: Promise<void> | undefined;
    const registry = nodeWith((definition) => ({
      visible: async (asked) => {
        const answer = await definition.visible(asked);
        await held;
        return answer;
      },
    }));
    table = [order('a', 1), order('b', 2, { owner: 'bob' })];
    const page = await new Page(registry, userActor({ id: 'alice' })).open();
    if (what === 'a repair') page.socket.markDesynced('one');
    held = new Promise((resolve) => {
      go = resolve;
    });
    const judging = registry.deliver(commit('update', 'a', { rank: 5 }));
    await turns(2);
    page.socket.actor = userActor({ id: 'bob' });
    const said = page.frames.length;
    go();
    await registry.reauthorize(page.socket);
    await judging;
    await untilTurn(() => page.rows[0]?.id === 'b', 'the page is sent the rows of its new actor');
    expect(page.rows).toEqual([order('b', 2, { owner: 'bob' })]);
    expect(JSON.stringify(page.frames.slice(said))).not.toContain('"id":"a"');
  },
);

test('a page whose actor became another shows the new one its rows at once', async () => {
  const registry = node();
  table = [order('a', 1), order('b', 2, { owner: 'bob' })];
  const page = await new Page(registry, userActor({ id: 'alice' })).open();
  expect(page.rows.map((row) => row.id)).toEqual(['a']);
  page.socket.actor = userActor({ id: 'bob' });
  await registry.reauthorize(page.socket);
  await untilTurn(() => page.frames.length > 1, 'the page is sent the rows of its new actor');
  expect(page.rows.map((row) => row.id)).toEqual(['b']);
});
