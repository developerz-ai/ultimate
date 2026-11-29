// A live window is keyed by the input the query PARSED, never by the bytes a client sent — and a
// key the schema does not declare opens no window at all: the query's parse refuses it (#1281).

import { beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { ctxOf, userActor } from '@ultimat3/core';
import * as queryModule from '@ultimat3/query';
import { from, type QueryPolicy, query, resetQueries, t } from '@ultimat3/query';
import { registerQuery } from '@ultimat3/query/loader';
import { RingChangeBuffer } from './change-buffer';
import type { LiveRow } from './json';
import { liveQueryDefinition } from './live-definition';
import { LiveQueryRegistry } from './live-query';
import { SyncSocket, type WsLike } from './socket';

const allowAll: QueryPolicy = {
  kind: 'allow',
  label: 'post:read',
  permissions: [],
  children: [],
  run: () => ({ allowed: true }),
};

let builds = 0;
let reads = 0;

function registry(maxWindows?: number): LiveQueryRegistry {
  const target = registerQuery(
    'junkFeed',
    query({
      input: t.object({ orgId: t.string }),
      policy: allowAll,
      live: true,
      sql: ({ orgId }) => {
        builds += 1;
        return from<LiveRow & { orgId: string }>('posts', async () => {
          reads += 1;
          return [{ id: 'p1', orgId }];
        })
          .where({ orgId })
          .orderBy('id')
          .limit(50);
      },
    }),
  );
  const ctx = ctxOf({ role: 'sync', buildId: 'build-1' });
  return new LiveQueryRegistry({ source: new RingChangeBuffer() }).register(
    liveQueryDefinition(target, { ctx, ...(maxWindows === undefined ? {} : { maxWindows }) }),
  );
}

class CountingWs implements WsLike {
  sent = 0;
  send(data: string): number {
    this.sent += 1;
    return data.length;
  }
  close(): void {}
  subscribe(): void {}
  unsubscribe(): void {}
  getBufferedAmount(): number {
    return 0;
  }
}

function socket(id: string): { socket: SyncSocket; ws: CountingWs } {
  const ws = new CountingWs();
  const actor = userActor({ id: 'alice', orgId: 'o1' });
  return {
    socket: new SyncSocket({ ws, id, clientBuildId: 'b', serverBuildId: 'b', actor }),
    ws,
  };
}

describe('a live window is keyed by the parsed input', () => {
  beforeEach(() => {
    resetQueries();
    builds = 0;
    reads = 0;
  });

  test('a junk key is refused with the query error, and opens no window and no build', async () => {
    const live = registry();
    const first = await live.subscribe({
      socket: socket('s1').socket,
      name: 'junkFeed',
      input: { orgId: 'o1' },
    });
    await expect(
      live.subscribe({
        socket: socket('s2').socket,
        name: 'junkFeed',
        input: { orgId: 'o1', junk: 'n1' },
      }),
    ).rejects.toMatchObject({ code: 'X_INPUT_INVALID' });
    expect(live.subscriberCount(first.subscription.qid)).toBe(1);
    expect(builds).toBe(1);
    expect(reads).toBe(1);
  });

  test('a re-auth in the same tenant does not re-seat a subscription', async () => {
    const live = registry();
    const held = socket('s1');
    await live.subscribe({
      socket: held.socket,
      name: 'junkFeed',
      input: { orgId: 'o1' },
    });
    const sentBefore = held.ws.sent;
    const readsBefore = reads;
    expect(await live.reauthorize(held.socket)).toEqual([]);
    // A re-seat is an unsubscribe, a subscribe and a snapshot frame: none of them is owed here.
    expect(held.ws.sent).toBe(sentBefore);
    expect(reads).toBe(readsBefore);
  });

  test('a window evicted between `prepare` and the entry still gets the matcher it resolved', async () => {
    // Concurrent subscribes over a one-window cache: each `prepare` can evict the other's window
    // before that subscribe builds its entry. A matcher looked up again then was UNRESOLVED — an
    // entry reading no table, so no change ever reached it.
    const live = registry(1);
    const inputs = ['o1', 'o2', 'o3'].map((orgId) => ({ orgId }));
    const served = await Promise.all(
      inputs.map((input, i) =>
        live.subscribe({ socket: socket(`s${i}`).socket, name: 'junkFeed', input }),
      ),
    );
    // Every subscriber's window reads `posts`, so every one of them is a reader of it.
    expect(live.invalidate('posts')).toBe(inputs.length);
    // And every snapshot names the row scope that same `prepare` resolved.
    expect(served.map(({ frame }) => frame.type === 'snapshot' && frame.entity)).toEqual(
      inputs.map(() => 'posts'),
    );
  });

  test("the id is taken through the query's own capped parse, never the schema called raw", async () => {
    const parse = spyOn(queryModule, 'parsedQueryInput');
    try {
      const live = registry();
      await live.subscribe({
        socket: socket('s1').socket,
        name: 'junkFeed',
        input: { orgId: 'o1' },
      });
      expect(parse).toHaveBeenCalledTimes(1);
      expect(parse.mock.calls[0]?.[1]).toEqual({ orgId: 'o1' });
    } finally {
      parse.mockRestore();
    }
  });

  test('an input the schema refuses is still refused with the query error', async () => {
    const live = registry();
    await expect(
      live.subscribe({ socket: socket('s1').socket, name: 'junkFeed', input: { orgId: 7 } }),
    ).rejects.toMatchObject({ code: 'X_INPUT_INVALID' });
  });
});
