// One occurrence of one task, dispatched: its job requests built, then queued together with the
// watermark in ONE step (`SchedulerState.fire`). Apart from `scheduler.ts` because that file is the
// round — which occurrences are owed, under which lease — and this is what firing one of them is.

import { logger, renderThrowable } from '@ultimat3/core';
import type { EnqueueRequest, JobDriver } from './driver';
import { signalEnqueued } from './enqueue-signal';
import { instrumentedFire } from './job-instrument';
import { warnUnregistered } from './job-unregistered';
import { enqueuedAttempts } from './retry';
import type { SchedulerState } from './scheduler-state';
import type { TaskEnqueueEntry, TaskHandle, TaskJobResult } from './task';

export interface DispatchedOccurrence {
  readonly task: string;
  readonly occurrenceMs: number;
  readonly jobs: readonly TaskJobResult[];
  readonly catchUp: boolean;
}

export interface DispatchTarget {
  readonly driver: JobDriver;
  readonly state: SchedulerState;
  /**
   * Called once the requests are built and the fire is about to be attempted — the first point
   * the watermark may move. A throw BEFORE it (the task's `enqueue`, a key refusal) wrote nothing,
   * so what the round remembers of the watermark is still true and is not read again.
   */
  readonly firing: (taskName: string) => void;
}

/** Per task, the jobs its warning below was given for: it is of the declaration, not of the occurrence. */
const keyShared = new WeakMap<TaskHandle, Set<string>>();

/**
 * The input as a run would read it — a field its schema drops tells no two entries apart — by the
 * expression that reads each part of it in the job's own `idempotencyKey`.
 */
function partsOf([handle, input]: TaskEnqueueEntry): ReadonlyMap<string, unknown> {
  let read = input;
  try {
    read = handle.parse(input);
  } catch {
    // Unreadable to its run too, which says so itself: compared as it is.
  }
  if (typeof read !== 'object' || read === null) return new Map([['input', read]]);
  return new Map(
    Object.entries(read).map(([field, value]) => [
      /^[A-Za-z_$][\w$]*$/.test(field) ? `input.${field}` : `input[${JSON.stringify(field)}]`,
      value,
    ]),
  );
}

/**
 * Two entries for the same job, tenant and idempotency key are one run, and the second is never
 * queued. Meant, where both ask for the same work. Where they do not, work is lost and only this
 * says so.
 */
function warnKeyShared(
  task: TaskHandle,
  entries: readonly TaskEnqueueEntry[],
  requests: readonly EnqueueRequest[],
): void {
  const holders = new Map<string, TaskEnqueueEntry>();
  for (const [at, entry] of entries.entries()) {
    const request = requests[at];
    if (request === undefined) continue;
    const { name, tenantId, idempotencyKey } = request;
    const row = JSON.stringify([name, tenantId ?? null, idempotencyKey]);
    const holder = holders.get(row);
    if (holder === undefined) {
      holders.set(row, entry);
      continue;
    }
    if (keyShared.get(task)?.has(name) === true || Bun.deepEquals(holder[1], entry[1])) continue;
    const [kept, dropped] = [partsOf(holder), partsOf(entry)];
    const apart = [...new Set([...kept.keys(), ...dropped.keys()])].filter(
      (part) => !Bun.deepEquals(kept.get(part), dropped.get(part)),
    );
    const [first] = apart;
    if (first === undefined) continue;
    keyShared.set(task, (keyShared.get(task) ?? new Set()).add(name));
    logger.warn('jobs.scheduler.key-shared', {
      task: task.name,
      job: name,
      entry: at,
      cause: `task "${task.name}" lists job "${name}" twice in one occurrence under one idempotencyKey, with inputs that differ in ${apart.slice(0, 3).join(', ')}: a key is one run, so the first entry is queued and entry ${at} never runs`,
      fix: `idempotencyKey: (input) => \`\${${first}}\`   // in job('${name}'), beside what the key is made of now: each entry gets a key of its own. If one run is meant, list the job once in task "${task.name}"`,
    });
  }
}

export async function dispatchOccurrence(
  target: DispatchTarget,
  handle: TaskHandle,
  occurrenceMs: number,
  catchUp: boolean,
  watermarkMs?: number,
): Promise<DispatchedOccurrence | undefined> {
  // The occurrence, not `at`: a catch-up dispatch runs long after the instant it fires for,
  // and the payload has to describe the occurrence the email/report claims to be about.
  const entries = handle.entries(occurrenceMs);
  const requests = entries.map(([handleForJob, input], entry) => {
    let tenantId: string | undefined;
    try {
      // The facade's refusal, at the one enqueue that does not go through it: an empty key.
      handleForJob.concurrencyKeyFor(input);
      // The org the payload names, as the facade queues it (`enqueue-record.ts`): the key's
      // namespace is `(name, tenant, key)`, so a fan-out per org queued for nobody is ONE row.
      tenantId = handleForJob.tenantFor(input);
    } catch (error) {
      // The WHOLE occurrence fails, before anything is queued or the watermark moves: the next
      // tick owes it again, and logs this again, until the declaration or the data is repaired —
      // then every entry fires. Loud and retried, never a partial fire or a silent skip. The
      // round's `jobs.task.round_failed` names the task; this names the entry that failed it.
      logger.error('jobs.scheduler.entry-refused', {
        task: handle.name,
        job: handleForJob.name,
        entry,
        occurrence: new Date(occurrenceMs).toISOString(),
        error: renderThrowable(error),
      });
      throw error;
    }
    return {
      name: handleForJob.name,
      queue: handleForJob.queue,
      input,
      // Occurrence-scoped key: belt to the watermark's braces across a deploy that still has
      // the old two-step fire in flight.
      idempotencyKey: `${handle.name}:${occurrenceMs}:${handleForJob.idempotencyKeyFor(input)}`,
      maxAttempts: enqueuedAttempts(handleForJob.retry, handleForJob.compensates),
      runAt: occurrenceMs,
      ...(tenantId === undefined ? {} : { tenantId }),
    };
  });
  warnKeyShared(handle, entries, requests);
  target.firing(handle.name);
  for (const [handleForJob] of entries) warnUnregistered(handleForJob, target);
  // Jobs and watermark in ONE step (`SchedulerState.fire`). `undefined` is an occurrence some
  // other dispatcher already fired: nothing was queued, and nothing is reported as dispatched.
  // Under the fire's producer span, which stamps each request's `traceparent` (`job-instrument.ts`).
  const results = await instrumentedFire(handle.name, requests, (jobs) =>
    target.state.fire(target.driver, {
      task: handle.name,
      occurrenceMs,
      ...(watermarkMs === undefined ? {} : { watermarkMs }),
      jobs,
    }),
  );
  if (results === undefined) {
    logger.info('jobs.scheduler.already-fired', {
      task: handle.name,
      occurrence: new Date(occurrenceMs).toISOString(),
    });
    return undefined;
  }
  // A worker in this process that has backed off starts its next pass now.
  signalEnqueued();
  const jobs: TaskJobResult[] = requests.map((request, index) => ({
    job: request.name,
    result: results[index] ?? { id: '', runId: '', deduped: true },
  }));
  // An on-time fire is routine, one line per task per occurrence (88% of a scheduler pod's
  // lines in production): `debug`, as the sibling per-unit events are. A catch-up is news.
  const occurrence = new Date(occurrenceMs).toISOString();
  const fields = { task: handle.name, occurrence, tz: handle.tz, catchUp, jobs: jobs.length };
  // info: a catch-up fire is a rare outcome — the scheduler was down or behind for an occurrence.
  if (catchUp) logger.info('jobs.scheduler.dispatched', fields);
  else logger.debug('jobs.scheduler.dispatched', fields);
  return { task: handle.name, occurrenceMs, jobs, catchUp };
}
