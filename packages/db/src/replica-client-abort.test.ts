// Single responsibility: what a caller who LEFT means to the replica breaker, which is nothing. Over
// two real `postgresClient`s on a fake `Bun.SQL` whose query cancels as the driver's does (`57014`),
// so the abort arrives through the same cancel as in production. The server's half is
// `replica-client-abort.live`.

import { afterEach, describe, expect, test } from 'bun:test';
import { type Clock, ctxOf, runWithContext, UltimateError } from '@ultimat3/core';
import { postgresClient } from './client';
import { type ReplicatedClient, replicatedClient } from './replica-client';
import { withReplicaReads } from './replica-scope';
import { raw, type SqlFragment, sql } from './sql';

const host = globalThis as unknown as { Bun: { SQL: unknown } };
const realBunSql = host.Bun.SQL;

afterEach(() => {
  host.Bun.SQL = realBunSql;
});

const serverError = (errno: string): unknown =>
  Object.assign(new TypeError('refused'), { errno, severity: 'ERROR' });

interface Sent {
  readonly node: 'primary' | 'replica';
  readonly text: string;
  answer(rows: readonly unknown[]): void;
  fail(error: unknown): void;
}

/** Every query stays pending until settled by hand; `cancellable: false` is a driver with no cancel. */
function installHeldSql(options: { readonly cancellable: boolean } = { cancellable: true }) {
  const sent: Sent[] = [];
  host.Bun.SQL = class {
    readonly #node: Sent['node'];
    constructor(url: string) {
      this.#node = url.includes('standby') ? 'replica' : 'primary';
    }
    unsafe(text: string): Promise<unknown> {
      const held = Promise.withResolvers<unknown>();
      sent.push({ node: this.#node, text, answer: held.resolve, fail: held.reject });
      if (!options.cancellable) return held.promise;
      return Object.assign(held.promise, { cancel: () => held.reject(serverError('57014')) });
    }
    async close(): Promise<void> {}
  };
  return { sent, on: (node: Sent['node']) => sent.filter((one) => one.node === node) };
}

function stepClock(): Clock & { advance(ms: number): void } {
  let ms = 0;
  return {
    now: () => new Date(ms),
    monotonic: () => ms,
    advance: (by) => {
      ms += by;
    },
  };
}

const pair = (clock: Clock = stepClock()): ReplicatedClient => {
  const node = (host: string) =>
    postgresClient({ url: `postgres://app@${host}:5432/x`, role: 'web', env: {} });
  return replicatedClient(node('main'), node('standby'), { clock, breakerCooldownMs: 1_000 });
};

const turns = async (): Promise<void> => {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
};

const codeOf = (reading: Promise<unknown>): Promise<string> =>
  reading.then(
    () => 'answered',
    (error: unknown) => (error instanceof UltimateError ? error.code : 'uncoded'),
  );

/** What `outcome` is by now: a read sent again to a node that never answers is `still waiting`. */
const now = (outcome: Promise<string>): Promise<string> =>
  Promise.race([outcome, turns().then(() => 'still waiting')]);

/** One visitor's read, in flight on whichever node took it, and the way that visitor leaves. */
async function visit(client: ReplicatedClient, fragment: SqlFragment = sql`select 1`) {
  const controller = new AbortController();
  const outcome = codeOf(
    runWithContext(ctxOf({ signal: controller.signal }), () =>
      withReplicaReads(() => client.query(fragment)),
    ),
  );
  await turns();
  return { outcome, leave: (reason?: unknown) => controller.abort(reason) };
}

describe('a visitor who leaves during a replica read', () => {
  test('is thrown X_ABORTED: nothing is sent to the primary and the replica stays in service', async () => {
    const { on } = installHeldSql();
    const client = pair();
    for (let visitor = 0; visitor < 4; visitor += 1) {
      const { outcome, leave } = await visit(client);
      leave();
      expect(await now(outcome)).toBe('X_ABORTED');
    }
    expect(on('primary')).toEqual([]);
    expect(on('replica')).toHaveLength(4);
    expect(client.stats).toEqual({ replica: 0, primary: 0, fallbacks: 0, parked: false });
  });

  test('a deadline that fires is the same: its own reason, no second read, no failure counted', async () => {
    const { on } = installHeldSql();
    const client = pair();
    for (let visitor = 0; visitor < 3; visitor += 1) {
      const { outcome, leave } = await visit(client);
      leave(new UltimateError({ code: 'X_TIMEOUT', cause: 'the deadline passed', fix: 'x' }));
      expect(await now(outcome)).toBe('X_TIMEOUT');
    }
    expect(on('primary')).toEqual([]);
    expect(client.stats).toMatchObject({ fallbacks: 0, parked: false });
  });

  test('says nothing either way: the outage already being counted is not forgotten', async () => {
    const { on } = installHeldSql();
    const client = pair();
    const outage = async (): Promise<void> => {
      const { outcome } = await visit(client);
      on('replica').at(-1)?.fail(new TypeError('connection refused'));
      await turns();
      on('primary').at(-1)?.answer([]);
      expect(await now(outcome)).toBe('answered');
    };
    await outage();
    await outage();
    const { outcome, leave } = await visit(client);
    leave();
    expect(await now(outcome)).toBe('X_ABORTED');
    expect(client.stats.parked).toBe(false);
    await outage();
    expect(client.stats).toMatchObject({ fallbacks: 3, parked: true });
  });

  test('during the half-open probe it neither closes nor reopens the breaker: the next read probes', async () => {
    const { on } = installHeldSql();
    const clock = stepClock();
    const client = pair(clock);
    for (let turn = 0; turn < 3; turn += 1) {
      const { outcome } = await visit(client);
      on('replica').at(-1)?.fail(new TypeError('connection refused'));
      await turns();
      on('primary').at(-1)?.answer([]);
      await outcome;
    }
    expect(client.stats.parked).toBe(true);
    clock.advance(1_000);

    const probe = await visit(client);
    expect(on('replica')).toHaveLength(4);
    probe.leave();
    expect(await now(probe.outcome)).toBe('X_ABORTED');

    const next = await visit(client);
    expect(on('replica')).toHaveLength(5);
    // One failure parks it again: a breaker the leaver had closed would count this as the first of three.
    on('replica').at(-1)?.fail(new TypeError('connection refused'));
    await turns();
    on('primary').at(-1)?.answer([]);
    expect(await now(next.outcome)).toBe('answered');
    expect(client.stats).toMatchObject({ replica: 0, primary: 4, parked: true });
  });
});

describe('a visitor who leaves WHILE the replica is going down', () => {
  test('the outage counts, and the read nobody waits for is not run on the primary', async () => {
    const { on } = installHeldSql({ cancellable: false });
    const client = pair();
    for (let visitor = 0; visitor < 3; visitor += 1) {
      const { outcome, leave } = await visit(client);
      leave();
      on('replica').at(-1)?.fail(serverError('57P01'));
      expect(await now(outcome)).toBe('X_ABORTED');
    }
    expect(on('primary')).toEqual([]);
    expect(client.stats).toEqual({ replica: 0, primary: 0, fallbacks: 0, parked: true });
  });

  test('a read a hang-up never cancels (a `with`) still fails over: its caller goes on to write', async () => {
    const { on } = installHeldSql();
    const client = pair();
    const { outcome, leave } = await visit(client, raw('with r as (select 1) select * from r'));
    leave();
    on('replica').at(-1)?.fail(new TypeError('connection refused'));
    await turns();
    on('primary').at(-1)?.answer([]);
    expect(await now(outcome)).toBe('answered');
    expect(client.stats).toMatchObject({ primary: 1, fallbacks: 1 });
  });

  test('a read sent AFTER the abort still fails over: settling work sends past it on purpose', async () => {
    const { on } = installHeldSql();
    const client = pair();
    const controller = new AbortController();
    controller.abort();
    const reading = runWithContext(ctxOf({ signal: controller.signal }), () =>
      withReplicaReads(() => client.query(sql`select 1`)),
    );
    await turns();
    on('replica').at(-1)?.fail(new TypeError('connection refused'));
    await turns();
    on('primary')
      .at(-1)
      ?.answer([{ one: 1 }]);
    expect(await reading).toEqual([{ one: 1 }]);
    expect(client.stats.fallbacks).toBe(1);
  });
});

describe('a refusal that never left this process', () => {
  test('an Invalid Date is the caller`s, on no node: thrown once, never counted', async () => {
    const { sent } = installHeldSql();
    const client = pair();
    for (let turn = 0; turn < 3; turn += 1) {
      const { outcome } = await visit(client, sql`select ${new Date('not a date')}`);
      expect(await now(outcome)).toBe('X_INVARIANT');
    }
    expect(sent).toEqual([]);
    expect(client.stats).toEqual({ replica: 0, primary: 0, fallbacks: 0, parked: false });
  });
});

describe('the replay position, asked once for every read that needs it', () => {
  const POSITION = 0x10n;
  const read = (client: ReplicatedClient, controller: AbortController): Promise<unknown> =>
    runWithContext(ctxOf({ signal: controller.signal }), () =>
      withReplicaReads(() => client.query(sql`select 1`), { minPosition: POSITION }),
    );

  test('a visitor who leaves while it is asked does not answer "unknown" for the others', async () => {
    const { on } = installHeldSql();
    const client = pair();
    const leaver = new AbortController();
    const left = codeOf(read(client, leaver));
    const staying = read(client, new AbortController());
    await turns();
    expect(on('replica')).toHaveLength(1);
    leaver.abort();
    on('replica')[0]?.answer([{ lsn: '0/10' }]);
    await turns();
    // Caught up: the reader who stayed is the standby's, and the one who left sends nothing.
    expect(await now(left)).toBe('X_ABORTED');
    expect(on('primary')).toEqual([]);
    expect(on('replica')).toHaveLength(2);
    on('replica')[1]?.answer([{ one: 1 }]);
    expect(await staying).toEqual([{ one: 1 }]);
  });
});
