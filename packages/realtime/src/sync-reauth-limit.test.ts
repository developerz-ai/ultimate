// How long an open socket outlives an authenticator that no longer answers. Undeclared it is for ever
// (`sync-auth.test.ts` pins that); with `reauthFailureLimitMs` the node lets it go, as a drain does:
// told to dial again after a delay of its own, and never told that it is signed out.

import { afterAll, afterEach, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test';
import { frozenClock, logger, userActor } from '@ultimat3/core';
import { allow } from '@ultimat3/policy';
import { RingChangeBuffer } from './change-buffer';
import { ChannelHub } from './channel';
import { channel } from './channel-decl';
import { clearChannels } from './channel-registry';
import { feed, harness } from './client-harness-fixture';
import { InProcessTransport } from './fanout';
import { LiveQueryRegistry } from './live-query';
import { PresenceRegistry } from './presence';
import { CLOSE, SocketRegistry } from './socket';
import { GrantBook, type SyncGrant, sweepGrants } from './sync-auth';
import { type SyncNode, type SyncWs, syncNode, type WsData } from './sync-node';
import { decode, encode, type Frame, PROTOCOL_VERSION } from './sync-protocol';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const TTL = 5 * MINUTE;
const LIMIT = 15 * MINUTE;
const TICK = 30 * SECOND;

/** What the app's authenticator does when it is asked again. */
type Answer = 'yes' | 'no' | 'throws' | 'hangs';

class RecordingWs {
  readonly frames: Frame[] = [];
  readonly closes: { readonly code: number; readonly reason: string }[] = [];
  data!: WsData;
  send(raw: string): number {
    this.frames.push(decode(raw));
    return raw.length;
  }
  close(code: number, reason: string): void {
    this.closes.push({ code, reason });
  }
  subscribe(): void {}
  unsubscribe(): void {}
  getBufferedAmount(): number {
    return 0;
  }
  get afterMs(): number | undefined {
    const frame = this.frames.find((sent) => sent.type === 'reconnect');
    return frame?.type === 'reconnect' ? frame.afterMs : undefined;
  }
}

const microtasks = async (): Promise<void> => {
  for (let turn = 0; turn < 100; turn += 1) await Promise.resolve();
};

const quiet = () => ({
  warn: spyOn(logger, 'warn').mockImplementation(() => undefined),
  error: spyOn(logger, 'error').mockImplementation(() => undefined),
  info: spyOn(logger, 'info').mockImplementation(() => undefined),
});
let log: ReturnType<typeof quiet>;
/** The fields of each line that says how many sockets the limit closed. */
const closings = () =>
  log.warn.mock.calls.flatMap(([line, fields]) =>
    line === 'sync.reauthenticate gave up' ? [fields ?? {}] : [],
  );

const started: SyncNode[] = [];
beforeEach(() => {
  jest.useFakeTimers();
  log = quiet();
});
afterEach(async () => {
  for (const node of started.splice(0)) await node.stop();
  jest.useRealTimers();
  for (const spy of Object.values(log)) spy.mockRestore();
});

channel('limit-room', { params: ['orgId'], events: true, policy: allow('public') });
afterAll(() => clearChannels());

/** `roster`: the node keeps one of who is in a room. */
async function rig(reauthFailureLimitMs?: number, roster = false) {
  const clock = frozenClock(1_700_000_000_000);
  const transport = new InProcessTransport({ clock });
  // Nobody here beats, and none of this is about the idle sweep.
  const sockets = new SocketRegistry({ clock, idleTimeoutMs: 24 * 60 * MINUTE });
  const answers = new Map<string, Answer>();
  const asked: string[] = [];
  let everybody: Answer = 'yes';
  const grantOf = (id: string): SyncGrant => ({
    actor: userActor({ id, orgId: 'o1' }),
    expiresAt: clock.now().getTime() + TTL,
    refresh: async () => {
      asked.push(id);
      const answer = answers.get(id) ?? everybody;
      if (answer === 'hangs') return await new Promise<never>(() => undefined);
      if (answer === 'throws') return Promise.reject(new TypeError('the token service is away'));
      return answer === 'no' ? null : grantOf(id);
    },
  });
  const hub = new ChannelHub({ transport, sockets });
  const node = syncNode({
    hub,
    ...(roster ? { presence: new PresenceRegistry({ transport, hub, clock }) } : {}),
    registry: new LiveQueryRegistry({ source: new RingChangeBuffer(), clock }),
    transport,
    sockets,
    clock,
    buildId: 'b1',
    rng: () => 0.5,
    maxSocketsPerActor: 100,
    authenticate: async (request) => grantOf(new URL(request.url).searchParams.get('as') ?? ''),
    ...(reauthFailureLimitMs === undefined ? {} : { reauthFailureLimitMs }),
  });
  started.push(node);
  await node.start();
  const dial = async (id: string): Promise<RecordingWs> => {
    const ws = new RecordingWs();
    const request = new Request(`http://node.test/_x/sync?v=${PROTOCOL_VERSION}&as=${id}`, {
      headers: { upgrade: 'websocket' },
    });
    await node.fetch(request, {
      upgrade: (_request, { data }) => {
        ws.data = data;
        return true;
      },
      requestIP: () => ({ address: '10.0.0.1' }),
    });
    node.websocket.open(ws as unknown as SyncWs);
    return ws;
  };
  /** A seat in the room that has a roster. */
  const enter = async (ws: RecordingWs): Promise<void> => {
    const target = { kind: 'channel', channel: 'limit-room', params: { orgId: 'o1' } } as const;
    const frame = encode({ type: 'subscribe', v: PROTOCOL_VERSION, op: 'add', sid: 's1', target });
    node.websocket.message(ws as unknown as SyncWs, frame);
    await microtasks();
  };
  /** Time as the node lives it: the clock and its timers together, a second at a time. */
  const pass = async (ms: number): Promise<void> => {
    for (let gone = 0; gone < ms; gone += SECOND) {
      clock.advance(SECOND);
      jest.advanceTimersByTime(SECOND);
      await microtasks();
    }
  };
  return {
    node,
    transport,
    enter,
    dial,
    pass,
    asked,
    answer: (what: Answer, id?: string): void => {
      if (id === undefined) everybody = what;
      else answers.set(id, what);
    },
  };
}

describe('a re-auth that has no answer', () => {
  test('undeclared, keeps the socket for as long as it lasts', async () => {
    const { dial, pass, answer, node } = await rig();
    const ws = await dial('ada');
    answer('throws');
    await pass(3 * 60 * MINUTE);
    expect(ws.closes).toEqual([]);
    expect(node.sockets.count).toBe(1);
    expect(closings()).toEqual([]);
  });

  test.each(['throws', 'hangs'] as const)(
    'one that %s lets go of the socket at the limit, and not before',
    async (how) => {
      const { dial, pass, answer, node } = await rig(LIMIT);
      const ws = await dial('ada');
      answer(how);
      await pass(LIMIT - SECOND);
      expect(ws.closes).toEqual([]);

      await pass(TICK + 15 * SECOND);
      expect(ws.closes).toEqual([{ code: CLOSE.overloaded, reason: 'X_SOCKET_AUTH_UNAVAILABLE' }]);
      expect(node.sockets.count).toBe(0);
      expect(node.principalSockets('actor:ada')).toBe(0);
    },
  );

  test('counts from the last answer: one good one and the limit starts over', async () => {
    const { dial, pass, answer } = await rig(LIMIT);
    const ws = await dial('ada');
    answer('throws');
    await pass(LIMIT - 2 * MINUTE);
    answer('yes');
    await pass(MINUTE);
    answer('throws');
    await pass(LIMIT - 2 * MINUTE);
    expect(ws.closes).toEqual([]);
    await pass(3 * MINUTE);
    expect(ws.closes).toHaveLength(1);
  });

  test('is one socket`s own: the others are answered, and stay', async () => {
    const { dial, pass, answer } = await rig(LIMIT);
    const [broken, fine] = [await dial('ada'), await dial('bob')];
    answer('throws', 'ada');
    await pass(LIMIT + 5 * MINUTE);
    expect(broken.closes).toHaveLength(1);
    expect(fine.closes).toEqual([]);
  });

  test('a "no" still closes as a sign-out, at once', async () => {
    const { dial, pass, answer } = await rig(LIMIT);
    const ws = await dial('ada');
    answer('no');
    await pass(TTL + TICK);
    expect(ws.closes).toEqual([{ code: CLOSE.policy, reason: 'grant expired' }]);
    expect(ws.afterMs).toBeUndefined();
  });

  // Each silent refresh holds the pass for 10 s: asked one by one, the last of these would be
  // reached after an hour and a half.
  test('an authenticator gone silent does not hold the limit up, however many wait their turn', async () => {
    const { dial, pass, answer, node } = await rig(LIMIT);
    const sockets: RecordingWs[] = [];
    for (let n = 0; n < 500; n += 1) sockets.push(await dial(`user-${n}`));
    answer('hangs');
    await pass(LIMIT + TICK + 15 * SECOND);
    expect(sockets.filter((ws) => ws.closes.length === 1)).toHaveLength(500);
    expect(node.sockets.count).toBe(0);
  });

  // Eighty that hang take one pass 800 s: whoever stands behind the last of them has had no answer
  // for longer than the limit, and was never asked.
  test('nobody is let go of unasked while others are answered', async () => {
    const { dial, pass, answer } = await rig(LIMIT);
    const [stuck, fine]: [RecordingWs[], RecordingWs[]] = [[], []];
    for (let n = 0; n < 80; n += 1) {
      answer('hangs', `stuck-${n}`);
      stuck.push(await dial(`stuck-${n}`));
      fine.push(await dial(`fine-${n}`));
    }
    await pass(TTL + 40 * MINUTE);
    expect(fine.filter((ws) => ws.closes.length > 0)).toEqual([]);
    expect(stuck.filter((ws) => ws.closes.length === 1)).toHaveLength(80);
  });
});

// A seat whose policy could not be asked makes a grant due before its time (`askAgain`), and while that
// grant is good the pass is handed it back as it was: the authenticator said nothing.
test('a grant that is only handed back to the pass is no answer', async () => {
  const clock = frozenClock(0);
  const grants = new GrantBook(clock);
  const refresh = (): Promise<never> => Promise.reject(new TypeError('the token service is away'));
  grants.set('s1', { actor: userActor({ id: 'ada' }), expiresAt: 10 * MINUTE, refresh });
  const overdue: number[] = [];
  for (let minute = 0; minute < 16; minute += 1) {
    if (grants.overdue(LIMIT, clock.now().getTime()).length > 0) overdue.push(minute);
    grants.askAgain('s1', clock);
    await sweepGrants({
      grants,
      clock,
      onActor: async () => undefined,
      onRevoked: () => undefined,
    });
    clock.advance(MINUTE);
  }
  expect(overdue).toEqual([15]);
});

// A limit under the credential's life, which only a host that builds its own node can give: the last
// answer to anybody is already older than it when the first question goes out.
test('a few that hang at the head of a pass are no reason to let go of the ones behind them', async () => {
  const { dial, pass, answer } = await rig(MINUTE);
  for (let n = 0; n < 4; n += 1) {
    answer('hangs', `stuck-${n}`);
    await dial(`stuck-${n}`);
  }
  const fine = await dial('fine');
  await pass(TTL + 3 * MINUTE);
  expect(fine.closes).toEqual([]);
});

test('what became of a socket that had left is no word about the authenticator', () => {
  const clock = frozenClock(0);
  const grants = new GrantBook(clock);
  const left = { actor: userActor({ id: 'ada' }), expiresAt: 1 };
  grants.set('stays', { actor: userActor({ id: 'bob' }), expiresAt: 1 });
  grants.set('left', left);
  grants.delete('left');
  grants.failed('left', left);
  expect(grants.waiting).toBe(false);
  clock.advance(LIMIT + 2 * MINUTE);
  expect(grants.overdue(LIMIT, clock.now().getTime())).toEqual([]);
});

describe('the closings', () => {
  test('come back spread over the drain`s window, no two in one instant', async () => {
    const { dial, pass, answer } = await rig(LIMIT);
    const sockets: RecordingWs[] = [];
    for (let n = 0; n < 300; n += 1) sockets.push(await dial(`user-${n}`));
    answer('throws');
    await pass(LIMIT + TICK);

    const delays = sockets.map((ws) => ws.afterMs ?? Number.NaN).toSorted((a, b) => a - b);
    expect(new Set(delays).size).toBe(300);
    expect(delays[0]).toBeLessThan(SECOND);
    expect(delays.at(-1)).toBeGreaterThan(29 * SECOND);
    const inOneSecond = delays.map((from) => delays.filter((d) => d >= from && d < from + SECOND));
    expect(Math.max(...inOneSecond.map((same) => same.length))).toBeLessThanOrEqual(11);
  });

  test('are one line an outage, with how many there were, though they fell due apart', async () => {
    const { dial, pass, answer } = await rig(LIMIT);
    for (let n = 0; n < 4; n += 1) {
      await dial(`user-${n}`);
      await pass(MINUTE);
    }
    answer('throws');
    await pass(60 * MINUTE);
    expect(closings()).toHaveLength(1);
    expect(closings()[0]).toMatchObject({ code: 'X_SOCKET_AUTH_UNAVAILABLE', sockets: 4 });
    expect(closings()[0]?.['cause']).toContain('900 s');

    answer('yes');
    await dial('back');
    answer('throws');
    await pass(60 * MINUTE);
    expect(closings().map((line) => line['sockets'])).toEqual([4, 1]);
  });

  test('that an answer, or the end of the node, cuts short are said then', async () => {
    const { node, dial, pass, answer } = await rig(LIMIT);
    await dial('ada');
    await pass(4 * MINUTE);
    await dial('bob');
    answer('throws', 'ada');
    answer('throws', 'bob');
    await pass(LIMIT - 3 * MINUTE);
    expect(closings()).toEqual([]);
    await node.stop();
    expect(closings().map((line) => line['sockets'])).toEqual([1]);
  });
});

test.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5])(
  'a limit of %d is refused where the node is built',
  async (limit) => {
    await expect(rig(limit)).rejects.toThrow('reauthFailureLimitMs');
  },
);

// The bus that keeps the rosters may be as dead as the authenticator, and a leave is a write to it.
test('a presence leave that never settles keeps nobody else from being decided', async () => {
  const world = await rig(LIMIT, true);
  const { dial, pass, answer, transport, node } = world;
  const gone = await dial('ada');
  await world.enter(gone);
  transport.shared.drop = () => new Promise<never>(() => undefined);
  answer('throws', 'ada');
  await pass(LIMIT + TICK);
  expect(gone.closes).toHaveLength(1);

  const [signedOut, overLimit] = [await dial('bob'), await dial('cyd')];
  answer('no', 'bob');
  answer('throws', 'cyd');
  await pass(TTL + TICK);
  expect(signedOut.closes).toEqual([{ code: CLOSE.policy, reason: 'grant expired' }]);
  await pass(LIMIT);
  expect(overLimit.closes).toHaveLength(1);
  expect(node.sockets.count).toBe(0);
});

// A wait between two of them is one in which the later one's grant may be renewed.
test('all that are over the limit are let go in one step, whatever their leaves wait for', async () => {
  const { dial, enter, pass, answer, transport } = await rig(LIMIT, true);
  const sockets: RecordingWs[] = [];
  for (let n = 0; n < 129; n += 1) {
    const ws = await dial(`user-${n}`);
    await enter(ws);
    sockets.push(ws);
  }
  transport.shared.drop = () => new Promise<never>(() => undefined);
  answer('throws');
  const closed = () => sockets.filter((ws) => ws.closes.length === 1).length;
  for (let gone = 0; gone < LIMIT + 2 * TICK && closed() === 0; gone += SECOND) await pass(SECOND);
  expect(closed()).toBe(129);
});

describe('what the page makes of it', () => {
  test('it dials again after its own delay, and is not told its session is over', async () => {
    const page = harness();
    page.client.connect();
    const live = page.client.subscribeLive(feed, {});
    page.sockets[0]?.open();
    page.sockets[0]?.deliver({
      type: 'reconnect',
      v: PROTOCOL_VERSION,
      afterMs: 12_345,
      reason: 'rebalance',
    });
    page.sockets[0]?.disconnect(CLOSE.overloaded);

    expect(page.timers.pending).toBe(12_345);
    expect(live.state()).toBe('offline');
    expect(page.errors).toEqual([]);
    page.timers.fire();
    expect(page.sockets).toHaveLength(2);
  });

  test('nor by the dials the node refuses while its authenticator is still away', async () => {
    const page = harness();
    page.client.connect();
    const live = page.client.subscribeLive(feed, {});
    for (let dial = 0; dial < 20; dial += 1) {
      page.sockets.at(-1)?.disconnect(1006);
      page.clock.advance(MINUTE);
      page.timers.fire();
    }
    // `failed` is what a refused session reads as (`client-refusal.ts`).
    expect(live.state()).toBe('offline');
    expect(page.errors).toEqual([]);
  });
});
