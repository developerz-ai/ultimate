// `holdKey` and `holdKeys`: `lockKey`'s lock with no callback and no savepoint, taken in the
// caller's open transaction and held to its root's end. What Postgres is sent, read off a recording
// client; the memory driver's twin; and the refusal outside a transaction. Against a real server
// (a second session waits to the root COMMIT): `hold-key.live.test.ts`.

import { afterAll, describe, expect, test } from 'bun:test';
import { ctxOf, isUltimateError, runWithContext, subscribe, userActor } from '@ultimat3/core';
import { recordingClient, setDbClient, withTransaction } from '@ultimat3/db';
import { text, uuid } from './columns';
import { database, memoryDriver } from './database';
import { entity } from './entity';
import { lockKeyInput, lockKeysInput } from './lock-key';
import { outsideMemoryJournal } from './memory-journal';
import { memoryLockWaiters } from './memory-lock';
import { memoryRepo } from './memory-repo';
import { memoryTransactor } from './memory-transactor';
import { postgresDriver } from './pg-driver';
import { tableFor } from './query';
import { clearRegistry } from './registry';
import type { Repo, RepoOptions } from './repo';

afterAll(() => {
  clearRegistry();
});

const things = entity('hold_key_things', {
  columns: { id: uuid().primaryKey(), orgId: uuid().tenant(), label: text({ max: 10 }) },
});
const ORG = '00000000-0000-7000-8000-00000000000a';
const OTHER = '00000000-0000-7000-8000-00000000000b';
const inOrg = <T>(work: () => Promise<T>, orgId = ORG): Promise<T> =>
  runWithContext(ctxOf({ actor: userActor({ id: 'u', orgId }) }), work);

// One event-loop turn: every microtask the memory lock chains settles before it, so a waiter that
// could run has run by then — "still parked" is then an observation, not a guess at a duration.
const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const codeOf = (error: unknown): string =>
  isUltimateError(error) ? error.code : 'not an UltimateError';

/** The statements a recording client saw, with the lock's input in place of its bind. */
const recorded = async (work: () => Promise<unknown>): Promise<readonly string[]> => {
  const client = recordingClient();
  setDbClient(client);
  try {
    await work();
  } finally {
    setDbClient(undefined);
  }
  return client.statements.map((statement) =>
    statement.text.includes('pg_advisory_xact_lock')
      ? `lock ${JSON.stringify(statement.values)}`
      : statement.text.replace(/\s+/g, ' ').trim().split(' ').slice(0, 2).join(' '),
  );
};

describe('unit · postgres · what holdKey sends', () => {
  const db = () => database({ things }, { driver: postgresDriver() });

  test('in a transaction: one statement, the lock — no SAVEPOINT pair around it', async () => {
    const sent = await recorded(() =>
      inOrg(() =>
        withTransaction(async () => {
          await db().things.holdKey('k');
          await db().things.where({ label: 'x' }).deleteAll();
        }),
      ),
    );
    const input = await inOrg(async () => lockKeyInput(things, 'k', undefined));
    expect(sent).toEqual(['BEGIN', `lock ${JSON.stringify([input])}`, 'delete from', 'COMMIT']);
  });

  test('lockKey nested the same way still sends its SAVEPOINT pair: it owns a rollback', async () => {
    const sent = await recorded(() =>
      inOrg(() =>
        withTransaction(() =>
          db().things.lockKey('k', () => db().things.where({ label: 'x' }).deleteAll()),
        ),
      ),
    );
    expect(sent.map((text) => text.split(' ')[0])).toEqual([
      'BEGIN',
      'SAVEPOINT',
      'lock',
      'delete',
      'RELEASE',
      'COMMIT',
    ]);
  });

  test("holdKeys: every key, lockKeys' sorted inputs, in one statement", async () => {
    const sent = await recorded(() =>
      inOrg(() => withTransaction(() => db().things.holdKeys(['b', 'a', 'b']))),
    );
    const inputs = await inOrg(async () => lockKeysInput(things, ['a', 'b'], undefined));
    expect(sent).toEqual(['BEGIN', `lock ${JSON.stringify(inputs)}`, 'COMMIT']);
  });

  test('outside a transaction both are refused, and nothing is sent', async () => {
    let refused: unknown[] = [];
    const sent = await recorded(async () => {
      refused = await inOrg(() =>
        Promise.all([
          db()
            .things.holdKey('k')
            .catch((error: unknown) => error),
          db()
            .things.holdKeys(['a'])
            .catch((error: unknown) => error),
        ]),
      );
    });
    expect(refused.map(codeOf)).toEqual(['X_LOCK_HOLD_OUTSIDE_TX', 'X_LOCK_HOLD_OUTSIDE_TX']);
    expect(sent).toEqual([]);
  });

  test("the tenant is lockKey's: org A's key is not org B's", async () => {
    const sent = await recorded(async () => {
      await inOrg(() => withTransaction(() => db().things.holdKey('k')));
      await inOrg(() => withTransaction(() => db().things.holdKey('k')), OTHER);
    });
    const locks = sent.filter((text) => text.startsWith('lock'));
    expect(locks).toHaveLength(2);
    expect(locks[0]).toContain(ORG);
    expect(locks[1]).toContain(OTHER);
  });

  test('a tenant-scoped entity with no actor is refused as a read is, before the lock', async () => {
    let refused: unknown;
    const sent = await recorded(async () => {
      refused = await withTransaction(() => db().things.holdKey('k')).catch(
        (error: unknown) => error,
      );
    });
    expect(codeOf(refused)).toBe('X_TENANCY_UNSCOPED');
    expect(sent).toEqual(['BEGIN', 'ROLLBACK']);
  });
});

describe('unit · memory · holdKey', () => {
  test('calls on one key in one transaction share its wait, never queue behind themselves', async () => {
    const db = database({ things }, { driver: memoryDriver() });
    const release = Promise.withResolvers<void>();
    const other = inOrg(() =>
      memoryTransactor().run(async () => {
        await db.things.holdKey('k');
        await release.promise;
      }),
    );
    await turn();
    const order: string[] = [];
    const mine = inOrg(() =>
      memoryTransactor().run(async () => {
        await Promise.all([
          db.things.holdKey('k'),
          db.things.holdKeys(['k']),
          db.things.lockKey('k', () => {
            order.push('lockKey joined');
          }),
        ]);
        order.push('all held');
      }),
    );
    await turn();
    expect(order).toEqual([]);
    release.resolve();
    await Promise.all([other, mine]);
    expect(order).toEqual(['lockKey joined', 'all held']);
  });

  test('a statement subscriber hears a hold once it is held, never a refused one', async () => {
    const db = database({ things }, { driver: memoryDriver() });
    const seen: string[] = [];
    const off = subscribe('db.statement', ({ payload: { attribution } }) => {
      if (attribution?.entity === 'hold_key_things') seen.push(attribution.op);
    });
    try {
      await inOrg(() => db.things.holdKey('k')).catch(() => undefined);
      await inOrg(() => memoryTransactor().run(() => db.things.holdKeys(['a', 'b'])));
    } finally {
      off();
    }
    expect(seen).toEqual(['holdKeys']);
  });

  test('held to the root transaction end: a lockKey on the key waits for it', async () => {
    const db = database({ things }, { driver: memoryDriver() });
    const order: string[] = [];
    const release = Promise.withResolvers<void>();
    const held = inOrg(() =>
      memoryTransactor().run(async () => {
        await db.things.holdKey('k');
        order.push('held');
        await release.promise;
        order.push('commit');
      }),
    );
    await turn();
    const waiter = inOrg(() =>
      db.things.lockKey('k', () => {
        order.push('waiter');
      }),
    );
    await turn();
    expect(order).toEqual(['held']);
    release.resolve();
    await Promise.all([held, waiter]);
    expect(order).toEqual(['held', 'commit', 'waiter']);
  });

  test('released by a rollback too, and reentrant inside its own transaction', async () => {
    const db = database({ things }, { driver: memoryDriver() });
    const failed = new Error('the body failed');
    const rolledBack = await inOrg(() =>
      memoryTransactor().run(async () => {
        await db.things.holdKey('k');
        await db.things.holdKeys(['k', 'j']);
        expect(await db.things.lockKey('k', () => 'joined')).toBe('joined');
        throw failed;
      }),
    ).catch((error: unknown) => error);
    expect(rolledBack).toBe(failed);
    expect(await inOrg(() => db.things.lockKeys(['j', 'k'], () => 'free'))).toBe('free');
  });

  test('taken in a savepoint scope: held while it runs, released by its rollback, root open', async () => {
    const db = database({ things }, { driver: memoryDriver() });
    const failed = new Error('the scope failed');
    const order: string[] = [];
    await inOrg(() =>
      memoryTransactor().run(async () => {
        let other: Promise<void> | undefined;
        const caught = await memoryTransactor()
          .run(async () => {
            await db.things.holdKey('undone');
            other = outsideMemoryJournal(() =>
              inOrg(() =>
                db.things.lockKey('undone', () => {
                  order.push('other');
                }),
              ),
            );
            await turn();
            // Another unit of work is parked on the key while the savepoint holds it.
            expect(memoryLockWaiters()).toBe(1);
            throw failed;
          })
          .catch((error: unknown) => error);
        expect(caught).toBe(failed);
        // The root is still open, and the parked unit of work now has the key.
        await other;
        expect(order).toEqual(['other']);
      }),
    );
  });

  test('a lockKey waiting first and a holdKey after it, in one transaction, share one wait', async () => {
    const db = database({ things }, { driver: memoryDriver() });
    const release = Promise.withResolvers<void>();
    const other = inOrg(() =>
      memoryTransactor().run(async () => {
        await db.things.holdKey('k');
        await release.promise;
      }),
    );
    await turn();
    const order: string[] = [];
    const mine = inOrg(() =>
      memoryTransactor().run(async () => {
        const first = db.things.lockKey('k', () => {
          order.push('lockKey');
        });
        await turn();
        await Promise.all([first, db.things.holdKey('k')]);
        order.push('holdKey');
      }),
    );
    await turn();
    release.resolve();
    await Promise.all([other, mine]);
    expect(order).toEqual(['lockKey', 'holdKey']);
  });

  test('a root that joined a savepoint’s hold keeps the key when that savepoint rolls back', async () => {
    const db = database({ things }, { driver: memoryDriver() });
    const release = Promise.withResolvers<void>();
    const failed = new Error('the savepoint failed');
    const holder = inOrg(() =>
      memoryTransactor().run(async () => {
        await db.things.holdKey('k');
        await release.promise;
      }),
    );
    await turn();
    const order: string[] = [];
    const mine = inOrg(() =>
      memoryTransactor().run(async () => {
        const savepoint = memoryTransactor()
          .run(async () => {
            await db.things.holdKey('k');
            throw failed;
          })
          .catch((error: unknown) => error);
        await turn();
        const rootHold = db.things.holdKey('k');
        release.resolve();
        expect(await savepoint).toBe(failed);
        await rootHold;
        const third = outsideMemoryJournal(() =>
          inOrg(() =>
            db.things.lockKey('k', () => {
              order.push('third');
            }),
          ),
        );
        await turn();
        // The savepoint rolled back, and the root still holds the key it joined.
        expect(memoryLockWaiters()).toBe(1);
        order.push('root ends');
        return { third };
      }),
    );
    await holder;
    const { third } = await mine;
    await third;
    expect(order).toEqual(['root ends', 'third']);
  });

  test('inside a lockKey opened with no transaction, holdKey re-enters its key', async () => {
    const db = database({ things }, { driver: memoryDriver() });
    const answer = await inOrg(() =>
      db.things.lockKey('k', async () => {
        await db.things.holdKey('k');
        await db.things.holdKeys(['k', 'j']);
        return 'held';
      }),
    );
    expect(answer).toBe('held');
  });

  test('a savepoint inside a lockKey callback that rolls back releases what it held', async () => {
    const db = database({ things }, { driver: memoryDriver() });
    const failed = new Error('the savepoint failed');
    const rolledBack = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const order: string[] = [];
    const inside = inOrg(() =>
      db.things.lockKey('a', async () => {
        const caught = await memoryTransactor()
          .run(async () => {
            await db.things.holdKey('b');
            throw failed;
          })
          .catch((error: unknown) => error);
        expect(caught).toBe(failed);
        rolledBack.resolve();
        await finish.promise;
        order.push('callback ends');
      }),
    );
    await rolledBack.promise;
    // Another chain, outside the callback: `b` is free while the callback still runs.
    await inOrg(() =>
      db.things.lockKey('b', () => {
        order.push('b taken');
      }),
    );
    finish.resolve();
    await inside;
    expect(order).toEqual(['b taken', 'callback ends']);
  });

  test('a hold still waiting when its root rolls back leaves the key free, never stranded', async () => {
    const db = database({ things }, { driver: memoryDriver() });
    const release = Promise.withResolvers<void>();
    const failed = new Error('a sibling failed');
    const other = inOrg(() =>
      memoryTransactor().run(async () => {
        await db.things.holdKey('k');
        await release.promise;
      }),
    );
    await turn();
    let hold: Promise<unknown> = Promise.resolve();
    try {
      const rolledBack = await inOrg(() =>
        memoryTransactor().run(async () => {
          hold = db.things.holdKey('k').catch((error: unknown) => error);
          await Promise.all([hold, Promise.reject(failed)]);
        }),
      ).catch((error: unknown) => error);
      expect(rolledBack).toBe(failed);
      release.resolve();
      await other;
      // The wait ends after its root did: refused as a statement on it would be, and the key free.
      expect(codeOf(await hold)).toBe('X_DB_TRANSACTION_CLOSED');
      expect(await inOrg(() => db.things.lockKey('k', () => 'free'))).toBe('free');
    } finally {
      release.resolve();
      await Promise.allSettled([other, hold]);
    }
  });

  test('outside a transaction both are refused', async () => {
    const db = database({ things }, { driver: memoryDriver() });
    const refused = await inOrg(() =>
      Promise.all([
        db.things.holdKey('k').catch((error: unknown) => error),
        db.things.holdKeys(['a']).catch((error: unknown) => error),
      ]),
    );
    expect(refused.map(codeOf)).toEqual(['X_LOCK_HOLD_OUTSIDE_TX', 'X_LOCK_HOLD_OUTSIDE_TX']);
  });

  test("the tenant is lockKey's: org B's key does not wait on org A's", async () => {
    const db = database({ things }, { driver: memoryDriver() });
    const release = Promise.withResolvers<void>();
    const held = inOrg(() =>
      memoryTransactor().run(async () => {
        await db.things.holdKey('k');
        await release.promise;
      }),
    );
    await turn();
    expect(await inOrg(() => db.things.lockKey('k', () => 'free'), OTHER)).toBe('free');
    release.resolve();
    await held;
  });
});

describe('unit · the typed handle', () => {
  test('a hold names no transaction: tx is not one of its options', () => {
    const db = database({ things }, { driver: memoryDriver() });
    const tx = { id: 'named', onRollback: () => undefined };
    // @ts-expect-error a hold is taken in the transaction the call runs in, never one it names
    const named = (): Promise<void> => db.things.holdKey('k', { tx });
    // Not only a fresh literal: options built as `RepoOptions` with a `tx` are refused too.
    const options: RepoOptions = { orgId: ORG, tx };
    // @ts-expect-error a `tx` carried in a variable is refused as a literal one is
    const carried = (): Promise<void> => db.things.holdKey('k', options);
    // @ts-expect-error the same for every key at once
    const carriedKeys = (): Promise<void> => db.things.holdKeys(['k'], options);
    // The tenant is still an option: what is refused is `tx`, never options as such.
    const scoped = (): Promise<void> => db.things.holdKey('k', { orgId: ORG });
    const scopedKeys = (): Promise<void> => db.things.holdKeys(['k'], { orgId: ORG });
    expect([named, carried, carriedKeys, scoped, scopedKeys].map((call) => typeof call)).toEqual([
      'function',
      'function',
      'function',
      'function',
      'function',
    ]);
  });

  test('a hand-written Repo without them answers X_LOCK_UNSUPPORTED', async () => {
    const { holdKey: _holdKey, holdKeys: _holdKeys, ...bare } = memoryRepo(things);
    const table = tableFor(things, bare as Repo<typeof things.$row>);
    const refused = await inOrg(() =>
      Promise.all([
        table.holdKey('k').catch((error: unknown) => error),
        table.holdKeys(['k']).catch((error: unknown) => error),
      ]),
    );
    expect(refused.map(codeOf)).toEqual(['X_LOCK_UNSUPPORTED', 'X_LOCK_UNSUPPORTED']);
  });
});
