// `step.waitForEvent`: the stored answer, a hit parsed by the wait's own schema, the timeout called
// on the bus's clock, and the park. Split from `steps.ts` at the file-size ceiling — that file is
// the runner; this is one of its three step kinds, over the `RunnerCore` it shares.

import { isLocal, logger, renderThrowable } from '@ultimat3/core';
import type { InferOutput, StandardSchemaV1 } from '@ultimat3/schema';
import { formatIssues, validateAsync } from '@ultimat3/schema';
import { finiteDurationMs } from './clock';
import { DriverUnavailableError, JobTimeoutError } from './errors';
import { EventNameReservedError } from './errors-saga';
import { JobEventInvalidError } from './errors-steps';
import type { EventBus } from './events';
import { eventBefore } from './events-cursor';
import type { WaitForEventOptions } from './steps-api';
import { DEFAULT_EVENT_POLL_MS } from './steps-api';
import type { RunnerCore } from './steps-core';
import { jsonForm } from './steps-output';
import { isUndoMark } from './steps-owed';
import type { StepRecord } from './steps-store';
import type { WaitFloor } from './steps-suspension';
import {
  isWaitTimedOut,
  StepSuspension,
  WAIT_TIMED_OUT,
  waitFloor,
  waitFloorOf,
} from './steps-suspension';

const DEFAULT_WAIT_MS = 86_400_000;

type Hit = {
  readonly id: string;
  readonly payload: unknown;
  readonly publishedAt: number;
  readonly horizon?: string;
};

export function waitForEventStep(core: RunnerCore) {
  const { runId, jobName } = core;
  return async function waitForEvent<S extends StandardSchemaV1>(
    name: string,
    event: string,
    waitOptions: WaitForEventOptions<S>,
  ): Promise<InferOutput<S> | undefined> {
    /** The store keeps the raw payload; a hit and a replay parse it alike, so both see one value. */
    const answer = async (payload: unknown): Promise<InferOutput<S>> => {
      const parsed = await validateAsync(waitOptions.schema, payload);
      if (parsed.issues === undefined) return parsed.value;
      const issues = formatIssues(parsed.issues);
      throw new JobEventInvalidError({ job: jobName, step: name, event, issues });
    };

    core.claim(name);
    if (isUndoMark(event)) throw new EventNameReservedError({ job: jobName, step: name, event });
    const existing = await core.load(name);
    const begun = existing === undefined;
    if (existing?.status === 'completed') {
      core.replayed(name);
      if (isWaitTimedOut(existing.output)) return undefined;
      return core.judged(name, () => answer(existing.output));
    }
    await core.forwardOnly(name);

    // The stored flag, asked before the FIRST find. A bus that says it keeps events nowhere but
    // its own process's heap (`stored: false`, the memory bus) is one this process alone can ever
    // publish into: a wait on it would sit for its 24 h timeout and then resolve `undefined`,
    // silent because nothing is written before the timeout. That aging cohort is refused here,
    // outside `isLocal()`, where a worker in another process publishes the event being waited on.
    // `=== false`, never `!stored`: only a bus that SAYS it is not stored is refused, so a stored
    // bus, and every wait under `isLocal()` (dev and test), park and resolve exactly as they did.
    const bus = core.events as EventBus | undefined;
    if (bus?.stored === false && !isLocal({ fallback: 'production' })) {
      throw new DriverUnavailableError({
        driver: 'event bus',
        cause:
          "step.waitForEvent was asked on the in-memory event bus, which keeps every event in ONE process's heap: an event published by another process can never reach it, so this wait is the aging cohort, parked to its 24 h timeout and then resolving undefined, silent because nothing is written before the timeout. Cross-process waits need the stored bus",
        fix: 'export const runtime = { eventBus: postgresEventBus({ executor }) }   # apps/<app>/runtime.ts; or delete that line: x dev and the served roles install it; or pass events: postgresEventBus({ executor }) to executeJob()',
      });
    }

    const at = core.now();
    // A NEW wait is stamped by the bus, whose clock stamps every `publishedAt` it is compared
    // with; the runner's own only when there is no bus to ask. A re-poll keeps what it persisted.
    // Its horizon is read in the same statement and persisted as the floor: a publish whose
    // transaction was open at this instant is stamped before it, and is owed to this wait.
    const mark = existing === undefined ? await core.events?.mark?.() : undefined;
    const startedAt = existing?.startedAt ?? mark?.at ?? (await core.events?.now()) ?? at;
    const timeoutMs = finiteDurationMs(
      waitOptions.timeout ?? DEFAULT_WAIT_MS,
      'step.waitForEvent',
      'timeout',
    );
    const deadline = startedAt + timeoutMs;
    const correlationKey = waitOptions.match;
    const attempts = (existing?.attempts ?? 0) + 1;
    const keyed = correlationKey === undefined ? {} : { correlationKey };

    const floor =
      waitFloorOf(existing?.output) ??
      (mark?.horizon === undefined
        ? undefined
        : { afterMs: startedAt, horizon: mark.horizon, sinceHorizon: mark.horizon });
    // The wait's own line, which a refusal's cursor never moves: `startedAt` and the mark's horizon.
    const since = { at: startedAt, horizon: floor?.sinceHorizon, refused: floor?.refused };

    /**
     * The floor after `hit` is refused — monotone, so no refused event can match again. A hit past
     * the cursor moves it there, under the horizon of the search that found it: what that search
     * could not see is still owed, and everything it saw up to the hit is spent. A hit BEHIND the
     * cursor (owed through a horizon) leaves the cursor where it is and is excluded by id: moving
     * the cursor back re-opened every event between the two, the one refused before it included.
     */
    const refusedFloor = (hit: Hit): WaitFloor => {
      const cursor = { publishedAt: floor?.afterMs ?? startedAt, id: floor?.afterId ?? '' };
      const sinceHorizon =
        floor?.sinceHorizon === undefined ? {} : { sinceHorizon: floor.sinceHorizon };
      if (eventBefore(cursor, hit)) {
        return {
          afterMs: hit.publishedAt,
          afterId: hit.id,
          ...(hit.horizon === undefined ? {} : { horizon: hit.horizon }),
          ...sinceHorizon,
        };
      }
      return {
        afterMs: cursor.publishedAt,
        ...(floor?.afterId === undefined ? {} : { afterId: floor.afterId }),
        ...(floor?.horizon === undefined ? {} : { horizon: floor.horizon }),
        ...sinceHorizon,
        refused: [...(floor?.refused ?? []), hit.id],
      };
    };
    const parked = {
      runId,
      name,
      status: 'waiting',
      startedAt,
      event,
      attempts,
      ...keyed,
    } as const;

    /**
     * The wait threw: the error on its record says it had an outcome (`forwardOnly`), under the floor
     * its next search starts at. Best effort: the original error is what the caller sees.
     */
    const threw = (error: unknown, from: WaitFloor | undefined): Promise<void> =>
      core
        .put({
          ...parked,
          wakeAt: at,
          error: renderThrowable(error),
          ...(from === undefined ? {} : { output: waitFloor(from) }),
        })
        .catch((unwritten: unknown) =>
          logger.warn('jobs.step.floor-unrecorded', {
            job: jobName,
            step: name,
            error: renderThrowable(unwritten),
          }),
        );

    /** A found event, parsed before it is recorded: a refused one is no step's answer. */
    const consume = async (hit: Hit): Promise<InferOutput<S>> => {
      // The form a replay will parse, so a hit cannot answer what its replay refuses.
      const stored = jsonForm(hit.payload, { job: jobName, step: name });
      const value = await answer(stored).catch(async (refusal: unknown) => {
        // Without the floor a retry is refused again.
        await threw(refusal, refusedFloor(hit));
        throw refusal;
      });
      const done: StepRecord = {
        ...parked,
        status: 'completed',
        output: stored,
        completedAt: at,
      };
      await core.put(done);
      return value;
    };

    const search = async (): Promise<Hit | undefined> =>
      core.events?.find(
        event,
        correlationKey,
        floor?.afterMs ?? startedAt,
        floor?.afterId,
        floor?.horizon,
        since,
      );
    // The publish that woke the run wakes it for this wait no second time, and a sleep beside it may
    // have parked the body: with no answer from the bus the run is due at this wait's poll all the same,
    // or its timeout. That one over, soon: at once would ask a bus that is down without a pause.
    const left = deadline - at > 0 ? deadline - at : DEFAULT_EVENT_POLL_MS;
    const again = at + Math.min(left, core.pollMs);
    const asked = begun
      ? undefined
      : core.parking(new StepSuspension({ step: name, resumeAt: again, reason: 'event' }));
    const hit = await search();
    asked?.();
    if (hit !== undefined) return consume(hit);

    // `deadline` is on the BUS's clock, so the bus calls the timeout: asked only once this runner
    // believes the time is up, which costs a wait one statement at its end. A runner AHEAD of the
    // bus used to give up early by the skew — on an answer still inside its window. (A runner
    // BEHIND waits the skew longer; knowing that sooner would cost a round trip on every poll.)
    let remaining = deadline - at;
    if (remaining <= 0) remaining = deadline - ((await core.events?.now()) ?? at);
    if (remaining <= 0) {
      if (waitOptions.required === true) {
        const late = new JobTimeoutError({
          job: jobName,
          step: name,
          timeoutMs,
          fix: `step.waitForEvent('${name}', '${event}', { timeout: '1h' })   # raises the wait's timeout; or make the publisher of "${event}" send it sooner`,
        });
        await threw(late, floor);
        throw late;
      }
      logger.warn('jobs.step.wait-timeout', { job: jobName, step: name, event });
      await core.put({
        runId,
        name,
        status: 'completed',
        output: WAIT_TIMED_OUT,
        startedAt,
        completedAt: at,
        event,
        attempts,
      });
      return undefined;
    }

    const resumeAt = at + Math.min(remaining, core.pollMs);
    await core.put({
      ...parked,
      wakeAt: resumeAt,
      ...(floor === undefined ? {} : { output: waitFloor(floor) }),
    });
    // A waking bus wakes only the runs it finds `waiting`, so an event committed between the first
    // `find` and the write above woke nobody. Asked once more, and again once the row is parked
    // (`execute-leave.ts`): one that commits in between meets a `running` row, which the wake leaves
    // alone. The backstop poll's on a bus with no `wake` of its own.
    if (core.events?.wakes !== true) {
      throw new StepSuspension({ step: name, resumeAt, reason: 'event', begun });
    }
    // The run's from here on, poll and wake both: a lookup that stalls would take them along.
    const arrived = async (): Promise<boolean> => (await search()) !== undefined;
    const wake = core.events.wake?.bind(core.events, event, correlationKey);
    const park = { step: name, resumeAt, reason: 'event', begun, arrived, wake } as const;
    const suspension = new StepSuspension(park);
    const unpark = core.parking(suspension);
    const late = await search().catch((error: unknown) => {
      unpark();
      throw error;
    });
    if (late === undefined) throw suspension;
    unpark();
    return consume(late);
  };
}
