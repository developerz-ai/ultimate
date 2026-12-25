// A live query's rule meets rows somebody else wrote. One it throws on is that row's problem: it is on
// nobody's screen, and the list it is in, its other rows and its subscribers go on.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  ctxOf,
  memoryErrorReporter,
  resetErrorReporting,
  UltimateError,
  userActor,
  uuidV7,
} from '@ultimat3/core';
import { installErrorReporter } from '@ultimat3/core/adapter';
import { from, type QueryPolicy, query, resetQueries, t } from '@ultimat3/query';
import { registerQuery } from '@ultimat3/query/loader';
import { RingChangeBuffer } from './change-buffer';
import { type ChangeEvent, formatLsn } from './changefeed';
import type { LiveRow } from './json';
import { liveQueryDefinition } from './live-definition';
import { LiveQueryRegistry } from './live-query';
import { SyncSocket, type WsLike } from './socket';
import { decode, type Frame } from './sync-protocol';

interface Offer extends LiveRow {
  readonly currency: string;
}
const eur = (id: string): Offer => ({ id, currency: 'EUR' });
const usd = (id: string): Offer => ({ id, currency: 'USD' });

const coded = (code: string) =>
  new UltimateError({ code, cause: 'as the test says', fix: 'x doctor --json' });
/** What the rule throws on a row in another currency. */
let mismatch = () => coded('X_CURRENCY_MISMATCH');
/** Compares two prices, so it throws a coded error on a row in another currency. */
const affordable: QueryPolicy = {
  kind: 'allow',
  label: 'offer:read',
  permissions: [],
  children: [],
  run: ({ row }) => {
    if (row !== null && (row as Offer).currency !== 'EUR') throw mismatch();
    return { allowed: true };
  },
};

class FakeWs implements WsLike {
  readonly frames: Frame[] = [];
  send(data: string): number {
    this.frames.push(decode(data));
    return data.length;
  }
  close(): void {}
  subscribe(): void {}
  unsubscribe(): void {}
  getBufferedAmount(): number {
    return 0;
  }
}

let name = '';
const reporter = memoryErrorReporter();
beforeEach(() => {
  resetQueries();
  mismatch = () => coded('X_CURRENCY_MISMATCH');
  reporter.reset();
  installErrorReporter(reporter);
  // The report is once per process and query, so each test asks a query no other has.
  name = `offers${uuidV7().replaceAll('-', '')}`;
});
afterEach(() => resetErrorReporting());

async function screen(first: readonly Offer[]) {
  let rows = first;
  const target = registerQuery(
    name,
    query({
      input: t.object({}),
      policy: affordable,
      live: true,
      sql: () =>
        from<Offer>('offers', async () => rows)
          .orderBy('id')
          .limit(10),
    }),
  );
  const registry = new LiveQueryRegistry({ source: new RingChangeBuffer() }).register(
    liveQueryDefinition(target, { ctx: ctxOf({ role: 'sync', buildId: 'build-1' }) }),
  );
  const ws = new FakeWs();
  const socket = new SyncSocket({
    ws,
    id: 's-1',
    clientBuildId: 'build-1',
    serverBuildId: 'build-1',
    actor: userActor({ id: 'alice', orgId: 'o1' }),
  });
  const { frame } = await registry.subscribe({ socket, name, input: {} });
  if (frame.type !== 'snapshot') return expect.unreachable('expected a snapshot');
  let at = 1;
  const change = async (op: 'insert' | 'update', before: Offer | null, after: Offer) => {
    at += 1;
    rows = [...rows.filter((row) => row.id !== after.id), after];
    const event: ChangeEvent = {
      table: 'offers',
      op,
      before,
      after,
      lsn: formatLsn(at),
      txid: String(at),
      orgId: 'o1',
      at: 1_000,
      write: null,
    };
    await registry.deliver(event);
  };
  const types = () => ws.frames.map((each) => each.type);
  const patches = () =>
    ws.frames.flatMap((each) =>
      each.type === 'patch' ? each.patches.map((patch) => [patch.op, patch.id]) : [],
    );
  const ids = frame.rows.map((row) => row.id);
  return { ids, change, patches, types, socket, registry };
}

describe('a row the rule throws on', () => {
  test('does not refuse the subscribe: the others are served, and the error is reported once', async () => {
    const { ids, registry } = await screen([eur('a'), usd('b'), eur('c'), usd('d')]);
    expect(ids).toEqual(['a', 'c']);
    expect(registry.gateFailures).toBe(0);
    expect(reporter.events.map((event) => [event.source, event.scope.operation])).toEqual([
      ['realtime', `query.${name}`],
    ]);
  });

  test('stops no later change: a new one is not sent, and the next good one is', async () => {
    const { change, patches, socket } = await screen([eur('a')]);
    await change('insert', null, usd('b'));
    await change('insert', null, eur('c'));
    expect(patches()).toEqual([['insert', 'c']]);
    expect(socket.desynced.size).toBe(0);
  });

  test('one that is on screen leaves it when it turns so, and comes back when it is mended', async () => {
    const { change, patches } = await screen([eur('a'), eur('c')]);
    await change('update', eur('a'), usd('a'));
    await change('update', usd('a'), eur('a'));
    expect(patches()).toEqual([
      ['delete', 'a'],
      ['insert', 'a'],
    ]);
  });
});

describe('a rule that throws on more rows than it lets through', () => {
  test('refuses the subscribe with its error, as the read is refused over HTTP', async () => {
    await expect(screen([usd('a'), usd('b')])).rejects.toBeUltimateError('X_CURRENCY_MISMATCH');
    resetQueries();
    await expect(screen([usd('a'), usd('b'), eur('c')])).rejects.toBeUltimateError(
      'X_CURRENCY_MISMATCH',
    );
    // An empty list has no row to ask about.
    resetQueries();
    expect((await screen([])).ids).toEqual([]);
  });

  test('empties no open screen: it keeps its rows, marked, until the rule answers again', async () => {
    const { change, patches, types, socket, registry } = await screen([eur('a'), eur('b')]);
    await change('update', eur('a'), usd('a'));
    // The rule lets b through, so this one is the row's.
    expect(patches()).toEqual([['delete', 'a']]);
    await change('update', eur('b'), usd('b'));
    expect(patches()).toEqual([['delete', 'a']]);
    expect(socket.desynced.size).toBe(1);
    expect(registry.gateFailures).toBe(1);
    // Nor is a repair a way to empty it.
    await registry.repairMarked();
    expect(types()).toEqual(['patch']);
    expect(socket.desynced.size).toBe(1);
    await change('update', usd('b'), eur('b'));
    expect(types()).toEqual(['patch', 'snapshot']);
    expect(socket.desynced.size).toBe(0);
  });
});

test('an error that is no row’s stops the subscriber, not the row', async () => {
  const { change, patches, socket, registry } = await screen([eur('a'), eur('b')]);
  mismatch = () => coded('X_DB_UNAVAILABLE');
  await change('update', eur('a'), usd('a'));
  expect(patches()).toEqual([]);
  expect(socket.desynced.size).toBe(1);
  expect(registry.gateFailures).toBe(1);
  resetQueries();
  await expect(screen([eur('a'), usd('b')])).rejects.toBeUltimateError('X_DB_UNAVAILABLE');
});
