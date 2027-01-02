// A batch whose sender loses its claim between two statements of its own send, or while one of them waits:
// the sender on one connection of a real server and everybody else on another, each event placed by the
// statement it comes before. What all three drivers answer is `driver-enqueue-many-fixture.ts`. Skips
// unless `TEST_DATABASE_URL`.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { PgExecutor, UltimateError } from '@ultimat3/core';
import { probeDatabaseName, sweepProbeDatabases, uuidV7 } from '@ultimat3/core';
import type { PostgresClient } from '@ultimat3/db';
import { dbExecutor, postgresClient, raw } from '@ultimat3/db';
import type { ClaimedJob, EnqueueRequest, EnqueueResult, JobDriver } from './driver';
import { claimOf } from './driver';
import { NEXT_RUN_STEP } from './driver-enqueue';
import { postgresJobDriver } from './driver-pg';
import { SQL_ENQUEUE_MANY_RECORDED } from './driver-pg-enqueue-many';
import { SQL_ENQUEUE_AFTER_CANCEL_HELD, SQL_ENQUEUE_HELD } from './driver-pg-enqueue-sql';
import { SQL_JOBS_TABLE } from './driver-pg-sql';
import { cancelJobFor } from './job-status';
import { OWES_UNDO } from './steps-owed';
import type { StepRecord } from './steps-store';

const url = Bun.env['TEST_DATABASE_URL'] ?? '';
const PROBE_DB = probeDatabaseName('x_jobs_batch_send_live');
const TENANT = 't-1';
const LEASE_MS = 60_000;

const request = (key: string, queue: string): EnqueueRequest => ({
  ...{ id: uuidV7(), name: 'letter', queue, input: { key }, idempotencyKey: key },
  ...{ maxAttempts: 9, tenantId: TENANT },
});

describe.skipIf(url === '')('live · postgres · a batch whose sender loses its claim', () => {
  let admin: PostgresClient;
  let sender: PostgresClient;
  let others: PostgresClient;
  let store: JobDriver;

  beforeAll(async () => {
    admin = postgresClient({ url, role: 'web', profile: { max: 1 } });
    await sweepProbeDatabases(
      dbExecutor(() => admin),
      PROBE_DB,
    );
    await admin.execute(raw(`create database ${PROBE_DB}`));
    const own = new URL(url);
    own.pathname = `/${PROBE_DB}`;
    sender = postgresClient({ url: own.toString(), role: 'worker', profile: { max: 1 } });
    others = postgresClient({ url: own.toString(), role: 'worker', profile: { max: 3 } });
    for (const statement of SQL_JOBS_TABLE.split(';')) {
      if (statement.trim().length > 0) await others.execute(raw(statement));
    }
    store = postgresJobDriver({ executor: on(others) });
  });

  beforeEach(async () => {
    await others.execute(raw('delete from x_job_steps'));
    await others.execute(raw('delete from x_jobs'));
  });

  afterAll(async () => {
    await sender.close();
    await others.close();
    await admin.execute(raw(`drop database if exists ${PROBE_DB} with (force)`));
    await admin.close();
  });

  const on = (client: PostgresClient): PgExecutor => ({
    query: <R>(text: string, values: readonly unknown[]) => client.query<R>({ text, values }),
  });

  const claim = async (queue: string, workerId: string): Promise<ClaimedJob> => {
    const how = { queues: [queue], limit: 1, visibilityTimeoutMs: LEASE_MS, workerId };
    const [row] = await store.claim(how);
    return row ?? expect.unreachable(`a job of "${queue}" was due`);
  };

  /** What becomes of the job that holds one of the keys, once the batch has met it. */
  const OVER = {
    'has ended': async (held: ClaimedJob) => {
      expect(await store.ack(held.id, claimOf(held))).toBe(true);
    },
    'is being undone': async (held: ClaimedJob) => {
      expect(await cancelJobFor(store, { jobId: held.id, tenantId: TENANT })).toBeDefined();
    },
  };
  type How = keyof typeof OVER;
  const HOWS = Object.keys(OVER) as How[];

  /**
   * A batch of two, sent by a parent at work, that meets another's job under `met`: over as `how` says once
   * the batch has seen it. `send` is handed each statement of the sender's, which it is to let through.
   */
  async function batch(
    how: How,
    send: (at: number, text: string, go: () => Promise<unknown>, parent: ClaimedJob) => unknown,
  ) {
    await store.enqueue({ ...request('parent', 'parents'), name: 'parent' });
    const parent = await claim('parents', 'w1');
    const by = { job: parent.name, jobId: parent.id, ...claimOf(parent) };
    const began: StepRecord = {
      ...{ runId: parent.runId, name: 'send', status: 'started', startedAt: 1, attempts: 0 },
    };
    await store.steps.put({ ...began, output: 'list' }, by);
    await store.enqueue(request('met', 'held'));
    const held = await claim('held', 'w1');
    const charge = { runId: held.runId, name: 'charge', status: 'completed' } as const;
    await store.steps.put({ ...charge, startedAt: 1, attempts: 1, event: OWES_UNDO });

    const sent: string[] = [];
    const query = async <R>(text: string, values: readonly unknown[]): Promise<readonly R[]> => {
      const at = sent.push(text) - 1;
      if (at === 1) await OVER[how](held);
      const go = () => on(sender).query<R>(text, values);
      return (await send(at, text, go, parent)) as readonly R[];
    };
    const requests = [request('met', 'letters'), request('own', 'letters')];
    const said = await postgresJobDriver({ executor: { query } })
      .enqueueMany(requests, {
        ...{ step: { ...began, output: 'sent' }, by },
        recorded: () => expect.unreachable('one of them met a row'),
      })
      .then(
        (answers) => ({ answers, code: undefined }),
        (error: UltimateError) => ({ answers: [] as readonly EnqueueResult[], code: error.code }),
      );
    const rows = await on(others).query<{ key: string }>(
      `select idempotency_key as key from x_jobs where queue = 'letters' order by 1`,
      [],
    );
    const next = await on(others).query(
      `select 1 from x_job_steps where name = $1 and output is not null`,
      [NEXT_RUN_STEP],
    );
    const added = [
      ...rows.map((row) => row.key),
      ...next.map(() => 'met, behind the cancelled run'),
    ];
    return { ...said, sent, added, step: (await store.steps.get(parent.runId, 'send'))?.output };
  }

  /** Once a statement in this database waits for a row lock. Each look is a round trip of its own session. */
  const waitsForALock = async (statements = 1): Promise<void> => {
    const parked = `select 1 from pg_stat_activity where datname = $1 and wait_event_type = 'Lock'`;
    for (
      let looks = 0;
      (await on(others).query(parked, [PROBE_DB])).length < statements;
      looks += 1
    ) {
      if (looks > 2_000) expect.unreachable('the statement never waited for the row');
    }
  };

  /** The parent's lease has lapsed and another worker has the run. */
  const taken = async (parent: ClaimedJob): Promise<void> => {
    await store.nack(parent.id, { ...claimOf(parent), delayMs: 0 });
    expect((await claim('parents', 'w2')).id).toBe(parent.id);
  };

  /** Each way's last statement, the one that writes, and what it adds. */
  const WRITES = {
    'has ended': { text: SQL_ENQUEUE_HELD, adds: 'met' },
    'is being undone': {
      text: SQL_ENQUEUE_AFTER_CANCEL_HELD,
      adds: 'met, behind the cancelled run',
    },
  } as const;

  for (const how of HOWS) {
    const { text: last, adds } = WRITES[how];

    test(`its claim held, the job it met ${how}: that input is queued once`, async () => {
      const { answers, added, sent, step } = await batch(how, (_at, _text, go) => go());
      expect(sent.at(-1)).toBe(last);
      expect(answers.map((one) => one.deduped)).toEqual([false, false]);
      expect(added.toSorted()).toEqual([adds, 'own'].toSorted());
      // Whose job it met is for the sender to put down.
      expect(step).toBe('list');
    });

    test(`whichever statement its claim goes before, the job it met ${how}: nothing more is added`, async () => {
      for (let goes = 0; ; goes += 1) {
        await others.execute(raw('delete from x_job_steps'));
        await others.execute(raw('delete from x_jobs'));
        let gone = false;
        const { code, added, step } = await batch(how, async (at, _text, go, parent) => {
          if (at === goes) {
            await taken(parent);
            gone = true;
          }
          return go();
        });
        // Past the last of them: every statement has had its turn.
        if (!gone) {
          expect(goes).toBeGreaterThan(2);
          break;
        }
        expect({ goes, code, added, step }).toEqual({
          ...{ goes, code: 'X_JOB_LEASE_LOST', step: 'list' },
          added: goes === 0 ? [] : ['own'],
        });
      }
    });

    test(`its claim goes while the last statement waits for the row, the job it met ${how}: nothing more is added`, async () => {
      const { code, added, sent } = await batch(how, async (_at, text, go, parent) => {
        if (text !== last) return go();
        using session = await others.reserve();
        const tx = (sql: string, values: readonly unknown[] = []) =>
          session.query({ text: sql, values });
        await tx('begin');
        await tx(`update x_jobs set claims = claims + 1, claimed_by = 'w2' where id = $1`, [
          parent.id,
        ]);
        const waiting = go();
        await waitsForALock();
        await tx('commit');
        return waiting;
      });
      expect(sent.at(-1)).toBe(last);
      expect({ code, added }).toEqual({ code: 'X_JOB_LEASE_LOST', added: ['own'] });
    });
  }

  /** A run of each of these keys, which a cancel is undoing. */
  async function beingUndone(keys: readonly string[]): Promise<readonly string[]> {
    const ids: string[] = [];
    for (const key of keys) {
      await store.enqueue(request(key, 'held'));
      const held = await claim('held', 'w1');
      const charge = { runId: held.runId, name: 'charge', status: 'completed' } as const;
      await store.steps.put({ ...charge, startedAt: 1, attempts: 1, event: OWES_UNDO });
      await OVER['is being undone'](held);
      await others.execute(raw(`update x_jobs set queue = 'undone' where id = '${held.id}'`));
      ids.push(held.id);
    }
    return ids;
  }

  /** A parent at work, about to send one job for each of these keys. */
  async function parentOf(keys: readonly string[], client = sender) {
    await store.enqueue({ ...request(keys.join(), 'parents'), name: 'parent' });
    const parent = await claim('parents', 'w1');
    const by = { job: parent.name, jobId: parent.id, ...claimOf(parent) };
    const began: StepRecord = {
      ...{ runId: parent.runId, name: 'send', status: 'started', startedAt: 1, attempts: 0 },
    };
    await store.steps.put({ ...began, output: 'list' }, by);
    const requests = keys.map((key) => request(key, 'letters'));
    const sent: string[] = [];
    const executor: PgExecutor = {
      query: (text, values) => {
        sent.push(text);
        return on(client).query(text, values);
      },
    };
    const told: string[] = [];
    const go = () =>
      postgresJobDriver({ executor }).enqueueMany(requests, {
        ...{ step: { ...began, output: 'sent' }, by },
        recorded: () => void told.push('recorded'),
      });
    const step = async () => [...told, (await store.steps.get(parent.runId, 'send'))?.output];
    return { ids: requests.map(({ id = '' }) => id), go, sent, step };
  }

  test('behind two runs being undone, a batch is one statement with its step', async () => {
    await beingUndone(['b', 'a']);
    const { ids, go, sent, step } = await parentOf(['a', 'own', 'b']);
    const answers = await go();
    expect(sent).toEqual([SQL_ENQUEUE_MANY_RECORDED]);
    expect(answers.map(({ id, deduped }) => [id, deduped])).toEqual(ids.map((id) => [id, false]));
    expect(await step()).toEqual(['recorded', 'sent']);
  });

  for (const [how, locked, step] of [
    // The insert waits for that write itself, and finds the key free.
    ['is ended by a write under way', false, ['recorded', 'sent']],
    // Only locked, it keeps the key from the insert, which waits for nobody. What waits then is a query of
    // its own, which Postgres evaluates again once the row is had, and the row holds the key no more.
    ['is locked first and ended then, as a cancel does', true, ['list']],
  ] as const) {
    test(`behind a run that ${how}, an input is queued once and waits for nobody`, async () => {
      const [held] = await beingUndone(['met']);
      const parent = await parentOf(['met']);
      using session = await others.reserve();
      const tx = (text: string) => session.query({ text, values: [] });
      const end = () => tx(`update x_jobs set state = 'cancelled' where id = '${held}'`);
      await tx('begin');
      await (locked ? tx(`select 1 from x_jobs where id = '${held}' for update`) : end());
      const sending = parent.go();
      await waitsForALock();
      if (locked) await end();
      await tx('commit');
      expect(await sending).toMatchObject([{ id: parent.ids[0], deduped: false }]);
      const all = (sql: string) => on(others).query(sql, []);
      expect(await all(`select state from x_jobs where name = 'letter' order by state`)).toEqual([
        { state: 'cancelled' },
        { state: 'ready' },
      ]);
      expect(await all(`select 1 from x_job_steps where name = '${NEXT_RUN_STEP}'`)).toEqual([]);
      expect(await parent.step()).toEqual([...step]);
    });
  }

  // Locked in the order each batch names them, either held one end of the runs, came to the one in the middle,
  // and then wanted what the other had: a deadlock, which Postgres ends by failing one of them.
  test('two batches behind the same runs, in opposite orders, both get through', async () => {
    const keys = ['a', 'b', 'c', 'd', 'e'];
    const runs = await beingUndone(keys);
    const [one, other] = [await parentOf(keys), await parentOf(keys.toReversed(), others)];
    using middle = await others.reserve();
    await middle.query({ text: 'begin', values: [] });
    await middle.query({
      text: 'select 1 from x_jobs where id = $1 for update',
      values: [runs[2]],
    });
    const sending = Promise.all([one.go(), other.go()]);
    await waitsForALock(2);
    await middle.query({ text: 'commit', values: [] });
    const answers = (await sending).flat();
    // Whichever came second waits for the job the first had put there.
    expect(new Set(answers.map(({ id }) => id)).size).toBe(keys.length);
    expect(answers.filter(({ deduped }) => !deduped)).toHaveLength(keys.length);
  });
});
