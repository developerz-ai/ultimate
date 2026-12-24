// The processes of a simulated fleet and every call they have on the wire. A call parks until the
// schedule picks it, lands on the real store, and its answer may park again: between the two, any
// other process moves. A process can die, stall or drain with calls in either half.

import { asyncContext } from '@ultimat3/core';
import { dbUnavailable } from '@ultimat3/db';
import type { ClaimedJob } from './driver';
import { JobDrainedError } from './errors';
import type { SimTime } from './sim-time-fixture';

/** One claim a worker was handed, and how far it got with it. */
export interface SimHeld {
  readonly row: ClaimedJob;
  stage: 'claimed' | 'admitted' | 'running' | 'over';
}

export interface SimActor {
  readonly name: string;
  readonly role: 'worker' | 'relay' | 'leader';
  dead: boolean;
  draining: boolean;
  /** Nothing of this process's moves before then. */
  stalledUntil: number;
  /** A claim pass is out: no second one until it is answered, as the claim loop holds. */
  asking: boolean;
  /** It asked for nothing, its slots still held by a hook: no pass before then. */
  restsUntil: number;
  readonly drain: AbortController;
  readonly held: SimHeld[];
  /** What ends a wait this process is in, when the process dies. */
  readonly waits: Set<(reason: unknown) => void>;
}

export interface SimCall {
  readonly actor: SimActor;
  readonly label: string;
  /** It moves a row, a step or a slot: not a read, and not a renewal. */
  readonly changes: boolean;
  /** Not sent, sent and unanswered, or sent by a process that is gone. */
  stage: 'unsent' | 'unanswered' | 'orphaned';
  send(): Promise<unknown>;
  answer(): void;
  refuse(reason: unknown): void;
}

export interface SimFleet {
  /** The process whose code is running here, across awaits. */
  current(): SimActor | undefined;
  as<T>(actor: SimActor, work: () => T): T;
  spawn(role: SimActor['role'], name: string): SimActor;
  readonly actors: readonly SimActor[];
  /** Every call waiting for the schedule, oldest first. */
  readonly calls: readonly SimCall[];
  /** `landed` hears the store's own answer as it lands; the caller hears it when picked again. */
  call<T>(
    actor: SimActor,
    label: string,
    send: () => Promise<T>,
    landed: (answer: { readonly value: T } | { readonly error: unknown }) => void,
    answered?: (value: T) => void,
  ): Promise<T>;
  take(call: SimCall): void;
  park(call: SimCall): void;
  /** Time passing in a body, ended early by the death of its process. */
  wait(ms: number): Promise<void>;
  /** A wait only `signal`, or the death of the process, ends. */
  hang(signal: AbortSignal): Promise<never>;
  kill(actor: SimActor, orphan?: SimCall): void;
  /** Let what dead processes still waited on end: no call of theirs lands, and no pass leaks. */
  bury(): Promise<void>;
  drain(actor: SimActor): void;
}

const CHANGES = /^(claim|ack|nack|enqueue|step\.put|slot\.acquire|outbox\.mark)/;

const planted = new WeakSet<object>();

/** What a real driver raises when its connection is gone: every fault a call can meet. */
export function simFault(detail: string): Error {
  const error = dbUnavailable(`simulated: ${detail}`);
  planted.add(error);
  return error;
}

export const isSimFault = (value: unknown): boolean =>
  typeof value === 'object' && value !== null && planted.has(value);

const running = asyncContext<SimActor>('the simulated process');

/** Who is running here, for the clock: a timer belongs to the process that armed it. */
export const simOwner = (): SimActor | undefined => running.get();

export function simFleet(time: SimTime): SimFleet {
  const actors: SimActor[] = [];
  const calls: SimCall[] = [];
  const take = (call: SimCall): void => {
    const at = calls.indexOf(call);
    if (at >= 0) calls.splice(at, 1);
  };

  const pending = <T>(
    start: (settle: (value: T) => void, fail: (reason: unknown) => void) => void,
  ) =>
    new Promise<T>((resolve, reject) => {
      const actor = running.get();
      if (actor?.dead) return reject(simFault(`process ${actor.name} is gone`));
      const fail = (reason: unknown): void => {
        actor?.waits.delete(fail);
        reject(reason);
      };
      actor?.waits.add(fail);
      start((value) => {
        actor?.waits.delete(fail);
        resolve(value);
      }, fail);
    });

  return {
    actors,
    calls,
    current: () => running.get(),
    as: (actor, work) => running.run(actor, work),
    spawn(role, name) {
      const actor: SimActor = {
        name,
        role,
        dead: false,
        draining: false,
        stalledUntil: 0,
        asking: false,
        restsUntil: 0,
        drain: new AbortController(),
        held: [],
        waits: new Set(),
      };
      actors.push(actor);
      return actor;
    },
    call<T>(
      actor: SimActor,
      label: string,
      send: () => Promise<T>,
      landed: (answer: { readonly value: T } | { readonly error: unknown }) => void,
      answered?: (value: T) => void,
    ) {
      if (actor.dead) return Promise.reject(simFault(`process ${actor.name} is gone`));
      return new Promise<T>((resolve, reject) => {
        let answer: { readonly value: T } | { readonly error: unknown } | undefined;
        calls.push({
          actor,
          label,
          changes: CHANGES.test(label),
          stage: 'unsent',
          async send() {
            try {
              answer = { value: await time.real(send) };
            } catch (error) {
              answer = { error };
            }
            landed(answer);
          },
          answer() {
            if (answer === undefined) return reject(simFault(`${label} was never sent`));
            if ('error' in answer) return reject(answer.error);
            answered?.(answer.value);
            resolve(answer.value);
          },
          refuse: reject,
        });
      });
    },
    take,
    park: (call) => {
      calls.push(call);
    },
    wait: (ms) => pending<void>((settle) => void time.after(ms, () => settle())),
    hang: (signal) =>
      pending<never>((_settle, fail) => {
        const over = (): void => fail(signal.reason);
        if (signal.aborted) over();
        else signal.addEventListener('abort', over, { once: true });
      }),
    kill(actor, orphan) {
      actor.dead = true;
      const gone = simFault(`process ${actor.name} died`);
      for (const call of calls.filter((one) => one.actor === actor && one.stage !== 'orphaned')) {
        take(call);
        if (call !== orphan) call.refuse(gone);
      }
      if (orphan !== undefined) {
        orphan.stage = 'orphaned';
        orphan.refuse(gone);
        calls.push(orphan);
      }
      for (const end of [...actor.waits]) end(gone);
    },
    async bury() {
      for (;;) {
        const over = time.timers().filter((timer) => (timer.owner as SimActor | undefined)?.dead);
        if (over.length === 0) return;
        for (const timer of over) {
          time.drop(timer);
          if (timer.every === undefined) timer.fire();
        }
        // A retry of the dead process's may arm the next one: until it has none.
        await time.turn();
      }
    },
    drain(actor) {
      actor.draining = true;
      actor.drain.abort(new JobDrainedError({ workerId: actor.name, signal: 'SIGTERM' }));
    },
  };
}
