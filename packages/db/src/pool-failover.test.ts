// The question a read-only refusal raises, against a fake connection: which answers move the pool,
// how often, and that no answer is no proof. On two real servers: `client-failover.live.test.ts`.

import { describe, expect, test } from 'bun:test';
import { bunSqlFactory } from './bun-sql';
import { pgliteClient } from './pglite';
import {
  ASK_ADDRESS_EVERY_MS,
  ASK_ADDRESS_WITHIN_MS,
  failoverWatch,
  isReadOnlyRefusal,
  MOVE_OFF_EVERY_MS,
} from './pool-failover';
import { raw } from './sql';

const rig = () => {
  const sent: string[] = [];
  const moved: string[] = [];
  const inForce = { pool: 'pool' };
  const clock = { ms: 0 };
  /** What is armed now. Nothing fires by itself. */
  const deadlines = new Map<() => void, number>();
  const watch = failoverWatch<string>({
    track: (_owner, _text, sending) => sending,
    mayMove: (owner) => owner === inForce.pool,
    moveOff: (owner) => moved.push(owner),
    now: () => clock.ms,
    schedule: (fn, ms) => {
      deadlines.set(fn, ms);
      return () => deadlines.delete(fn);
    },
  });
  const answering = (answer: () => Promise<unknown>) => ({
    unsafe: (text: string): Promise<unknown> => {
      sent.push(text);
      return answer();
    },
  });
  return { sent, moved, watch, answering, inForce, clock, deadlines };
};

describe('a refused write', () => {
  test('only 25006 raises the question', () => {
    const refusal = (code: string) =>
      Object.assign(new Error('no'), { errno: code, severity: 'E' });
    expect(isReadOnlyRefusal(refusal('25006'))).toBe(true);
    expect(isReadOnlyRefusal(refusal('42501'))).toBe(false);
    expect(isReadOnlyRefusal(undefined)).toBe(false);
  });

  test('a standby moves the pool once, however many writes are refused after it', async () => {
    const { sent, moved, watch, answering } = rig();
    const standby = answering(async () => [{ standby: true }]);
    for (let n = 0; n < 5; n += 1) await watch.ask('pool', standby, 'pooled');
    expect(moved).toEqual(['pool']);
    expect(sent).toHaveLength(1);
  });

  test('a primary moves nothing, and the next refusal asks again', async () => {
    const { sent, moved, watch, answering } = rig();
    await watch.ask(
      'pool',
      answering(async () => [{ standby: false }]),
      'pinned',
    );
    await watch.ask(
      'pool',
      answering(async () => [{ standby: true }]),
      'pinned',
    );
    expect(moved).toEqual(['pool']);
    expect(sent).toHaveLength(2);
  });

  test('one question at a time: a second refusal waits for no answer and sends nothing', async () => {
    const { sent, watch, answering } = rig();
    const answer = Promise.withResolvers<unknown>();
    const first = watch.ask(
      'pool',
      answering(() => answer.promise),
      'pooled',
    );
    await watch.ask(
      'pool',
      answering(() => answer.promise),
      'pooled',
    );
    expect(sent).toHaveLength(1);
    answer.resolve([{ standby: false }]);
    await first;
  });

  test('a refused question moves nothing, rejects nobody and does not close the way', async () => {
    const { moved, watch, answering } = rig();
    const aborted = answering(() => Promise.reject(new Error('current transaction is aborted')));
    await expect(watch.ask('pool', aborted, 'pinned')).resolves.toBeUndefined();
    expect(moved).toEqual([]);
    await watch.ask(
      'pool',
      answering(async () => [{ standby: true }]),
      'pinned',
    );
    expect(moved).toEqual(['pool']);
  });

  test('a refusal on a pool already replaced asks nothing, and starts no wait', async () => {
    const { sent, moved, watch, answering, inForce } = rig();
    const standby = answering(async () => [{ standby: true }]);
    inForce.pool = 'the next pool';
    await watch.ask('pool', standby, 'pinned');
    expect(sent).toEqual([]);
    await watch.ask('the next pool', standby, 'pinned');
    expect(moved).toEqual(['the next pool']);
  });

  test('a pool replaced while it was asked about starts no wait either', async () => {
    const { moved, watch, answering, inForce } = rig();
    const answer = Promise.withResolvers<unknown>();
    const asked = watch.ask(
      'pool',
      answering(() => answer.promise),
      'pinned',
    );
    inForce.pool = 'the next pool';
    answer.resolve([{ standby: true }]);
    await asked;
    expect(moved).toEqual([]);
    await watch.ask(
      'the next pool',
      answering(async () => [{ standby: true }]),
      'pinned',
    );
    expect(moved).toEqual(['the next pool']);
  });

  test('the next move waits five seconds, and no longer', async () => {
    const { moved, watch, answering, clock } = rig();
    const standby = answering(async () => [{ standby: true }]);
    await watch.ask('pool', standby, 'pinned');
    clock.ms = MOVE_OFF_EVERY_MS - 1;
    await watch.ask('pool', standby, 'pinned');
    expect(moved).toHaveLength(1);
    clock.ms = MOVE_OFF_EVERY_MS;
    await watch.ask('pool', standby, 'pinned');
    expect(moved).toHaveLength(2);
  });

  test.each([
    ['a primary', async () => [{ standby: false }], true],
    ['a standby', async () => [{ standby: true }], false],
    ['no answer', () => Promise.reject(new Error('gone')), false],
  ])('reads follow the pool to %s: %p', async (_name, answer, follows) => {
    const { watch, answering } = rig();
    expect(await watch.meetsPrimary('pool', answering(answer))).toBe(follows);
  });

  test('the address is asked on a connection of its own, which is closed whatever it says', async () => {
    const { moved, watch, clock, inForce } = rig();
    let dialled = 0;
    let closed = 0;
    const leadingTo = (answer: () => Promise<unknown>) => () => {
      dialled += 1;
      return {
        unsafe: answer,
        close: async () => {
          closed += 1;
        },
      };
    };
    const primary = leadingTo(async () => [{ standby: false }]);
    await watch.askAddress(
      'pool',
      leadingTo(async () => [{ standby: true }]),
    );
    // Asked too soon after the last one, so the address is not even dialled.
    clock.ms = ASK_ADDRESS_EVERY_MS - 1;
    await watch.askAddress('pool', primary);
    expect([dialled, closed, moved.length]).toEqual([1, 1, 0]);
    clock.ms = ASK_ADDRESS_EVERY_MS;
    await watch.askAddress(
      'pool',
      leadingTo(() => Promise.reject(new Error('refused'))),
    );
    expect([dialled, closed, moved.length]).toEqual([2, 2, 0]);
    clock.ms = 2 * ASK_ADDRESS_EVERY_MS;
    await watch.askAddress('pool', primary);
    expect([dialled, closed, moved]).toEqual([3, 3, ['pool']]);
    // One that was replaced meanwhile, or is a replica's, is not asked about.
    inForce.pool = 'the next pool';
    clock.ms = 3 * ASK_ADDRESS_EVERY_MS;
    await watch.askAddress('pool', primary);
    expect(dialled).toBe(3);
  });

  test('an address that takes the connection and says nothing is let go of, its connection closed', async () => {
    const { moved, watch, clock, deadlines } = rig();
    const opened = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const silent = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: { open: () => opened.resolve(), close: () => closed.resolve(), data() {} },
    });
    try {
      const asked = watch.askAddress(
        'pool',
        () => new (bunSqlFactory())(`postgres://nobody@127.0.0.1:${silent.port}/none`, { max: 1 }),
      );
      await opened.promise;
      expect([...deadlines.values()]).toEqual([ASK_ADDRESS_WITHIN_MS]);
      for (const passed of deadlines.keys()) passed();
      await asked;
      await closed.promise;
      expect(moved).toEqual([]);
      // An answer leaves no deadline behind, and the next question is asked as ever.
      clock.ms = ASK_ADDRESS_EVERY_MS;
      await watch.askAddress('pool', () => ({
        unsafe: async () => [{ standby: false }],
        close: async () => undefined,
      }));
      expect([moved, deadlines.size]).toEqual([['pool'], 0]);
    } finally {
      silent.stop(true);
    }
  });

  // A pooled write was refused, and the question may be answered on another connection of the pool.
  // From a primary that takes writes the refusal was not: a connection to a standby is in there too.
  test.each([
    ['takes writes', 'off', 'pinned', []],
    ['takes writes', 'off', 'pooled', ['pool']],
    ['makes every transaction read-only', 'on', 'pinned', []],
    ['makes every transaction read-only', 'on', 'pooled', []],
  ] as const)(
    'the statement itself, on a primary that %s (%s), asked %s: moves %p',
    async (_name, readOnly, held, expected) => {
      const client = pgliteClient();
      try {
        await client.execute(raw(`set default_transaction_read_only = ${readOnly}`));
        const { moved, watch } = rig();
        const on = { unsafe: (text: string): Promise<unknown> => client.query(raw(text)) };
        await watch.ask('pool', on, held);
        expect(moved).toEqual([...expected]);
      } finally {
        await client.close();
      }
    },
    60_000,
  );
});
