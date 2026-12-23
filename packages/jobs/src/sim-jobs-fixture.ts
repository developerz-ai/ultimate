// The jobs a simulated program declares, as real `job()` handles whose bodies follow a script: each
// step says when its body is called, waits, and ends as the script's next entry says. A body never
// reads its signal between steps, because an app's does not have to.

import type { Ctx } from '@ultimat3/core';
import { UltimateError } from '@ultimat3/core';
import { t } from '@ultimat3/schema';
import type { AnyJobHandle, JobRunArgs } from './job';
import { job } from './job';
import type { JobLimiter } from './limiter';
import { limiter } from './limiter';
import { LimiterRefusedError } from './limiter-errors';
import type { SimFleet } from './sim-fleet-fixture';
import { simFault } from './sim-fleet-fixture';
import type { SimJob, SimOutcome, SimProgram, SimStep } from './sim-program-fixture';
import type { SimLog } from './sim-view-fixture';
import { versionOf } from './sim-view-fixture';

export interface SimInput {
  readonly job: number;
  readonly key: string;
  /** Which enqueue wrote it: what a replayed step's output is held against. */
  readonly v: number;
}

export const SIM_TENANT = 'org-sim';
export const SIM_QUEUE = 'sim';

export const simJobName = (index: number): string => `sim.j${index}`;

interface Body {
  readonly body: number;
  readonly runId: string;
  readonly claim: number;
  readonly signal: AbortSignal;
}

type Steps = Pick<JobRunArgs<SimInput>['step'], 'run' | 'sleep'>;

/** How long a scripted rate-limit refusal asks the run to wait. */
const RETRY_AFTER_SECONDS = 2;

const failureOf = (outcome: Exclude<SimOutcome, 'ok' | 'hang'>, name: string): Error => {
  if (outcome === 'terminal') {
    return new UltimateError({
      code: 'X_NOT_IMPLEMENTED',
      cause: `simulated: ${name} can never work`,
      fix: 'x jobs show <id>   # a scripted failure of the jobs simulator',
    });
  }
  if (outcome === 'limited') {
    return new LimiterRefusedError({
      limiter: 'sim-elsewhere',
      job: name,
      refusal: 'concurrency',
      retryAfterSeconds: RETRY_AFTER_SECONDS,
      spender: 'call',
    });
  }
  return new Error(`simulated: ${name} threw`);
};

export interface SimJobsOptions {
  readonly program: SimProgram;
  readonly fleet: SimFleet;
  readonly log: SimLog;
}

export function declareSimJobs(options: SimJobsOptions): readonly AnyJobHandle[] {
  const { program, fleet, log } = options;
  const vendor = limiter('sim-vendor', { concurrency: program.vendorLimit });
  /** How far into its script each step of each run is. */
  const counts = new Map<string, number>();
  let bodies = 0;

  /** One call of a step's body, or of its compensator: the side effect, then the script's answer. */
  const perform = async (
    body: Body,
    is: 'performed' | 'undone',
    step: string,
    script: readonly SimOutcome[],
    workMs: number,
    signal: AbortSignal,
  ): Promise<void> => {
    if (fleet.current()?.dead !== false) throw simFault('process is gone');
    const counted = `${body.runId} ${is} ${step}`;
    const nth = counts.get(counted) ?? 0;
    counts.set(counted, nth + 1);
    const outcome = script[nth] ?? 'ok';
    log.record({
      is,
      body: body.body,
      runId: body.runId,
      claim: body.claim,
      step,
      ok: outcome === 'ok',
      late: body.signal.aborted,
    });
    if (outcome === 'hang') await fleet.hang(signal);
    if (workMs > 0) await fleet.wait(workMs);
    if (outcome !== 'ok' && outcome !== 'hang') throw failureOf(outcome, step);
    if (is === 'performed') {
      log.record({ is: 'returned', runId: body.runId, claim: body.claim, step });
    }
  };

  const enter = (
    index: number,
    args: { jobId: string; runId: string; attempt: number; ctx: Ctx; input: SimInput },
  ): Body => {
    const actor = fleet.current();
    if (actor === undefined || actor.dead) throw simFault('process is gone');
    const held = actor.held.find(
      (one) => one.row.id === args.jobId && (one.stage === 'claimed' || one.stage === 'admitted'),
    );
    if (held !== undefined) held.stage = 'running';
    bodies += 1;
    const body: Body = {
      body: bodies,
      runId: log.names.run(args.runId),
      claim: held?.row.claim ?? 0,
      signal: args.ctx.signal,
    };
    log.record({
      is: 'entered',
      body: body.body,
      worker: actor.name,
      id: log.names.row(args.jobId),
      runId: body.runId,
      claim: body.claim,
      attempt: args.attempt,
      job: index,
      key: args.input.key,
      v: args.input.v,
    });
    args.ctx.signal.addEventListener(
      'abort',
      () => log.record({ is: 'aborted', body: body.body }),
      { once: true },
    );
    return body;
  };

  const declare = (spec: SimJob, index: number, budget: JobLimiter): AnyJobHandle => {
    const cap = spec.cap;
    const handle = job<SimInput>({
      name: simJobName(index),
      queue: SIM_QUEUE,
      input: t.object({ job: t.number, key: t.string, v: t.number }),
      tenant: () => SIM_TENANT,
      idempotencyKey: (input) => `${index}:${input.key}`,
      retry: {
        attempts: spec.attempts,
        backoff: 'fixed',
        delay: spec.backoffMs,
        jitter: 'none',
        deadLetter: spec.deadLetter,
      },
      compensates: spec.compensates,
      ...(spec.limited ? { limiter: budget } : {}),
      ...(spec.timeoutMs === undefined ? {} : { timeout: spec.timeoutMs }),
      ...(spec.stepTimeoutMs === undefined ? {} : { stepTimeout: spec.stepTimeoutMs }),
      ...(cap === undefined
        ? {}
        : {
            concurrency: cap.keyed
              ? {
                  key: (input: SimInput) => input.key,
                  limit: cap.limit,
                  whenBusy: cap.fail ? ('fail' as const) : ('wait' as const),
                }
              : cap.limit,
          }),
      ...(spec.hookMs === undefined
        ? {}
        : {
            onSettled: async (settled) => {
              if (fleet.current()?.dead !== false) throw simFault('process is gone');
              if (spec.hookMs) await fleet.wait(spec.hookMs);
              log.record({
                is: 'told',
                id: log.names.row(settled.jobId),
                outcome: settled.outcome,
                redriven: settled.redriven === true,
              });
            },
          }),
      run: async ({ input, step, ctx, attempt, jobId, runId }) => {
        const body = enter(index, { jobId, runId, attempt, ctx, input });
        try {
          const take = (one: SimStep, at: number) => takeStep(one, `s${at}`, { input, step, body });
          if (spec.together) await Promise.all(spec.steps.map(take));
          else for (const [at, one] of spec.steps.entries()) await take(one, at);
        } finally {
          log.record({ is: 'left', body: body.body });
        }
      },
    });
    return handle as unknown as AnyJobHandle;
  };

  const takeStep = async (
    spec: SimStep,
    name: string,
    { input, step, body }: { input: SimInput; step: Steps; body: Body },
  ): Promise<void> => {
    if (spec.gapMs > 0) await fleet.wait(spec.gapMs);
    if (spec.kind === 'sleep') return step.sleep(name, spec.workMs);
    const undo = spec.undo;
    const output = await step.run(
      name,
      async (signal) => {
        await perform(body, 'performed', name, spec.script, spec.workMs, signal);
        return { v: input.v };
      },
      {
        ...(spec.kind === 'once' ? { once: true } : {}),
        ...(undo === undefined
          ? {}
          : {
              compensate: (_output, { signal }) => perform(body, 'undone', name, undo, 0, signal),
            }),
      },
    );
    log.record({ is: 'replayed', body: body.body, step: name, v: versionOf(output) });
  };

  return program.jobs.map((spec, index) => declare(spec, index, vendor));
}
