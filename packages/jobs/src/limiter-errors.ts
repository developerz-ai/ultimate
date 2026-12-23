// Single responsibility: the refusals a named `limiter()` earns — a declaration no worker can
// honour, a run over the fleet's rate or concurrency, and a driver with no lease store to count in.
// Every code is SHIPPED and borrowed for the meaning it already has: a limiter adds no code.

import { renderCauseValue, renderFixLiteral, UltimateError } from '@ultimat3/core';
import { MAX_LIMITER_CONCURRENCY, MAX_LIMITER_RATE } from './limiter-bounds';
import type { RateLimit } from './limits';

/**
 * A name `limiter()` accepts, as close to the refused one as its alphabet allows: quoted back as
 * written, the fix earned the same refusal — or was no call at all, when the name held a quote.
 */
const acceptedName = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[._-]+/, '')
    .slice(0, 100) || 'vendor';

/**
 * `limiter(name, { … })` written with a member no worker can honour, or a second declaration of
 * one name with different numbers — two answers to "what is the budget" on one set of lease rows.
 * `X_JOB_DECLARATION_INVALID`, as `concurrency: 0` on a job is: the same repair, an edit.
 */
export class LimiterDeclarationInvalidError extends UltimateError {
  constructor(input: { limiter: string; field: string; declared: unknown; why: string }) {
    super({
      code: 'X_JOB_DECLARATION_INVALID',
      cause: `limiter "${input.limiter}" declares ${input.field} ${renderCauseValue(input.declared)}, ${input.why}`,
      fix: `export const budget = limiter('${acceptedName(input.limiter)}', { rate: { limit: 10, windowMs: 1_000 }, concurrency: 4 }); — once, at module scope, whole numbers of at least 1, either member or both; import that value into every job({ limiter }) that spends it`,
      meta: { limiter: input.limiter, field: input.field },
    });
  }
}

export type LimiterRefusal = 'rate' | 'concurrency';

export interface UnstartedRun {
  readonly job: string;
  readonly runId: string;
}

/**
 * Who spent the limiter: a `job({ limiter })` run, deferred by `executeJob` on a refusal, or a
 * `withLimiter` CALL, whose caller holds the refusal and nothing ran. The cause says which.
 */
export type LimiterSpender = 'job' | 'call';

const spenderOf = (spender: LimiterSpender | undefined, name: string): string =>
  spender === 'call' ? `withLimiter caller "${name}"` : `job "${name}"`;

/** The numbers a limiter declares: what a refusal's fix restates, the refused one raised. */
export interface LimiterDeclared {
  readonly rate?: RateLimit | undefined;
  readonly concurrency?: number | undefined;
}

/**
 * The declaration with the refused member doubled, under its ceiling: one pasteable call, every
 * other member kept so the edit does not drop a budget it never refused.
 */
const raisedDeclaration = (name: string, refusal: LimiterRefusal, declared: LimiterDeclared) => {
  const members: string[] = [];
  const rate = declared.rate ?? (refusal === 'rate' ? { limit: 10, windowMs: 1_000 } : undefined);
  if (rate !== undefined) {
    const limit = refusal === 'rate' ? Math.min(rate.limit * 2, MAX_LIMITER_RATE) : rate.limit;
    members.push(`rate: { limit: ${limit}, windowMs: ${rate.windowMs} }`);
  }
  const concurrency = declared.concurrency ?? (refusal === 'concurrency' ? 1 : undefined);
  if (concurrency !== undefined) {
    const raised =
      refusal === 'concurrency' ? Math.min(concurrency * 2, MAX_LIMITER_CONCURRENCY) : concurrency;
    members.push(`concurrency: ${raised}`);
  }
  return `limiter('${name}', { ${members.join(', ')} })`;
};

/** Whether the refused member is already at its ceiling: no declaration can raise it. */
const atCeiling = (refusal: LimiterRefusal, declared: LimiterDeclared): number | undefined => {
  const ceiling = refusal === 'rate' ? MAX_LIMITER_RATE : MAX_LIMITER_CONCURRENCY;
  const value = refusal === 'rate' ? declared.rate?.limit : declared.concurrency;
  return value !== undefined && value >= ceiling ? ceiling : undefined;
};

/** The fix for a refusal: the raised declaration, or — at the ceiling — the work deferred. */
const refusalFix = (input: {
  limiter: string;
  refusal: LimiterRefusal;
  retryAfterSeconds: number;
  spender?: LimiterSpender;
  declared?: LimiterDeclared;
  contended?: boolean;
}): string => {
  const member = input.refusal === 'rate' ? 'rate' : 'concurrency';
  const declared = input.declared ?? {};
  const contended = input.contended === true;
  const ceiling = atCeiling(input.refusal, declared);
  if (ceiling === undefined && !contended) {
    return `${raisedDeclaration(input.limiter, input.refusal, declared)}   // where limiter "${input.limiter}" is declared: more ${member}`;
  }
  const ms = Math.ceil(input.retryAfterSeconds * 1_000);
  const why = contended
    ? `has ${member} left: a raise changes nothing`
    : `is at its ${member} ceiling of ${ceiling}: no raise exists, defer the work`;
  const note = `   // limiter "${input.limiter}" ${why}`;
  return input.spender === 'call'
    ? `await Bun.sleep(${ms});${note}, then call again`
    : `await job.enqueue(input, { runAt: Date.now() + ${ms} });${note} — enqueue fewer runs per window`;
};

/**
 * The run's start is over the fleet budget. `X_RATE_LIMITED` on purpose — the code `executeJob`
 * already reads as "not yet": the run is deferred to `retryAfterSeconds` with its attempt
 * UNCOUNTED (`rateLimitDeferralMs`), so a backlog waits for the budget and is never dead-lettered
 * for having waited. `retryAfterSeconds` is when to look again — the oldest start's lapse, or a
 * held slot's poll interval — never a promise the budget is free by then.
 */
export class LimiterRefusedError extends UltimateError {
  /** The run this refusal kept from starting. A call's (`withLimiter`) has none: its run had. */
  readonly unstarted: UnstartedRun | undefined;

  constructor(input: {
    limiter: string;
    job: string;
    refusal: LimiterRefusal;
    retryAfterSeconds: number;
    spender?: LimiterSpender;
    declared?: LimiterDeclared;
    /** The budget has room, and every slot of it this start reached for went to another one. */
    contended?: boolean;
    unstarted?: UnstartedRun;
  }) {
    const what =
      input.refusal === 'rate'
        ? 'has spent its rate for this window'
        : 'already holds its concurrency in running jobs';
    super({
      code: 'X_RATE_LIMITED',
      cause: input.contended
        ? `${spenderOf(input.spender, input.job)} spends limiter "${input.limiter}", which has room left across the fleet, and other starts took every slot this one reached for; ${input.spender === 'call' ? `nothing ran — call again in ${input.retryAfterSeconds}s (meta.retryAfterSeconds)` : `the run is deferred ${input.retryAfterSeconds}s with its attempt uncounted`}`
        : input.spender === 'call'
          ? `${spenderOf('call', input.job)} spends limiter "${input.limiter}", which ${what} across the fleet; nothing ran — check again in ${input.retryAfterSeconds}s (meta.retryAfterSeconds), when it may still be spent, or move the call into a job({ limiter }) whose run waits for the budget`
          : `job "${input.job}" spends limiter "${input.limiter}", which ${what} across the fleet; the run is deferred ${input.retryAfterSeconds}s with its attempt uncounted, and waits for the budget unless it is raised`,
      fix: refusalFix(input),
      meta: {
        limiter: input.limiter,
        job: input.job,
        refusal: input.refusal,
        retryAfterSeconds: input.retryAfterSeconds,
      },
    });
    this.unstarted = input.unstarted;
  }
}

/**
 * The runs a FAILING store kept from their body, by what it threw. Beside the error and not on a
 * wrapper around it: the row and the log keep the store's own code and fix.
 */
const unadmitted = new WeakMap<object, UnstartedRun>();

/** The lease store threw while `run` was still asking for its slot: its body was never entered. */
export const failedBeforeBody = (error: unknown, run: UnstartedRun): void => {
  if (typeof error === 'object' && error !== null) unadmitted.set(error, run);
};

/**
 * Whether `error` says THIS run was kept from its body, by a refusal or by a store that failed: what
 * hands it back uncounted, its `expiresAt` standing. Both halves are compared, because a body may run
 * another job's handle and pass its refusal on, and by then this run has started. Anything unmarked
 * reads as started — a late run is the cheap mistake, and one buried after it charged a card is not.
 */
export const refusedBeforeBody = (error: unknown, job: string, runId: string): boolean => {
  if (typeof error !== 'object' || error === null) return false;
  const run = error instanceof LimiterRefusedError ? error.unstarted : unadmitted.get(error);
  return run?.job === job && run.runId === runId;
};

/**
 * A job spends a limiter and the installed driver has no `leases`, so the budget would hold per
 * process and the fleet would spend it once per replica. `X_JOB_CONCURRENCY_UNENFORCEABLE`, the
 * code `job.concurrency` already earns for the same missing store.
 */
export class LimiterUnenforceableError extends UltimateError {
  constructor(input: { limiter: string; job: string; driver: string; spender?: LimiterSpender }) {
    super({
      code: 'X_JOB_CONCURRENCY_UNENFORCEABLE',
      cause: `${spenderOf(input.spender, input.job)} spends limiter "${input.limiter}" and the "${input.driver}" jobs driver has no lease store, so the budget would hold per process and the fleet would spend it once per replica. Install the Postgres driver, or drop the jobs: field so the boot installs it over DATABASE_URL — ${input.spender === 'call' ? 'else call the function without withLimiter' : `else remove limiter from job(${renderFixLiteral(input.job, '"<job>"')})`}`,
      fix: 'jobs: postgresJobDriver(),   // in apps/<app>/runtime.ts: the driver with a lease store',
      meta: { limiter: input.limiter, job: input.job, driver: input.driver },
    });
  }
}
