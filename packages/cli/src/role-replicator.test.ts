// The `replicator` role's refusals and its one happy path. The feed itself is proved against a
// real walsender in `@ultimat3/realtime`; what is pinned here is that this role selects the
// Postgres feed at all — it was unreachable, and the class of bug is a driver nothing constructs.

import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { readinessChecks } from '@ultimat3/core';
import { clearRegistry, entity, text, uuid } from '@ultimat3/entity';
import type { Replicator, ReplicatorStats, Transport } from '@ultimat3/realtime/server';
import { InProcessTransport } from '@ultimat3/realtime/server';
import {
  REPLICATOR_READINESS_CHECK,
  replicatedRelations,
  startReplicator,
  watchReplicatorReadiness,
} from './role-replicator';
import type { DevServices } from './runtime-bindings';

const embedded: DevServices = {
  root: '/tmp',
  stateDir: '/tmp/x-replicator-test',
  db: { name: 'db', mode: 'embedded', url: 'pglite:///tmp/pgdata', detail: 'PGlite' },
  events: { name: 'events', mode: 'embedded', url: 'inproc://events', detail: 'in-process' },
  storage: { name: 'storage', mode: 'embedded', url: 'file:///tmp/s', detail: 'local' },
};

const external: DevServices = {
  ...embedded,
  db: {
    name: 'db',
    mode: 'external',
    url: 'postgres://app:secret@localhost:5432/postly',
    detail: 'DATABASE_URL',
  },
};

const ENV = { DATABASE_URL: 'postgres://app:secret@localhost:5432/postly' };

let transport: Transport;

beforeEach(() => {
  clearRegistry();
  transport = new InProcessTransport();
});

afterEach(async () => {
  clearRegistry();
  await transport.close();
});

const declarePost = (): void => {
  entity('post', { columns: { id: uuid().primaryKey(), title: text() } });
};

describe('x dev --role replicator', () => {
  test('the embedded database is refused, with the env var that makes it work', async () => {
    declarePost();
    let thrown: unknown;
    try {
      await startReplicator({ services: embedded, env: {}, transport, dev: true });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeUltimateError('X_CLI_BAD_FLAG');
    // The old refusal said "not a dev role", which sent an agent looking for a flag to drop.
    expect((thrown as { fix: string }).fix).toContain('DATABASE_URL=postgres://');
    expect((thrown as { cause: string }).cause).toContain('PGlite');
  });

  test('an app with no entities is refused: the feed would match nothing', async () => {
    let thrown: unknown;
    try {
      await startReplicator({ services: external, env: ENV, transport, dev: true });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeUltimateError('X_CLI_BAD_FLAG');
    expect((thrown as { fix: string }).fix).toContain('x g entity');
  });

  test('a slot name that is not a postgres identifier is refused before any connection', async () => {
    declarePost();
    await expect(
      startReplicator({
        services: external,
        env: { ...ENV, REPLICATION_SLOT: 'Not An Identifier' },
        transport,
        dev: true,
      }),
    ).rejects.toThrow(/not a lower-case postgres identifier/);
  });

  test('a REPLICATION_URL for a different database is refused, not silently preferred', async () => {
    declarePost();
    await expect(
      startReplicator({
        services: external,
        env: { ...ENV, REPLICATION_URL: 'postgres://repl:x@localhost:5432/other' },
        transport,
        dev: true,
      }),
    ).rejects.toThrow(/REPLICATION_URL names/);
  });

  /**
   * The feed's filter is a list of RELATION names: `PgReplicationStream` matches every pgoutput
   * Relation message with `#entities.has(relation.name)`, and `warnPartialIdentity` matches the
   * same list against `pg_class.relname`. Both are the physical table. An entity NAME is the
   * framework's own registry key and is a different string the moment `table:` is declared.
   *
   * `examples/dummy` cannot catch this: all six of its entities have `name === table`, so a
   * fixture built from them passes with either projection. This one is `billingAccount` on
   * `billing_accounts` — different strings, and only one of them is a relation.
   */
  test('the feed is filtered by the physical TABLE, never by the entity name', () => {
    entity('billingAccount', {
      table: 'billing_accounts',
      columns: { id: uuid().primaryKey(), note: text() },
    });
    expect(replicatedRelations()).toEqual(['billing_accounts']);
  });

  test('two entities on one table give the feed that relation once', () => {
    entity('billingAccount', {
      table: 'billing_accounts',
      columns: { id: uuid().primaryKey(), note: text() },
    });
    entity('billingArchive', {
      table: 'billing_accounts',
      columns: { id: uuid().primaryKey(), note: text() },
    });
    expect(replicatedRelations()).toEqual(['billing_accounts']);
  });

  /**
   * A view has no WAL of its own and Postgres refuses it in a publication (22023), so one listed
   * here took the role down at `CREATE PUBLICATION` on every boot of an app that declares one.
   */
  test('a view, plain or materialized, is no relation the feed can publish', () => {
    entity('billingAccount', {
      table: 'billing_accounts',
      columns: { id: uuid().primaryKey(), note: text() },
    });
    entity('account_notes', {
      columns: { id: uuid().primaryKey(), note: text() },
      view: { sql: 'select id, note from billing_accounts' },
    });
    entity('account_totals', {
      columns: { id: uuid().primaryKey(), note: text() },
      view: { sql: 'select id, note from billing_accounts', materialized: true },
    });
    expect(replicatedRelations()).toEqual(['billing_accounts']);
  });

  /**
   * A live change is addressed by its row's text `id`, so a table without one cannot be carried:
   * listed, its first replicated change ended the stream with X_REPLICATION_PROTOCOL, and since
   * that change is never confirmed every restart read it again, holding `/readyz` at 503 for good
   * (#1523: a composite-keyed catalog written by a scheduled job during a rolling deploy).
   */
  test('a table with no id column is no relation the feed can carry', () => {
    entity('billingAccount', {
      table: 'billing_accounts',
      columns: { id: uuid().primaryKey(), note: text() },
    });
    entity('plans', {
      columns: { code: text(), currency: text(), note: text() },
      primaryKey: ['code', 'currency'],
    });
    entity('slugs', { columns: { slug: text().primaryKey(), note: text() } });
    expect(replicatedRelations()).toEqual(['billing_accounts']);
  });

  /**
   * The same fact through the real call chain, so the projection above is proved to be the one
   * `selectChangeFeed` is handed. `PgReplicationStream`'s constructor screens every entry with
   * `assertIdentifier`, and `billingAccount` is not a lower-case postgres identifier while
   * `billing_accounts` is — so the entity name is refused *before any connection* and the table
   * gets past the screen to fail on the database that is not there.
   */
  test('the value that reaches selectChangeFeed passes the identifier screen', async () => {
    entity('billingAccount', {
      table: 'billing_accounts',
      columns: { id: uuid().primaryKey(), note: text() },
    });

    let thrown: unknown;
    try {
      await startReplicator({ services: external, env: ENV, transport, dev: true });
    } catch (error) {
      thrown = error;
    }

    // It must still fail — there is no database — so the assertion below cannot pass vacuously.
    if (thrown === undefined) expect.unreachable('the replicator started without a database');
    const raw = (thrown as { cause?: unknown }).cause;
    const cause = typeof raw === 'string' ? raw : '';
    expect(cause).not.toContain('not a lower-case postgres identifier');
    expect(cause).not.toContain('billingAccount');
  });

  test('the entity list comes from the app registry, so the feed filters what the app declared', async () => {
    declarePost();
    entity('comment', { columns: { id: uuid().primaryKey(), body: text() } });
    // Proven through the refusal path rather than a live connection: with entities registered the
    // role gets past its own preflight and fails only on the database that is not there.
    await expect(
      startReplicator({ services: external, env: ENV, transport, dev: true }),
    ).rejects.toThrow();
  });
});

// A replication stream that ends is restarted by the replicator itself, and for as long as that
// takes this process replicates nothing. `/readyz` used to read only the transport, so a pod whose
// stream was dead stayed in rotation as the database's one replicator.
describe('the replicator readiness check', () => {
  test('follows `running`: failing while the stream is down, ok once it is back', () => {
    const replicator = { running: true };
    const unregister = watchReplicatorReadiness(replicator);
    try {
      expect(readinessChecks()[REPLICATOR_READINESS_CHECK]).toBe('ok');
      // The stream ended on its own; the takeover loop has not brought it back yet.
      replicator.running = false;
      expect(readinessChecks()[REPLICATOR_READINESS_CHECK]).toBe('failing');
      replicator.running = true;
      expect(readinessChecks()[REPLICATOR_READINESS_CHECK]).toBe('ok');
    } finally {
      unregister();
    }
    // Unregistered with the role: a stopped replicator must not hold a pod's readiness red.
    expect(Object.hasOwn(readinessChecks(), REPLICATOR_READINESS_CHECK)).toBe(false);
  });
});

/**
 * A replicator that answers `start()` from a script: `false` is "another process holds the lock",
 * which is the one outcome the role decides about. The feed and the lock behind a real one are
 * proved in `@ultimat3/realtime`; what is pinned here is what the ROLE does with the answer.
 */
const scripted = (answers: readonly boolean[]) => {
  let calls = 0;
  let stops = 0;
  let pumping = false;
  const stats: ReplicatorStats = {
    published: 0,
    skipped: 0,
    outOfOrder: 0,
    restarts: 0,
    failure: null,
  };
  const replicator: Replicator = {
    start: async () => {
      const answer = answers[Math.min(calls, answers.length - 1)] ?? false;
      calls += 1;
      pumping = answer;
      return answer;
    },
    stop: async () => {
      stops += 1;
      pumping = false;
    },
    get running() {
      return pumping;
    },
    lastLsn: () => null,
    stats: () => stats,
    // The real one is jittered and seconds long; the loop's shape is what is under test.
    retryDelayMs: () => 1,
  };
  return {
    replicator,
    create: () => replicator,
    calls: () => calls,
    stops: () => stops,
  };
};

/** One fake millisecond, then every promise the timers it fired chained: the standby's own pace. */
const tick = async (): Promise<void> => {
  jest.advanceTimersByTime(1);
  for (let left = 0; left < 20; left += 1) await Promise.resolve();
};

/** The condition, within 200 fake milliseconds — a bound no loaded runner stretches. */
const until = async (condition: () => boolean, label: string): Promise<void> => {
  for (let left = 200; left > 0; left -= 1) {
    if (condition()) return;
    await tick();
  }
  if (!condition()) expect.unreachable(`never held within 200 fake ms: ${label}`);
};

describe('losing the advisory lock', () => {
  // The standby's retry is a `setTimeout` it arms itself: Bun's fake clock moves it by hand.
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  test('an x dev boot that loses the lock refuses with X_REPLICATOR_SLOT_HELD', async () => {
    declarePost();
    const fake = scripted([false]);
    let thrown: unknown;
    try {
      await startReplicator({
        services: external,
        env: ENV,
        transport,
        dev: true,
        create: fake.create,
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeUltimateError('X_REPLICATOR_SLOT_HELD');
  });

  /**
   * A container that threw here crash-looped, and under the chart's rolling update the old holder
   * is never terminated while the new pod is unready — so every helm rollout stalled. The loser
   * stays up, `/readyz` false, and keeps asking for the slot until the holder lets go.
   */
  test('a container boot that loses the lock stays up and unready', async () => {
    declarePost();
    const fake = scripted([false, false, true]);
    const running = await startReplicator({
      services: external,
      env: ENV,
      transport,
      dev: false,
      create: fake.create,
    });
    try {
      expect(readinessChecks()[REPLICATOR_READINESS_CHECK]).toBe('failing');
      await until(() => fake.calls() >= 3, 'the standby to ask again');
      expect(readinessChecks()[REPLICATOR_READINESS_CHECK]).toBe('ok');
    } finally {
      await running.stop();
    }
    expect(fake.stops()).toBe(1);
    expect(Object.hasOwn(readinessChecks(), REPLICATOR_READINESS_CHECK)).toBe(false);
  });

  test('a stopped standby asks for the slot no more', async () => {
    declarePost();
    const fake = scripted([false]);
    const running = await startReplicator({
      services: external,
      env: ENV,
      transport,
      dev: false,
      create: fake.create,
    });
    await until(() => fake.calls() >= 2, 'the standby to ask again');
    await running.stop();
    const asked = fake.calls();
    // Fifty retry delays of fake time: a standby still armed would have asked by now.
    for (let left = 50; left > 0; left -= 1) await tick();
    expect(fake.calls()).toBe(asked);
  });

  // A standby ask in flight when the role stops can still be granted afterwards. The role's own
  // stop has already run, so nothing else would ever release that slot: the grant is given back.
  // The fake's `stop` does not wait out a start in flight — the `Replicator` contract does not
  // promise that, and `create` hands the role any implementation.
  test('a standby grant that lands after stop is released, never kept', async () => {
    declarePost();
    let calls = 0;
    let stops = 0;
    let pumping = false;
    let grant: (held: boolean) => void = () => undefined;
    const replicator: Replicator = {
      start: () => {
        calls += 1;
        if (calls === 1) return Promise.resolve(false);
        return new Promise<boolean>((resolve) => {
          grant = (held) => {
            pumping = held;
            resolve(held);
          };
        });
      },
      stop: async () => {
        stops += 1;
        pumping = false;
      },
      get running() {
        return pumping;
      },
      lastLsn: () => null,
      stats: () => ({ published: 0, skipped: 0, outOfOrder: 0, restarts: 0, failure: null }),
      retryDelayMs: () => 1,
    };
    const running = await startReplicator({
      services: external,
      env: ENV,
      transport,
      dev: false,
      create: () => replicator,
    });
    await until(() => calls >= 2, 'the standby to ask again');
    await running.stop();
    expect(stops).toBe(1);
    grant(true);
    await until(() => stops >= 2, 'the late grant to be released');
    expect(replicator.running).toBe(false);
  });

  test('container refusal names ROLE, not x dev', async () => {
    declarePost();
    let thrown: unknown;
    try {
      await startReplicator({ services: embedded, env: {}, transport, dev: false });
    } catch (error) {
      thrown = error;
    }
    if (thrown === undefined) expect.unreachable('the embedded database was not refused');
    const said = `${(thrown as { cause: string }).cause} ${(thrown as { fix: string }).fix}`;
    expect(said).toContain('ROLE=replicator');
    expect(said).toContain('DATABASE_URL');
    // Pasted from its first character (`bun run scripts/fix-prose.ts`): the env, then the command.
    expect((thrown as { fix: string }).fix).toMatch(/^DATABASE_URL=\S+ ROLE=replicator bun /);
    expect(said).not.toContain('x dev');
    expect(said).not.toContain('--role');
  });

  test('a container with no entities is refused without naming x dev', async () => {
    let thrown: unknown;
    try {
      await startReplicator({ services: external, env: ENV, transport, dev: false });
    } catch (error) {
      thrown = error;
    }
    if (thrown === undefined) expect.unreachable('an empty entity list was not refused');
    const said = `${(thrown as { cause: string }).cause} ${(thrown as { fix: string }).fix}`;
    expect(said).toContain('x g entity');
    expect(said).not.toContain('x dev');
    expect(said).not.toContain('--role');
  });
});
