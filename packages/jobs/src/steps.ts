// Durable steps — the heart of the package. Each step's result is PERSISTED before the next
// one starts, so a retry replays completed steps from storage instead of re-executing them:
// the welcome email is not sent twice because step 3 failed. That makes step names the replay
// key, which is why they must be deterministic and unique within a run (X_STEP_DUPLICATE).
//
// Suspension (sleep / waitForEvent) unwinds the run by throwing a StepSuspension. The worker
// catches it and re-queues the job for `resumeAt` instead of holding a process for three days.
// `waitForEvent` is `steps-wait.ts`; compensation, `steps-unwind.ts`; both over `steps-core.ts`.

import type { Clock } from '@ultimat3/core';
import { finiteOption } from '@ultimat3/core';
import type { DurationInput } from './clock';
import { finiteDurationMs, nowMs } from './clock';
import { JobAbortedError } from './errors';
import {
  StepCompensateUndeclaredError,
  StepOutcomeUnknownError,
  UNWINDING_STEP,
} from './errors-saga';
import { drainedBy } from './execute-ctx';
import { bodyFailed, bodyReturned, heldNoMore } from './step-scope';
import type { EventLookup, StepApi, StepRunOptions } from './steps-api';
import { DEFAULT_EVENT_POLL_MS, WAKING_EVENT_POLL_MS } from './steps-api';
import type { RunnerCore } from './steps-core';
import type { DraftStep } from './steps-draft';
import { draftStep } from './steps-draft';
import type { LeaveBounds, LeftBehind } from './steps-in-flight';
import { stepsInFlight } from './steps-in-flight';
import { stepOrder } from './steps-order';
import type { StepOutput } from './steps-output';
import { stepOutputCeiling } from './steps-output';
import { OWES_UNDO, OWES_UNDO_ONCE } from './steps-owed';
import type { PollStep } from './steps-poll';
import { pollStep } from './steps-poll';
import type { StepFence, StepRecord, StepStore } from './steps-store';
import { StepSuspension, UnwindReached } from './steps-suspension';
import { stepNames, trace } from './steps-trace';
import type { UnwindOptions } from './steps-unwind';
import { compensationStack } from './steps-unwind';
import { waitForEventStep } from './steps-wait';
import { stepWrites } from './steps-write';
import { loopTurn } from './watched-wait';

export type {
  CompensateContext,
  EventLookup,
  EventSince,
  StepApi,
  StepRunOptions,
  WaitForEventOptions,
} from './steps-api';
export { DEFAULT_EVENT_POLL_MS, WAKING_EVENT_POLL_MS } from './steps-api';
export type { StepOutput } from './steps-output';
export type { StepFence, StepRecord, StepStatus, StepStore } from './steps-store';
export { isStepStatus, STEP_STATUSES } from './steps-store';
export { isStepSuspension, StepSuspension } from './steps-suspension';
export { MAX_TRACE_NAMES } from './steps-trace';

export interface StepRunnerOptions {
  readonly runId: string;
  readonly jobName: string;
  readonly store: StepStore;
  /** The claim this attempt runs under — every write is fenced on it. `executeJob` passes it. */
  readonly fence?: StepFence;
  /**
   * The run's steps as the claim read them (`ClaimedJob.steps`): the hydrated view starts from
   * these and `store.list` is never asked. Sound for the reason the memo is — only the attempt
   * holding the claim writes to the run. Omitted, the first step lists the store.
   */
  readonly steps?: readonly StepRecord[];
  readonly clock?: Clock;
  readonly events?: EventLookup;
  /**
   * How long a waiting step stays parked between event polls. Default `DEFAULT_EVENT_POLL_MS`
   * (30 s), or `WAKING_EVENT_POLL_MS` (15 min) when `events.wakes`: a publish then brings the run
   * forward, and the poll is only the backstop. A value set here wins either way.
   */
  readonly eventPollMs?: number;
  /** The job declares `compensates: true`: `step.run(…, { compensate })` is legal. */
  readonly compensates?: boolean;
  /**
   * This attempt is past the policy's last (`isUnwindAttempt`): it starts no step, whether or not
   * `unwinding` was written — the final attempt crashed before it could be, or before its ack.
   */
  readonly unwind?: boolean;
  /** Per-step ceiling; the job-level timeout is enforced by the worker. */
  readonly stepTimeoutMs?: number;
  /** A compensator's ceiling where no `stepTimeoutMs` is declared: the job's own `timeout`. */
  readonly undoTimeoutMs?: number;
  /** Most JSON bytes a `step.run` output may hold (`job({ stepOutputMax })`): refused past it. */
  readonly stepOutputMaxBytes?: number;
  /**
   * The run's cancellation — `executeJob` aborts it at the job's deadline. Once aborted this
   * runner writes nothing: the nack that follows a deadline makes the job claimable, so the
   * store belongs to whichever attempt has it now.
   */
  readonly signal?: AbortSignal;
  /**
   * Aborted the moment the ATTEMPT is over — settled, or past its job deadline. `signal` alone
   * cannot say so once the drain has aborted it first (a controller keeps its first reason), and
   * the drain's reason writes through `put` (`writesThrough`): this is what still refuses a step
   * left in flight by a body that returned without awaiting it. `executeJob` passes it.
   */
  readonly ended?: AbortSignal;
  /** Of the claim: how long a step's answer waits for an earlier one the store has not taken yet. */
  readonly leaseMs?: number;
}

export interface StepRunner {
  readonly step: StepApi;
  /** Refuses a reserved name and a second use of one, as a step of the body's does: for the two below. */
  claim(name: string): void;
  /** A step that asks until it is answered, the run parked in between: what `jobBatch` waits by. */
  readonly poll: PollStep;
  /** A step that records what it is about to do, and does that on every attempt: what it sends by. */
  readonly draft: DraftStep;
  /**
   * Names used in THIS attempt, in order — the trace shown by `x jobs show`. Bounded at
   * `MAX_TRACE_NAMES`, oldest dropped: duplicate detection reads its own set, so this is a
   * window on a long run and never the run's record.
   */
  usedNames(): readonly string[];
  /** Names that were served from storage instead of executed. Bounded the same way. */
  replayedNames(): readonly string[];
  /**
   * Whether the run is unwinding: `options.unwind`, or `unwinding` found among its steps. `notYet`:
   * the body was turned away by a busy budget, and is asked again when there is room. Then only for a
   * run known to be undone with everything it owes in reach: any other may have finished, or would be
   * given up on with a charge standing.
   */
  unwinding(notYet?: boolean): Promise<boolean>;
  /**
   * Asked of a body that RETURNED: whether the run is undone all the same. Yes, for one that is
   * recorded `unwinding`. For one only `options.unwind` says so of, not when every step the body
   * awaited had an outcome: that run had finished, and what the last attempt lost was its ack.
   */
  undoesReturned(): Promise<boolean>;
  /**
   * Run this attempt's registered compensators, last-in first-out (`steps-unwind.ts`). Answers
   * the failure the run unwinds from — the one already recorded, else `failure`.
   */
  unwind(failure: string, options?: UnwindOptions): Promise<string>;
  /**
   * The body is over, and the row is about to go back for another attempt: waits for the steps still
   * running, within `bounds`, so that what they did is on the record, then closes this one — no step
   * of it starts or is recorded any more. Not asked of a run that is about to unwind.
   */
  leave(bounds: LeaveBounds): Promise<LeftBehind>;
  /** How long a step's failure was kept from the body (`steps-order.ts`). */
  heldMs(error: unknown): number;
  /** Until the body has every answer the run has for it: what a refusal outside a step comes after. */
  answered(): Promise<void>;
  /**
   * The run's steps as this attempt holds them — what the claim handed over or the first list
   * read, plus every write since — oldest first; `undefined` until it has read them. What a
   * settle reports, without listing the store again.
   */
  known(): readonly StepRecord[] | undefined;
}

/** Stands in for an absent run signal, so the fence has one shape and no `undefined` branch. */
const NEVER_ABORTED = new AbortController().signal;

export function stepRunner(options: StepRunnerOptions): StepRunner {
  const { runId, jobName, store } = options;
  const names = stepNames(jobName);
  const replayed: string[] = [];
  const clock = options.clock;
  const pollMs = finiteOption(
    'step.waitForEvent',
    'eventPollMs',
    options.eventPollMs ??
      (options.events?.wakes === true ? WAKING_EVENT_POLL_MS : DEFAULT_EVENT_POLL_MS),
  );
  // `job()` refuses a non-finite `stepTimeout` at declaration (`job.ts`); screened again here, where
  // it is read, because this runner is also built directly and `withStepTimeout` reads a `NaN`
  // ceiling as none at all — the backstop `pollMs` above already is.
  const stepTimeoutMs =
    options.stepTimeoutMs === undefined
      ? undefined
      : finiteOption('step.run', 'stepTimeoutMs', options.stepTimeoutMs);
  const outputCeiling = stepOutputCeiling(options.stepOutputMaxBytes);
  const runSignal = options.signal ?? NEVER_ABORTED;
  const order = stepOrder(runSignal, options.leaseMs, () => !writes.recordable());

  /**
   * This attempt's view of the run's persisted steps, hydrated from ONE `store.list(runId)` the
   * first time a step asks. Replay used to cost one `SQL_STEP_GET` per completed step: a
   * `backfill()` over 5M rows at `batch: 1000` is 5,000 steps, so an attempt killed at 4,800
   * issued 4,800 sequential round trips before reading a single new row — and re-paid them on
   * every retry, often outrunning its own visibility timeout while the heartbeat was still
   * renewing.
   *
   * Sound because the fence in `put()` is: only the attempt that owns the run may write to it, so
   * within one attempt an absent name stays absent unless this runner writes it. Writes go into
   * the map as they go into the store, never the other way round — the store is still the record.
   *
   * The PROMISE is the memo, and the map is published only when the list has answered: a map
   * assigned before the await let a second caller read it empty, so `Promise.all` over completed
   * steps re-ran one on replay and answered a value the store did not hold. A rejected list clears
   * the memo, so the next call asks again rather than this attempt failing on one blip for good.
   */
  let hydrated: Map<string, StepRecord> | undefined;
  const view = (records: readonly StepRecord[]): Map<string, StepRecord> => {
    order.recorded(records);
    hydrated = new Map(records.map((record) => [record.name, record]));
    return hydrated;
  };
  let hydrating: Promise<Map<string, StepRecord>> | undefined =
    options.steps === undefined ? undefined : Promise.resolve(view(options.steps));

  const hydrate = (): Promise<Map<string, StepRecord>> => {
    if (hydrating !== undefined) return hydrating;
    const pending = (async () => view(await store.list(runId)))();
    hydrating = pending;
    pending.catch(() => {
      if (hydrating === pending) hydrating = undefined;
    });
    return pending;
  };

  const load = async (name: string): Promise<StepRecord | undefined> => (await hydrate()).get(name);

  /** Keep the hydrated view in step. Every write follows a `load`, so the list has answered. */
  const remember = (record: StepRecord): void => {
    hydrated?.set(record.name, record);
  };

  const now = (): number => nowMs(clock);
  const beganAt = now();

  /**
   * The run is unwinding: this attempt is past the policy's last, or `unwinding` is among the
   * steps the first `load` hydrated. Sticky — once true for an attempt it stays true.
   */
  let unwindMode = options.unwind === true;
  const unwinding = async (): Promise<boolean> => {
    if (!unwindMode) unwindMode = (await hydrate()).has(UNWINDING_STEP);
    return unwindMode;
  };

  const writes = stepWrites({
    runId,
    jobName,
    store,
    fence: options.fence,
    runSignal,
    ended: options.ended,
    stepTimeoutMs,
    undoTimeoutMs: stepTimeoutMs ?? options.undoTimeoutMs,
    outputCeiling,
    now,
    remember,
    order,
  });
  const { put, execute } = writes;

  /** The body, still running, was refused a step the run never got an outcome of: it had not finished. */
  let refused = false;

  /**
   * Why the body may start nothing more, asked with no turn of the loop before the start: the run is
   * unwinding, or this attempt no longer owns it — cancelled, its lease lost, handed back — under a
   * body still running. What it started then could not be recorded: the next attempt would do it
   * again, and no unwind would undo it. A body that COMPLETED left nobody another attempt, so what
   * it did not await still runs; a `compensates` one is held to the rule there too.
   */
  const halted = (name: string): UnwindReached | JobAbortedError | undefined => {
    if (unwindMode) return new UnwindReached(name);
    if (bodyFailed()) return new JobAbortedError({ job: jobName, step: name, ended: true });
    const finished = options.ended?.aborted === true && !runSignal.aborted;
    return finished && options.compensates !== true ? undefined : writes.refusal(name);
  };

  /** Nor under a lock or a limiter's place that has gone back: no step, and no park of its branch. */
  const uncovered = (name: string): JobAbortedError | undefined =>
    heldNoMore() ? new JobAbortedError({ job: jobName, step: name, uncovered: true }) : undefined;

  /**
   * Why no EFFECT may begin: `halted`, `uncovered`, or the worker's drain told the run to stop. What is
   * on the wire then is recorded still, but the row goes back within a second whatever the body does,
   * and the next worker ran the same step beside one begun here. A sleep or a wait has nothing to lose:
   * it still parks, which spares that worker the work in between.
   */
  const unstartable = (name: string): UnwindReached | JobAbortedError | undefined =>
    halted(name) ??
    uncovered(name) ??
    (drainedBy(runSignal) ? new JobAbortedError({ job: jobName, step: name }) : undefined);

  const core: RunnerCore = {
    runId,
    jobName,
    events: options.events,
    pollMs,
    claim: names.claim,
    load,
    stored: (name) => store.get(runId, name),
    put,
    now,
    starts: () => order.starts(now()),
    replayed: (name) => trace(replayed, name),
    judged: order.judged,
    parking: (park) => inFlight.parking(park),
    forwardOnly: async (name) => {
      // Only while it is open whether the run is undone: `undoesReturned` asks for `refused` alone then.
      // One with an error on its record had its outcome, and a body that swallows it goes on, as it did
      // before — at once, or a step beside it would find the body still running.
      const open = (await unwinding()) && !hydrated?.has(UNWINDING_STEP);
      if (open && hydrated?.get(name)?.error === undefined) {
        // Its replays first, and a turn of the loop: a body that did not await this step has returned
        // by then, and is judged by what it did await.
        await order.settled('park');
        await loopTurn();
        if (!bodyReturned()) refused = true;
      }
      const why = halted(name) ?? uncovered(name);
      if (why !== undefined) throw why;
    },
  };
  const compensations = compensationStack(core, writes, () => [...(hydrated?.values() ?? [])]);

  const inFlight = stepsInFlight({
    signal: runSignal,
    order,
    recordable: writes.recordable,
    stop: writes.stop,
    close: writes.seal,
    now,
  });
  const run: StepApi['run'] = (name, fn, runOptions) =>
    inFlight.track(name, () => compensations.track(() => runStep(name, fn, runOptions)), {
      again: runOptions?.once !== true,
    });

  async function runStep<T>(
    name: string,
    fn: (signal: AbortSignal) => Promise<T> | T,
    runOptions: StepRunOptions<T> = {},
  ): Promise<StepOutput<T>> {
    const { compensate, once = false } = runOptions;
    if (compensate !== undefined && options.compensates !== true) {
      throw new StepCompensateUndeclaredError({ job: jobName, step: name });
    }
    names.claim(name);
    const undo =
      compensate === undefined
        ? undefined
        : (output: StepOutput<T>) => async (signal: AbortSignal) => {
            // A compensator's answer is not the run's to keep: `null` is what its step records.
            await compensate(output, { signal });
            return null;
          };
    const owes = undo === undefined ? undefined : once ? OWES_UNDO_ONCE : OWES_UNDO;
    const existing = await load(name);
    if (existing?.status === 'completed') {
      trace(replayed, name);
      const output = existing.output as StepOutput<T>;
      if (undo !== undefined) compensations.done(name, undo(output));
      return output;
    }
    // `started` or `failed` and never `completed`: a crash or a throw, and nobody knows which side
    // of the side effect it stopped on. `cleared` is an operator's "it did not run".
    const unknown = once && (existing?.status === 'started' || existing?.status === 'failed');
    if (unknown && undo !== undefined) compensations.unknown(name);
    await core.forwardOnly(name);
    if (unknown) throw new StepOutcomeUnknownError({ job: jobName, step: name });
    const why = unstartable(name);
    if (why !== undefined) throw why;
    // In an object: a promise would keep the caller for as long as the step runs.
    const start = (prior: StepRecord | undefined) => ({
      output: execute(name, prior, fn, {
        owes,
        ran: undo === undefined ? undefined : (output) => compensations.done(name, undo(output)),
      }),
    });
    if (!once) return start(existing).output;
    return (await inFlight.recording((enough) => begin(name, existing, owes, start, enough)))
      .output;
  }

  /**
   * `started`, BEFORE a `once` step is called: from here on a replay cannot tell whether it ran, and
   * so never runs it. Given up on while that was on the wire, or with a store that does not say it has
   * it, the step is not called and the record is taken back, or a person is asked whether it ran. Best
   * effort: refused, one is. `start` with no
   * promise job after the question, or a stop in between began it all the same.
   */
  async function begin<T>(
    name: string,
    existing: StepRecord | undefined,
    owes: string | undefined,
    start: (started: StepRecord) => T,
    enough: Promise<void>,
  ): Promise<T> {
    const started: StepRecord = {
      runId,
      name,
      status: 'started',
      startedAt: existing?.startedAt ?? core.starts(),
      attempts: existing?.attempts ?? 0,
      ...(owes === undefined ? {} : { event: owes }),
    };
    const unsaid = await Promise.race([
      put(started).then(
        () => undefined,
        (error: unknown) => ({ error }),
      ),
      enough.then(() => ({ error: unstartable(name) })),
    ]);
    const why = unsaid === undefined ? unstartable(name) : unsaid.error;
    if (unsaid === undefined && why === undefined) return start(started);
    await writes.takeBack(started).catch(() => undefined);
    throw why;
  }

  async function sleep(name: string, duration: DurationInput): Promise<void> {
    names.claim(name);

    const existing = await load(name);
    if (existing?.status === 'completed') {
      trace(replayed, name);
      return;
    }
    await core.forwardOnly(name);

    const at = now();
    if (existing?.status === 'sleeping' && existing.wakeAt !== undefined) {
      if (existing.wakeAt <= at) {
        await put({ ...existing, status: 'completed', completedAt: at });
        return;
      }
      throw new StepSuspension({ step: name, resumeAt: existing.wakeAt, reason: 'sleep' });
    }

    const wakeAt =
      at + finiteDurationMs(duration, `job "${jobName}" step.sleep("${name}")`, 'duration');
    await put({
      runId,
      name,
      status: 'sleeping',
      startedAt: core.starts(),
      wakeAt,
      attempts: 1,
    });
    throw new StepSuspension({ step: name, resumeAt: wakeAt, reason: 'sleep', begun: true });
  }

  const waitForEvent = waitForEventStep(core);
  const polled = pollStep(core);
  const drafted = draftStep(core, writes, unstartable, options.fence);
  const step: StepApi = {
    run,
    sleep: (a: string | DurationInput, b?: DurationInput) => {
      // `sleep('3d')` — the duration doubles as the step name, which stays deterministic.
      const name = b === undefined ? names.derivedSleep(String(a)) : String(a);
      return inFlight.track(name, () => sleep(name, b ?? (a as DurationInput)), { wakes: true });
    },
    waitForEvent: (name, event, waitOptions) =>
      inFlight.track(name, () => waitForEvent(name, event, waitOptions), { wakes: true }),
  };

  return {
    step,
    claim: names.claim,
    poll: (name, ask) => inFlight.track(name, () => polled(name, ask), { wakes: true }),
    draft: (name, fn) =>
      inFlight.track(name, () => compensations.track(() => drafted(name, fn)), { again: true }),
    usedNames: names.used,
    replayedNames: () => [...replayed],
    leave: inFlight.leave,
    heldMs: inFlight.heldMs,
    answered: () => order.settled('failure'),
    known: () =>
      hydrated === undefined
        ? undefined
        : [...hydrated.values()].sort((a, b) => a.startedAt - b.startedAt),
    unwinding: async (notYet = false) =>
      (await unwinding()) &&
      (!notYet ||
        ((refused || hydrated?.has(UNWINDING_STEP) === true) && !compensations.pending())),
    undoesReturned: async () => {
      if (!(await unwinding())) return false;
      if (refused || (await hydrate()).has(UNWINDING_STEP)) return true;
      // Steps it did not await may still be replaying, one behind the other, up to one that is owed.
      await compensations.settled(
        beganAt + (options.undoTimeoutMs ?? Number.POSITIVE_INFINITY) - now(),
      );
      return compensations.pending();
    },
    unwind: (failure, unwindOptions) => {
      // From here on a step the body has not completed is one it never starts.
      unwindMode = true;
      return compensations.unwind(failure, unwindOptions);
    },
  };
}
