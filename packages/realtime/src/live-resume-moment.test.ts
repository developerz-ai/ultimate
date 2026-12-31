// A page that comes back while its window is being read. The rows, their version and what is retained
// for pages that are away move one after the other, a few promises apart: at whichever of those
// moments a page comes, it ends on the rows the read returned, with no later change to say so.

import { beforeEach, describe, expect, test } from 'bun:test';
import { ctxOf, systemClock, userActor } from '@ultimat3/core';
import { from, type QueryPolicy, query, resetQueries, t } from '@ultimat3/query';
import { registerQuery } from '@ultimat3/query/loader';
import { applyPatches } from './apply-patches';
import { RingChangeBuffer } from './change-buffer';
import { type ChangeEvent, formatLsn } from './changefeed';
import type { LiveCursor } from './cursor';
import type { LiveRow } from './json';
import { liveQueryDefinition } from './live-definition';
import { LiveQueryRegistry } from './live-query';
import { SyncSocket, type WsLike } from './socket';
import { decode } from './sync-protocol';
import { microtasks, turns } from './turns-fixture';

const everybody: QueryPolicy = {
  kind: 'allow',
  label: 'order:read',
  permissions: [],
  children: [],
  run: () => ({ allowed: true }),
};

beforeEach(() => resetQueries());

/** One node over a table of its own, whose reads and whose slow reader wait until they are let go. */
function world(by: 'id' | 'rank' = 'id', seen?: ReadonlySet<string>) {
  let table: readonly LiveRow[] = ['a', 'b', 'c'].map((id, rank) => ({ id, rank }));
  let position = 1;
  let reading: Promise<void> | undefined;
  let judging: Promise<void> | undefined;
  resetQueries();
  const target = registerQuery(
    'orders',
    query({
      input: t.object({}),
      policy: everybody,
      live: true,
      sql: () =>
        from('orders', async () => [...table])
          .orderBy(by)
          .limit(50),
    }),
  );
  const registry: LiveQueryRegistry = new LiveQueryRegistry({ source: new RingChangeBuffer() });
  const ctx = ctxOf({ role: 'sync', buildId: 'b' });
  const definition = liveQueryDefinition(target, { ctx, lsn: () => registry.lastLsn });
  registry.register({
    ...definition,
    snapshot: async (asked) => {
      await reading;
      return definition.snapshot(asked);
    },
    visible: async (asked) => {
      if (asked.actor?.id === 'slow') await judging;
      if (asked.actor?.id === 'some' && seen?.has(asked.row.id) !== true) return false;
      return definition.visible(asked);
    },
  });
  let sockets = 0;
  /** A page that opens the window, or comes back to it with what it `held`. */
  const page = async (
    held: { readonly rows: readonly LiveRow[]; readonly cursor?: LiveCursor } = { rows: [] },
    who = 'staff',
  ) => {
    let { rows } = held;
    const orders: string[] = [];
    const kinds: string[] = [];
    sockets += 1;
    const ws: WsLike = {
      send: (data) => {
        const frame = decode(data);
        if (frame.type === 'snapshot') rows = frame.rows;
        if (frame.type === 'patch') rows = applyPatches(rows, frame.patches);
        kinds.push(frame.type);
        orders.push(rows.map((row) => row.id).join(''));
        return data.length;
      },
      close: () => undefined,
      subscribe: () => undefined,
      unsubscribe: () => undefined,
      getBufferedAmount: () => 0,
    };
    const id = `s-${String(sockets)}`;
    const actor = userActor({ id: who });
    const socket = new SyncSocket({ ws, id, clientBuildId: 'b', serverBuildId: 'b', actor });
    const { cursor } = held;
    const more = cursor === undefined ? {} : { cursor };
    const answer = (frame: Parameters<SyncSocket['send']>[0]) => socket.send(frame);
    await registry.subscribe({ socket, name: 'orders', input: {}, sid: 'one', answer, ...more });
    return {
      shown: () => rows.map((row) => row.id),
      rows: () => rows,
      /** What it showed after each frame. */
      orders,
      kinds,
      leave: () => {
        const last = registry.subscription(id, 'one')?.cursor;
        registry.unsubscribeSocket(id);
        return { rows, ...(last === undefined ? {} : { cursor: last }) };
      },
    };
  };
  const held = () => {
    let go = (): void => undefined;
    const until = new Promise<void>((resolve) => {
      go = resolve;
    });
    return { until, go: () => go() };
  };
  return {
    registry,
    page,
    truth: () => table.map((row) => row.id),
    write: (id: string, op: ChangeEvent['op'] = 'delete'): ChangeEvent => {
      position += 1;
      const before = { id };
      if (op !== 'update') table = table.filter((row) => row.id !== id);
      if (op === 'insert') table = [...table, before];
      // Of now: a page whose last change is old is sent the window whole, and resumes nothing.
      const at = systemClock.now().getTime();
      const facts = { txid: String(position), orgId: null, at, write: null };
      const after = op === 'delete' ? null : before;
      return { table: 'orders', op, before, after, lsn: formatLsn(position), ...facts };
    },
    /** The whole table replaced, told of as a write of one of its rows. */
    become: (next: readonly LiveRow[]): ChangeEvent => {
      position += 1;
      const gone = table.find((row) => !next.some(({ id }) => id === row.id));
      table = next;
      const [after = null] = next;
      const at = systemClock.now().getTime();
      const facts = { txid: String(position), orgId: null, at, write: null, table: 'orders' };
      return after === null
        ? { ...facts, op: 'delete', before: gone ?? null, after, lsn: formatLsn(position) }
        : { ...facts, op: 'insert', before: null, after, lsn: formatLsn(position) };
    },
    holdReads: () => {
      const { until, go } = held();
      reading = until;
      return go;
    },
    holdSlow: () => {
      const { until, go } = held();
      judging = until;
      return go;
    },
  };
}
type World = ReturnType<typeof world>;

/** What makes the node read the window, once `b` is gone from the table. */
const READS: Readonly<Record<string, (at: World, change: ChangeEvent) => Promise<unknown>>> = {
  'a change': ({ registry }, change) => registry.deliver(change),
  'a truncate': ({ registry }, change) =>
    registry.deliver({ ...change, op: 'truncate', before: null }),
  'a repair': ({ registry }) => {
    registry.invalidate();
    return registry.repairMarked();
  },
  'a page that opens': ({ page }) => page(),
};

describe.each(['with another page on it', 'with one still on its way to it'])(
  'a window %s',
  (company) => {
    test.each(Object.keys(READS))(
      'read for %s brings a page that comes back level',
      async (why) => {
        // Below none, the page sets off first and the read answers so many promises later.
        for (let moment = -30; moment < 30; moment += 1) {
          const at = world();
          const first = await at.page();
          await at.registry.deliver(at.write('a', 'update'));
          const away = await at.page();
          const slow = at.holdSlow();
          const other =
            company === 'with another page on it' ? undefined : at.page(undefined, 'slow');
          await turns(1);
          if (other !== undefined) first.leave();
          const held = away.leave();
          const read = at.holdReads();
          const working = READS[why]?.(at, at.write('b'));
          await turns(1);
          if (moment >= 0) read();
          await microtasks(moment);
          const coming = at.page(held);
          await microtasks(-moment);
          read();
          const back = await coming;
          await working;
          slow();
          const beside = other === undefined ? first : await other;
          await turns(3);
          const shown = { back: back.shown(), beside: beside.shown() };
          expect({ moment, ...shown }).toEqual({ moment, back: at.truth(), beside: at.truth() });
        }
      },
    );
  },
);

test('a page that comes back shows no row out of place, at whichever moment of a read', async () => {
  const wrong: string[] = [];
  for (let moment = -30; moment < 30; moment += 1) {
    const at = world();
    await at.page();
    await at.registry.deliver(at.write('b'));
    const held = (await at.page()).leave();
    // Kept for pages that are away; the one before it all is not, until its read has told of it.
    await at.registry.deliver(at.write('b', 'insert'));
    const read = at.holdReads();
    const working = at.registry.deliver(at.write('0', 'insert'));
    await turns(1);
    if (moment >= 0) read();
    await microtasks(moment);
    const coming = at.page(held);
    await microtasks(-moment);
    read();
    const back = await coming;
    await working;
    await turns(3);
    expect(back.shown().join('')).toBe('0abc');
    for (const order of back.orders) {
      if (order !== [...order].sort().join('')) wrong.push(`${String(moment)}: ${order}`);
    }
  }
  expect(wrong).toEqual([]);
});

/** `mulberry32`: the same windows on every run, and a seed to name the one that failed. */
const random = (seed: number) => {
  let state = seed;
  return (below: number): number => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296) * below);
  };
};

/** 600 seeds a reader, a test for each 150: they are all work, and one test of them passed 5 s on a busy machine. */
const SEEDS = 150;
const BLOCKS = [0, SEEDS, 2 * SEEDS, 3 * SEEDS].flatMap((from) => [
  ['staff', from] as const,
  ['some', from] as const,
]);

test.each(BLOCKS)(
  'after any changes, at any moment of a read, it shows windows there were and ends on the last (%s, seeds from %i)',
  async (who, from) => {
    let replayed = 0;
    for (let seed = from; seed < from + SEEDS; seed += 1) {
      const next = random(seed);
      const some = new Set([...'abcdef'].filter(() => next(3) > 0));
      const at = world('rank', some);
      const tableOf = (): readonly LiveRow[] => {
        const ids = [...'abcdef'].filter(() => next(4) > 0);
        for (let i = ids.length - 1; i > 0; i -= 1) {
          const other = next(i + 1);
          [ids[i], ids[other]] = [ids[other] ?? '', ids[i] ?? ''];
        }
        // A column some rows have and lose again.
        return ids.map((id, rank) => ({ id, rank, ...(next(2) > 0 ? { nick: `n-${id}` } : {}) }));
      };
      const shownOf = (table: readonly LiveRow[]): string =>
        table
          .map((row) => row.id)
          .filter((id) => who === 'staff' || some.has(id))
          .join('');
      const tables = Array.from({ length: 3 + next(4) }, tableOf);
      const beside = await at.page();
      await at.registry.deliver(at.become(tables[0] ?? []));
      const held = (await at.page(undefined, who)).leave();
      for (const table of tables.slice(1, -1)) await at.registry.deliver(at.become(table));
      const read = at.holdReads();
      const last = tables.at(-1) ?? [];
      const working = at.registry.deliver(at.become(last));
      await turns(1);
      const moment = next(60) - 20;
      if (moment >= 0) read();
      await microtasks(moment);
      const coming = at.page(held, who);
      await microtasks(-moment);
      read();
      const back = await coming;
      await working;
      await turns(3);
      const were = new Set(tables.map(shownOf));
      const said = `seed ${String(seed)}, moment ${String(moment)}`;
      for (const order of back.orders) expect(were, said).toContain(order);
      expect(back.rows(), said).toEqual(last.filter(({ id }) => who === 'staff' || some.has(id)));
      expect(beside.shown().join(''), said).toBe(last.map((row) => row.id).join(''));
      if (back.kinds[0] === 'patch') replayed += 1;
    }
    // Most come while nothing is untold, and are sent what they missed as patches.
    expect(replayed).toBeGreaterThan(SEEDS / 2);
  },
);

test.each(['at once', 'after the next change'])(
  'a page that comes back %s is told what a read moved while nobody was on the window',
  async (when) => {
    const at = world();
    const away = await at.page();
    await at.registry.deliver(at.write('a', 'update'));
    // One more is on its way, so the window is kept while the last page on it leaves.
    const read = at.holdReads();
    const other = at.page();
    await turns(1);
    const held = away.leave();
    const change = at.write('b');
    read();
    const beside = await other;
    expect(beside.shown()).toEqual(at.truth());
    if (when === 'after the next change') {
      // The window has held the first since that read: this one alone moves it.
      await at.registry.deliver(change);
      await at.registry.deliver(at.write('c'));
    }
    const back = await at.page(held);
    await turns(3);
    expect(back.shown()).toEqual(at.truth());
    expect(beside.shown()).toEqual(at.truth());
  },
);
