// The queue as one simulated process sees it: the real driver behind the schedule. Every method a
// worker, a relay or the leader sends is a call the schedule picks, and what the store answered is
// recorded as it lands, whether or not its caller lives to hear it.

import { isUltimateError } from '@ultimat3/core';
import type { ClaimedJob, EnqueueRequest, EnqueueResult, JobDriver, JobRecord } from './driver';
import { nackState } from './driver';
import type { HeldLease, LeaseStore } from './leases';
import type { SimActor, SimFleet } from './sim-fleet-fixture';
import type { SimEvent, SimNames } from './sim-history-fixture';
import type { StepRecord, StepStore } from './steps';

export interface SimLog {
  record(event: SimEvent): void;
  /** One line of the parity trace: a call as it landed. */
  trace(line: string): void;
  readonly names: SimNames;
}

/** What the world learns as a call lands, to know what there is left to do. */
export interface SimSignals {
  /** A row may be claimable from `at` on. */
  due(at: number): void;
  /** A claim holds this row until then; `undefined` once it no longer does. */
  leased(id: string, until: number | undefined): void;
  /** A claim landed and left nothing due behind it. */
  drained(): void;
  /** A settle recorded an `onSettled` debt, or a hook paid one. */
  owed(id: string, owes: boolean): void;
  readonly now: () => number;
}

export interface SimViewOptions {
  readonly driver: JobDriver;
  readonly fleet: SimFleet;
  readonly log: SimLog;
  readonly signals: SimSignals;
}

interface SimInput {
  readonly v?: unknown;
}

export const versionOf = (input: unknown): number => {
  const v = typeof input === 'object' && input !== null ? (input as SimInput).v : undefined;
  return typeof v === 'number' ? v : 0;
};

export const codeOf = (error: unknown): string =>
  isUltimateError(error) ? error.code : error instanceof Error ? error.message : String(error);

const oldestFirst = (a: ClaimedJob, b: ClaimedJob): number =>
  a.runAt - b.runAt || (a.id < b.id ? -1 : 1);

type Answer<T> = { readonly value: T } | { readonly error: unknown };

export function simView(actor: SimActor, options: SimViewOptions): JobDriver {
  const { driver, fleet, log, signals } = options;
  const { row: rowOf, run: runOf } = log.names;

  /** One call: traced as it lands, judged by `then` when the store answered. */
  const call = <T>(
    label: string,
    send: () => Promise<T>,
    show: (value: T) => string,
    then: (answer: Answer<T>) => void = () => undefined,
    answered?: (value: T) => void,
  ): Promise<T> =>
    fleet.call(
      actor,
      label,
      send,
      (answer) => {
        then(answer);
        const told = 'error' in answer ? `! ${codeOf(answer.error)}` : show(answer.value);
        log.trace(`${signals.now()} ${actor.name} ${label} -> ${told}`);
      },
      answered,
    );

  const showStep = (step: StepRecord): string => `${step.name}:${step.status}`;
  /** By name: two steps that began in one millisecond have no order a store must keep. */
  const showSteps = (steps: readonly StepRecord[]): string => steps.map(showStep).sort().join(' ');
  const showClaim = (row: ClaimedJob): string =>
    `${rowOf(row.id)}/${runOf(row.runId)} v${versionOf(row.input)} a${row.attempt} c${row.claim} due ${row.runAt} until ${row.visibleAt} [${showSteps(row.steps ?? [])}]`;
  const showBuried = (row: JobRecord): string =>
    `buried ${rowOf(row.id)}/${runOf(row.runId)} ${row.state} due ${row.runAt} ${row.lastError ?? ''}`;
  const showEnqueued = (result: EnqueueResult): string =>
    `${rowOf(result.id)}/${runOf(result.runId)}${result.deduped ? ' deduped' : ''}`;

  /** The claim of this worker's that a settle or a slot is about. */
  const heldOf = (match: (row: ClaimedJob) => boolean) =>
    actor.held.find((held) => held.stage !== 'over' && match(held.row));

  const claim: JobDriver['claim'] = (asked) => {
    const buried: JobRecord[] = [];
    let empty: { readonly due: number | null } | undefined;
    actor.asking = true;
    return call(
      'claim',
      () =>
        driver
          .claim({
            ...asked,
            onExhausted: (rows) => buried.push(...rows),
            onEmpty: (due) => {
              empty = { due };
            },
          })
          // A batch has no order of its own on Postgres: one is given, so the drivers compare.
          .then((rows) => [...rows].sort(oldestFirst)),
      (rows) => [...rows.map(showClaim), ...buried.map(showBuried)].join(', ') || 'nothing',
      (answer) => {
        if ('error' in answer) return;
        // Before anything below falls due: a burial starts the row that waited on it.
        if (answer.value.length + buried.length < asked.limit) signals.drained();
        for (const row of answer.value) {
          signals.leased(row.id, row.visibleAt);
          log.record({
            is: 'claimed',
            worker: actor.name,
            id: rowOf(row.id),
            runId: runOf(row.runId),
            claim: row.claim,
            attempt: row.attempt,
            v: versionOf(row.input),
            until: row.visibleAt,
          });
        }
        for (const row of buried) {
          if (asked.settleOwed?.includes(row.name)) signals.owed(row.id, true);
          log.record({
            is: 'buried',
            id: rowOf(row.id),
            runId: runOf(row.runId),
            state: row.state,
            error: row.lastError,
            v: versionOf(row.input),
          });
          // The edit a compensating run held back starts with the write that ended it.
          signals.due(signals.now());
        }
      },
      (rows) => {
        actor.asking = false;
        for (const row of rows) actor.held.push({ row, stage: 'claimed' });
        if (buried.length > 0) asked.onExhausted?.(buried);
        if (empty !== undefined) asked.onEmpty?.(empty.due);
      },
    );
  };

  const settled = (
    jobId: string,
    by: { readonly claim: number; readonly owesSettle?: boolean },
    state: JobRecord['state'],
    dueAt: number,
    error?: string,
  ) => {
    return (answer: Answer<boolean>): void => {
      if ('error' in answer) return;
      if (answer.value) {
        signals.leased(jobId, undefined);
        signals.due(dueAt);
        const ended = state === 'done' || state === 'dead' || state === 'failed';
        if (ended && by.owesSettle === true) signals.owed(jobId, true);
      }
      log.record({
        is: 'settled',
        worker: actor.name,
        id: rowOf(jobId),
        claim: by.claim,
        landed: answer.value,
        state,
        error,
      });
    };
  };
  /** The settle is on the wire: this claim holds no slot of the worker's any more. */
  const over = (jobId: string, claimed?: number): void => {
    const held = heldOf(
      (row) => row.id === jobId && (claimed === undefined || row.claim === claimed),
    );
    if (held !== undefined) held.stage = 'over';
  };

  const steps: StepStore = {
    get: (runId, name) =>
      call(
        `step.get ${runOf(runId)} ${name}`,
        () => driver.steps.get(runId, name),
        (step) => (step === undefined ? 'none' : showStep(step)),
      ),
    list: (runId) =>
      call(
        `step.list ${runOf(runId)}`,
        () => driver.steps.list(runId),
        (all) => showSteps(all) || 'none',
      ),
    put: (record, by) =>
      call(
        `step.put ${runOf(record.runId)} ${showStep(record)} c${by?.claim ?? 0}`,
        () => driver.steps.put(record, by),
        () => 'ok',
        (answer) =>
          log.record({
            is: 'step',
            runId: runOf(record.runId),
            claim: by?.claim,
            name: record.name,
            status: record.status,
            landed: !('error' in answer),
          }),
      ),
    del: (runId, name) =>
      call(
        `step.del ${runOf(runId)} ${name}`,
        () => driver.steps.del(runId, name),
        () => 'ok',
      ),
    clear: (runId) =>
      call(
        `step.clear ${runOf(runId)}`,
        () => driver.steps.clear(runId),
        () => 'ok',
      ),
  };

  return {
    name: driver.name,
    steps,
    ...(driver.leases === undefined
      ? {}
      : { leases: simLeases(actor, driver.leases, call, options) }),
    ...(driver.settleDebt === undefined
      ? {}
      : { settleDebt: simDebt(driver.settleDebt, call, options) }),
    enqueue: (request) =>
      call(
        `enqueue ${request.name} ${request.idempotencyKey} v${versionOf(request.input)}`,
        () => driver.enqueue(request),
        showEnqueued,
        (answer) => {
          if (!('error' in answer)) recordEnqueued(options, request, answer.value);
        },
      ),
    enqueueMany: (requests) =>
      call(
        `enqueueMany ${requests.length}`,
        () => driver.enqueueMany(requests),
        (results) => results.map(showEnqueued).join(', '),
        (answer) => {
          if ('error' in answer) return;
          for (const [at, result] of answer.value.entries()) {
            const request = requests[at];
            if (request !== undefined) recordEnqueued(options, request, result);
          }
        },
      ),
    claim,
    ack: (jobId, by) => {
      over(jobId, by.claim);
      return call(
        `ack ${rowOf(jobId)} c${by.claim}`,
        () => driver.ack(jobId, by),
        String,
        settled(jobId, by, 'done', signals.now()),
      );
    },
    nack: (jobId, by) => {
      over(jobId, by.claim);
      const state = nackState(by);
      const flags = `${by.countsAsAttempt === false ? ' uncounted' : ''}${by.unstarted ? ' unstarted' : ''}`;
      return call(
        `nack ${rowOf(jobId)} c${by.claim} ${state} +${by.delayMs}${flags}`,
        () => driver.nack(jobId, by),
        String,
        // Dated as it LANDS: the store's own clock starts the delay.
        (answer) => settled(jobId, by, state, signals.now() + by.delayMs, by.error)(answer),
      );
    },
    heartbeat: (jobId, by) =>
      call(
        `heartbeat ${rowOf(jobId)} c${by.claim ?? 0}`,
        () => driver.heartbeat(jobId, by),
        String,
        (answer) => {
          if ('error' in answer || !answer.value) return;
          const until = signals.now() + by.visibilityTimeoutMs;
          signals.leased(jobId, until);
          log.record({ is: 'renewed', id: rowOf(jobId), claim: by.claim ?? 0, until });
        },
      ),
    ...(driver.tenantJobs === undefined
      ? {}
      : { tenantJobs: simTenantJobs(driver.tenantJobs, call, options, over) }),
    // What a worker publishes as gauges, never what it decides by.
    stats: () => Promise.resolve([]),
    demand: () => Promise.resolve([]),
    // The world closes the one store under every view.
    close: () => Promise.resolve(),
  };
}

/** An enqueue the store accepted, whoever sent it: a client, or a relay publishing a staged row. */
export function recordEnqueued(
  options: Pick<SimViewOptions, 'log' | 'signals'>,
  request: EnqueueRequest,
  result: EnqueueResult,
): void {
  const { log, signals } = options;
  const input = request.input as { readonly job: number; readonly key: string; readonly v: number };
  const runAt = request.runAt ?? signals.now();
  signals.due(runAt);
  log.record({
    is: 'enqueued',
    id: log.names.row(result.id),
    runId: log.names.run(result.runId),
    job: input.job,
    key: input.key,
    v: input.v,
    deduped: result.deduped,
    replace: request.onConflict === 'replace',
    runAt,
    expiresAt: request.expiresAt,
  });
}

type Call = <T>(
  label: string,
  send: () => Promise<T>,
  show: (value: T) => string,
  then?: (answer: Answer<T>) => void,
) => Promise<T>;

function simLeases(
  actor: SimActor,
  store: LeaseStore,
  call: Call,
  { log, signals }: SimViewOptions,
): LeaseStore {
  const limits = (key: string): boolean => key.startsWith('limiter:');
  /** The holder with its ids named: a job's cap ends in the row, a limiter's starts with the run. */
  const holderOf = (key: string, holder: string): string => {
    if (limits(key)) return log.names.run(holder.slice(0, holder.indexOf('|')));
    const cut = holder.lastIndexOf(':');
    return `${holder.slice(0, cut)}:${log.names.row(holder.slice(cut + 1))}`;
  };
  const whoOf = (key: string, holder: string): string => {
    const named = holderOf(key, holder);
    return limits(key) ? named : `${actor.name}${named.slice(named.lastIndexOf(':'))}`;
  };
  const label = (did: string, lease: HeldLease): string =>
    `slot.${did} ${lease.key}#${lease.slot} ${holderOf(lease.key, lease.holder)}`;
  const record = (did: 'acquired' | 'renewed' | 'released', lease: HeldLease, ttlMs: number) =>
    log.record({
      is: 'slot',
      did,
      key: lease.key,
      slot: lease.slot,
      // As the store fences it: a run admitted twice holds two slots, under two holders.
      holder: lease.holder,
      who: whoOf(lease.key, lease.holder),
      until: signals.now() + ttlMs,
    });
  return {
    acquire: (key, limit, ttlMs, holder) => {
      // A limiter is asked from inside the run: admission is over, and the loop polls again.
      if (limits(key)) {
        for (const held of actor.held) {
          if (held.stage === 'claimed' && holder.startsWith(held.row.runId))
            held.stage = 'admitted';
        }
      }
      return call(
        `slot.acquire ${key} ${holderOf(key, holder)}`,
        () => store.acquire(key, limit, ttlMs, holder),
        (lease) => (lease === undefined ? 'full' : `#${lease.slot}`),
        (answer) => {
          if ('value' in answer && answer.value !== undefined)
            record('acquired', answer.value, ttlMs);
        },
      );
    },
    renew: (lease, ttlMs) =>
      call(
        label('renew', lease),
        () => store.renew(lease, ttlMs),
        String,
        (answer) => {
          if ('value' in answer && answer.value) record('renewed', lease, ttlMs);
        },
      ),
    release: (lease) =>
      call(
        label('release', lease),
        () => store.release(lease),
        () => 'ok',
        (answer) => {
          if ('value' in answer) record('released', lease, 0);
        },
      ),
    held: (key) => call(`slot.held ${key}`, () => store.held(key), String),
    holders: (key) =>
      call(
        `slot.holders ${key}`,
        () => store.holders(key),
        (holders) => holders.map((holder) => holderOf(key, holder)).join(' ') || 'none',
      ),
  };
}

function simDebt(
  debt: NonNullable<JobDriver['settleDebt']>,
  call: Call,
  { log, signals }: SimViewOptions,
): NonNullable<JobDriver['settleDebt']> {
  return {
    clear: (jobId, claimed) =>
      call(
        `debt.clear ${log.names.row(jobId)} c${claimed}`,
        () => debt.clear(jobId, claimed),
        String,
        (answer) => {
          if ('value' in answer && answer.value) signals.owed(jobId, false);
        },
      ),
    takeLost: (jobs, limit) =>
      call(
        'debt.takeLost',
        () => debt.takeLost(jobs, limit),
        (rows) => rows.map((row) => log.names.row(row.id)).join(' ') || 'none',
      ),
  };
}

/** The one cancel a worker sends: ending a cancelled run whose steps it has just undone. */
function simTenantJobs(
  jobs: NonNullable<JobDriver['tenantJobs']>,
  call: Call,
  { log, signals }: SimViewOptions,
  over: (jobId: string) => void,
): NonNullable<JobDriver['tenantJobs']> {
  const show = (row: { readonly state: string } | undefined): string => row?.state ?? 'no row';
  return {
    status: (query) => call(`status ${log.names.row(query.jobId)}`, () => jobs.status(query), show),
    cancel: (query, reason) => {
      over(query.jobId);
      return call(
        `cancel ${log.names.row(query.jobId)}`,
        () => jobs.cancel(query, reason),
        show,
        (answer) => {
          if ('error' in answer) return;
          signals.due(signals.now());
          signals.leased(query.jobId, undefined);
          log.record({
            is: 'cancelled',
            id: log.names.row(query.jobId),
            state: answer.value?.state,
          });
        },
      );
    },
  };
}
