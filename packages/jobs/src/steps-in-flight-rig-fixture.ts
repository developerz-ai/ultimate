// One job on a store of the harness's, driven an attempt at a time by the test: what the scenarios
// of `steps-in-flight-fixture.ts` and its neighbours share.

import { afterEach, expect } from 'bun:test';
import { ctxOf, frozenClock } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import type { ClaimedJob, JobDriver } from './driver';
import { installJobDriver, resetJobDriver } from './driver';
import { JobDrainedError } from './errors';
import { executeJob } from './execute';
import type { JobExecution } from './execute-result';
import type { AnyJobHandle, JobDefinition, JobRunArgs } from './job';
import { job, resetJobs } from './job';
import { memoryLeaseStore } from './leases';
import { resetLimiters } from './limiter';
import type { EndingsHarness } from './saga-endings-fixture';
import type { EventLookup } from './steps';
import { handBack } from './worker-hand-back';

const ORG = '0190a0a0-0000-7000-8000-0000000000a1';
export const LEASE_MS = 30_000;
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
/** What the cut-off leaves a run before its row goes back (`worker-drain-cutoff.ts`). */
export const HAND_BACK_MS = 1_000;

/** What the world outside the job answers: input to the worker, never a test's verdict. */
export class CarrierDown extends Error {
  constructor() {
    super('carrier down');
    this.name = 'CarrierDown';
  }
}

/** A promise opened by hand: a step ends when the test says, never when a timer does. */
/** The function of a step that is on the record: calling it is the failure. */
export const onRecord = (): string => expect.unreachable('it is on the record already');

export function gate(): { readonly opened: Promise<void>; open(): void } {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open: () => open() };
}

export interface Watched {
  ended?: JobExecution;
}

type Body = (args: JobRunArgs<object>, effects: string[]) => Promise<unknown>;

export function inFlightRig(harness: EndingsHarness) {
  const { time } = harness;
  afterEach(() => {
    resetJobs();
    resetLimiters();
    resetJobDriver();
  });

  /** A question to the store of the latest flow. */
  let ask = (): Promise<unknown> => Promise.resolve();

  /**
   * Turns of the event loop, and no time: the store answers when it answers. A round trip to it every
   * tenth turn: 20,000 turns alone are 20 ms, and one commit on a busy server takes longer.
   */
  const until = async (
    done: () => boolean | Promise<boolean>,
    never = 'the condition never held',
  ): Promise<void> => {
    for (let turns = 1; !(await done()); turns += 1) {
      if (turns > 20_000) expect.unreachable(never);
      await (turns % 10 === 0 ? ask() : time.flush(1));
    }
  };

  const flow = async (
    run: Body,
    declared: Partial<JobDefinition<object, unknown>> = {},
    events?: EventLookup,
  ) => {
    /** Calls the store has not answered yet. One a test holds back is none: it was never sent. */
    let owed = 0;
    const counted = <T extends object>(store: T): T =>
      Object.fromEntries(
        Object.entries(store).map(([name, member]: [string, unknown]) => [
          name,
          typeof member !== 'function'
            ? member
            : (...args: readonly unknown[]): unknown => {
                const answer: unknown = Reflect.apply(member, store, args);
                if (!(answer instanceof Promise)) return answer;
                owed += 1;
                return answer.finally(() => {
                  owed -= 1;
                });
              },
        ]),
      ) as T;
    const store: JobDriver = await harness.driver();
    const base: JobDriver = {
      ...counted(store),
      steps: counted(store.steps),
      ...(store.leases === undefined ? {} : { leases: counted(store.leases) }),
    };
    // Every driver but Redis keeps leases of its own; that one borrows memory's.
    const driver: JobDriver =
      base.leases === undefined ? { ...base, leases: memoryLeaseStore() } : base;
    installJobDriver(driver);
    // The error a settle wrote, off the settle itself: what a tenant may read of a row leaves it out,
    // and Redis has no other surface.
    let lastError: string | undefined;
    const { nack } = driver;
    driver.nack = async (jobId, options) => {
      const did = await nack.call(driver, jobId, options);
      if (did) lastError = options.error ?? lastError;
      return did;
    };
    const effects: string[] = [];
    let bodyOver = gate();
    const handle = job<object>({
      name: 'flow',
      tenant: () => ORG,
      input: t.object({}),
      idempotencyKey: () => 'k',
      retry: { attempts: 3, backoff: 'fixed', delay: 1_000, jitter: 'none' },
      ...declared,
      run: (args) => {
        const body = run(args, effects);
        body.then(bodyOver.open, bodyOver.open);
        return body;
      },
    }) as unknown as AnyJobHandle;
    const { id, runId } = await driver.enqueue({
      name: 'flow',
      queue: 'default',
      input: {},
      idempotencyKey: 'k',
      tenantId: ORG,
      maxAttempts: handle.retry.attempts,
    });
    ask = () => driver.steps.list(runId);
    const claim = (workerId = 'w') =>
      driver.claim({ queues: ['default'], limit: 1, visibilityTimeoutMs: LEASE_MS, workerId });
    let held: { readonly claimed: ClaimedJob; readonly worker: AbortController } | undefined;
    /** The store has answered all it was asked, and what the answers led to is asked too. */
    const answered = async (): Promise<void> => {
      for (let trips = 0; trips === 0 || owed > 0; trips += 1) {
        if (trips > 5_000) expect.unreachable('the store never answered');
        await driver.steps.list(runId);
        await time.flush(1);
      }
    };
    /**
     * Time goes by, but never under a call to the store: moved by itself, all of it was spent before a
     * busy server had answered once, and a timer won a race that no timer wins against a commit.
     */
    const pass = async (ms: number, step: number): Promise<void> => {
      for (let gone = 0; gone < ms; gone += step) {
        await answered();
        await time.advance(Math.min(step, ms - gone), step);
      }
    };
    const settlesWithin = async <T>(work: Promise<T>, limitMs: number, step = 50): Promise<T> => {
      let over = false;
      const watched = work.finally(() => {
        over = true;
      });
      watched.catch(() => undefined);
      for (let spent = 0; !over && spent < limitMs; spent += step) await pass(step, step);
      // The limit is on time, which stands still from here: a settle under way is the store's to answer.
      await until(() => over, `not over after ${limitMs} ms`);
      return watched;
    };

    /**
     * The attempt either ended or had every chance to: what a body over beside a running step
     * does next, with no timer moved.
     */
    const idle = async (watched: Watched): Promise<void> => {
      for (let turns = 0; turns < 60 && watched.ended === undefined; turns += 1) {
        await time.flush(1);
      }
    };

    return {
      driver,
      id,
      effects,
      claim,
      step: async (name: string) => {
        const record = await driver.steps.get(runId, name);
        return record === undefined ? undefined : `${record.status}:${record.attempts}`;
      },
      row: async () => {
        const row = await driver.tenantJobs?.status({ jobId: id, tenantId: ORG });
        if (row === undefined) return expect.unreachable('every driver keeps the row');
        return { state: row.state, attempt: row.attempt, lastError };
      },
      cancel: () => driver.tenantJobs?.cancel({ jobId: id, tenantId: ORG }),
      runId,
      /** Steps of an attempt that ran elsewhere: `[name, completedAt]`, as another release wrote them. */
      written: (rows: readonly (readonly [string, number])[]) =>
        Promise.all(
          rows.map(([name, completedAt]) =>
            driver.steps.put({
              runId,
              name,
              status: 'completed',
              output: name,
              startedAt: completedAt - 1,
              completedAt,
              attempts: 1,
            }),
          ),
        ),
      /** One claim run by a worker whose clock is `behindMs` behind the store's. */
      attempt: async (behindMs = 0) => {
        const [claimed] = await claim();
        if (claimed === undefined) return expect.unreachable('the row was due');
        const worker = new AbortController();
        held = { claimed, worker };
        const watched: Watched = {};
        bodyOver = gate();
        const { opened } = bodyOver;
        const done = executeJob({
          driver,
          claimed,
          handle,
          ctx: ctxOf({ role: 'worker', buildId: 'test', signal: worker.signal }),
          clock: frozenClock((await harness.now(driver)) - behindMs),
          ...(events === undefined ? {} : { events }),
        }).then((execution) => {
          watched.ended = execution;
          return execution;
        });
        done.catch(() => undefined);
        return { done, watched, bodyOver: opened };
      },
      /**
       * The body is over, and the attempt had every chance to end with it. A step's record says less: it
       * is there for others before the server's answer is with the attempt.
       */
      over: async (first: { readonly bodyOver: Promise<void>; readonly watched: Watched }) => {
        await first.bodyOver;
        await idle(first.watched);
      },
      /** The worker's drain cut-off: the body is told to stop, its row goes back `HAND_BACK_MS` on. */
      drain: () =>
        held?.worker.abort(
          new JobDrainedError({ workerId: 'w', signal: 'SIGTERM', handBackInMs: HAND_BACK_MS }),
        ),
      /** The hand-back itself, as the worker sends it. Matches nothing once the attempt has settled. */
      handBack: async () => {
        if (held !== undefined)
          await handBack(driver, [held.claimed], { delayMs: 0, workerId: 'w' });
      },
      elapse: (ms: number) => harness.elapse(driver, ms),
      pass,
      settlesWithin,
      /** How the attempt ended, with no more than `limitMs` gone by. */
      endsWithin: ({ done }: { readonly done: Promise<JobExecution> }, limitMs: number) =>
        settlesWithin(done, limitMs),
      idle,
    };
  };

  return { until, flow };
}
