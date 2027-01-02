// A batch whose worker is killed, SIGKILL and all, at each point of its life, on a real Postgres and a real
// Redis. Whatever the point: each job of the batch is sent once, and what follows it is reached once. What
// the memory driver does at the same points is `job-batch-fixture.ts`. Skips without its server.

import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { probeDatabaseName, sweepProbeDatabases } from '@ultimat3/core';
import { dbExecutor, postgresClient, raw } from '@ultimat3/db';
import type { JobDriver } from './driver';
import { claimOf, installJobDriver, resetJobDriver } from './driver';
import { SQL_JOBS_TABLE } from './driver-pg-ddl';
import { resetJobs } from './job';
import type { KillArgs, KillPoint } from './job-batch-kill-fixture';
import {
  KILL_POINTS,
  killJobs,
  partsOf,
  storeOf,
  undoes,
  workOnce,
} from './job-batch-kill-fixture';

/** A point takes a lease and two looks. Far past both on a busy machine, and short of the test's own end. */
const DEADLINE_MS = 90_000;
const TEST_MS = 120_000;
const PAUSE_MS = 50;
const PROGRAM = `${import.meta.dir}/job-batch-kill-fixture.ts`;

type Place = Pick<KillArgs, 'store' | 'url' | 'prefix'>;
type Stores = Pick<ReturnType<typeof storeOf>, 'driver' | 'forgetful'>;

/** Here the jobs that went out are over by the retry, and nothing in the queue says that they ever were. */
const FORGOTTEN: KillPoint = 'the first thousand sent, and no answer read';

/** Those the run comes to only once it has parked, or its jobs have ended: they are kept until then. */
const LATE: ReadonlySet<KillPoint> = new Set<KillPoint>([
  'woken, and the answer not on record',
  'the answer on record, and nothing done with it',
  'an undo begun, and not on record',
]);

async function until<T>(what: string, ask: () => Promise<T | undefined>): Promise<T> {
  const ends = performance.now() + DEADLINE_MS;
  for (;;) {
    const found = await ask();
    if (found !== undefined) return found;
    if (performance.now() > ends) return expect.unreachable(`never came: ${what}`);
    await Bun.sleep(PAUSE_MS); // real-clock: a worker in another process, which no fake timer moves
  }
}

/** One batch whose first worker dies at `point`, and the one that finds what it left. */
async function killedAt(stores: Stores, place: Place, point: KillPoint) {
  const { driver } = stores;
  const letters: JobDriver = point === FORGOTTEN ? stores.forgetful : driver;
  const index = KILL_POINTS.indexOf(point);
  const did: string[] = [];
  const { send, month } = killJobs({
    ...{ point, index, at: () => Promise.resolve() },
    did: (what) => Promise.resolve(void did.push(what)),
  });
  const { id, runId } = await month.enqueue({});

  /** Every job of the batch that is due, done. */
  const sent: string[] = [];
  const workLetters = async (): Promise<void> => {
    const claims = await letters.claim({
      ...{ queues: [send.queue], limit: 1_000, visibilityTimeoutMs: 60_000, workerId: 'letters' },
    });
    sent.push(...claims.map((claimed) => String((claimed.input as { part: string }).part)));
    await Promise.all(claims.map((claimed) => letters.ack(claimed.id, claimOf(claimed))));
  };

  const args: KillArgs = { ...place, point };
  const program = Bun.spawn(['bun', PROGRAM], {
    stdin: new Blob([JSON.stringify(args)]),
    ...{ stdout: 'pipe', stderr: 'pipe', timeout: DEADLINE_MS },
  });
  if (LATE.has(point)) {
    await until(`${point}: parked`, async () =>
      (await driver.steps.get(runId, 'letters')) === undefined ? undefined : true,
    );
    await until(`${point}: dead`, async () => {
      await workLetters();
      return program.exitCode ?? program.signalCode ?? undefined;
    });
  }
  await program.exited;
  const said = await new Response(program.stderr).text();
  expect({ point, signal: program.signalCode, said }).toEqual({ point, signal: 'SIGKILL', said });

  const ended = await until(`${point}: ended`, async () => {
    await workLetters();
    await workOnce(driver, month, 'the next one');
    const { done, failed } = (await driver.tally?.([id])) ?? expect.unreachable('both tally');
    return done + failed === 0 ? undefined : { done, failed };
  });
  // What was sent twice would be due by now: a job of the batch waits for nothing.
  await workLetters();
  const printed = await new Response(program.stdout).text();
  const before = printed.split('\n').filter((line) => line !== '');
  return { ended, sent, did: [...before, ...did] };
}

async function allPoints(stores: Stores, place: Place): Promise<void> {
  installJobDriver(stores.driver);
  const seen = await Promise.all(
    KILL_POINTS.map(async (point) => ({
      point,
      ...(await killedAt(stores, place, point)),
    })),
  );
  for (const { point, ended, sent, did } of seen) {
    const parts = partsOf(point);
    const [completed, gone] = point === FORGOTTEN ? [0, parts.length] : [parts.length, 0];
    const none = { failed: 0, cancelled: 0, unfinished: 0, failures: [] };
    const answer = { ...none, total: parts.length, completed, gone };
    const closed = did.filter((line) => line.startsWith('close '));
    expect({ point, sent: sent.toSorted() }).toEqual({ point, sent: parts.toSorted() });
    expect({
      ...{ point, ended, answers: closed.map((line) => JSON.parse(line.slice(6)) as unknown) },
      did: did.map((line) => line.split(' ')[0]),
    }).toEqual({
      ...{ point, answers: [answer] },
      ended: undoes(point) ? { done: 0, failed: 1 } : { done: 1, failed: 0 },
      did: [
        ...['open', 'list'],
        // Nothing was sent by it, so it is asked for again.
        ...(point === 'the list asked, and not on record' ? ['list'] : []),
        ...['close', ...(undoes(point) ? ['release'] : [])],
      ],
    });
  }
}

// Out here, where a skipped run reaches it as well: what this file registers as it loads is no other's.
afterAll(() => {
  resetJobs();
  resetJobDriver();
});

describe('live · a batch whose worker is killed', () => {
  afterEach(() => {
    resetJobs();
    resetJobDriver();
  });

  const pgUrl = Bun.env['TEST_DATABASE_URL'] ?? '';
  test.skipIf(pgUrl === '')(
    'postgres: at any point, each job is sent once and what follows is reached once',
    async () => {
      const name = probeDatabaseName('x_jobs_batch_kill_live');
      const admin = postgresClient({ url: pgUrl, role: 'web', profile: { max: 1 } });
      await sweepProbeDatabases(
        dbExecutor(() => admin),
        name,
      );
      await admin.execute(raw(`create database ${name}`));
      const own = new URL(pgUrl);
      own.pathname = `/${name}`;
      const place: Place = { store: 'pg', url: own.toString(), prefix: '' };
      const stores = storeOf(place);
      try {
        const ddl = postgresClient({ url: place.url, role: 'web', profile: { max: 1 } });
        for (const statement of SQL_JOBS_TABLE.split(';')) {
          if (statement.trim().length > 0) await ddl.execute(raw(statement));
        }
        await ddl.close();
        await allPoints(stores, place);
      } finally {
        await stores.close();
        await admin.execute(raw(`drop database if exists ${name} with (force)`));
        await admin.close();
      }
    },
    TEST_MS,
  );

  const redisUrl = Bun.env['TEST_REDIS_URL'] ?? '';
  test.skipIf(redisUrl === '')(
    'redis: at any point, each job is sent once and what follows is reached once',
    async () => {
      const prefix = `xlive-batch-kill-${crypto.randomUUID()}`;
      const place: Place = { store: 'redis', url: redisUrl, prefix };
      const stores = storeOf(place);
      try {
        await allPoints(stores, place);
      } finally {
        await stores.close();
        const sweeper = new Bun.RedisClient(redisUrl);
        // `KEYS` over the namespace this run owns, in a teardown only — never a path the driver takes.
        const found: unknown = await sweeper.send('KEYS', [`{${prefix}}:*`]);
        const keys = Array.isArray(found) ? found.map(String) : [];
        if (keys.length > 0) await sweeper.send('DEL', keys);
        sweeper.close();
      }
    },
    TEST_MS,
  );
});
