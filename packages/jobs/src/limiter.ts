// `limiter(name, { rate, concurrency })`: ONE named budget, declared once at module scope and spent
// by every job that names it (`job({ limiter })`) — "the payment provider takes 10 calls a second
// and 4 at once, whichever job makes them". A declaration only: the value is data, and the gate
// that spends it is `limiter-gate.ts`, over the installed driver's `LeaseStore`.

import { MAX_LIMITER_CONCURRENCY, MAX_LIMITER_RATE } from './limiter-bounds';
import { LimiterDeclarationInvalidError } from './limiter-errors';
import type { RateLimit } from './limits';

export interface LimiterOptions {
  /**
   * At most `limit` STARTS in ANY `windowMs`, fleet-wide — a sliding window, never a burst past it.
   * A start is a run's entry before any step completed or suspended: a resume after `step.sleep`
   * or `waitForEvent`, or a retry past a completed step, spends none — a retry after a FAILED
   * first step spends again (`didWork`, `limiter-frame.ts`).
   */
  readonly rate?: RateLimit;
  /** At most this many runs holding the limiter at once, fleet-wide. */
  readonly concurrency?: number;
}

export interface JobLimiter {
  readonly kind: 'limiter';
  readonly name: string;
  readonly rate: RateLimit | undefined;
  readonly concurrency: number | undefined;
}

export { MAX_LIMITER_CONCURRENCY, MAX_LIMITER_RATE } from './limiter-bounds';

/** A limiter name keys lease rows and appears in `x jobs show`: an id, never a payload. */
const NAME = /^[a-z0-9][a-z0-9._-]{0,99}$/;

const whole = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

/** Every value `limiter()` returned — identity, as `isJobHandle` proves `job()` built a handle. */
const built = new WeakSet<object>();

/** What every declaration of a name agreed on, per process: two answers are a refusal. */
const declared = new Map<string, string>();

const fingerprint = (limiter: JobLimiter): string =>
  JSON.stringify([limiter.rate?.limit, limiter.rate?.windowMs, limiter.concurrency]);

export function limiter(name: string, options: LimiterOptions): JobLimiter {
  const refuse = (field: string, value: unknown, why: string): never => {
    throw new LimiterDeclarationInvalidError({
      // Never `String()`: a name that is no string has no spelling to show, and one may throw.
      limiter: typeof name === 'string' ? name : '',
      field,
      declared: value,
      why,
    });
  };
  if (typeof name !== 'string' || !NAME.test(name)) {
    refuse(
      'its name',
      name,
      'and a name is 1–100 of a-z, 0-9, ".", "_", "-", starting alphanumeric',
    );
  }
  const { rate, concurrency } = options;
  if (rate === undefined && concurrency === undefined) {
    refuse('neither rate nor concurrency', options, 'so it limits nothing');
  }
  if (concurrency !== undefined && (!whole(concurrency) || concurrency > MAX_LIMITER_CONCURRENCY)) {
    refuse(
      'concurrency',
      concurrency,
      `and it counts runs: a whole number from 1 to ${MAX_LIMITER_CONCURRENCY}`,
    );
  }
  if (rate !== undefined) {
    if (!whole(rate.limit) || rate.limit > MAX_LIMITER_RATE) {
      refuse(
        'rate.limit',
        rate.limit,
        `and it counts starts: a whole number from 1 to ${MAX_LIMITER_RATE} (more is the same budget over a shorter window)`,
      );
    }
    if (!whole(rate.windowMs)) {
      refuse(
        'rate.windowMs',
        rate.windowMs,
        'and a window is a whole number of milliseconds, 1 or more',
      );
    }
  }

  const value: JobLimiter = Object.freeze({
    kind: 'limiter',
    name,
    rate:
      rate === undefined
        ? undefined
        : Object.freeze({ limit: rate.limit, windowMs: rate.windowMs }),
    concurrency,
  });
  // The same numbers twice is one budget declared in two files a module graph reached twice; other
  // numbers on one name would share lease rows and disagree about the ceiling they count to.
  const seen = declared.get(name);
  if (seen !== undefined && seen !== fingerprint(value)) {
    refuse(
      'a second, different declaration',
      options,
      `and limiter "${name}" is already declared as ${seen} (rate.limit, rate.windowMs, concurrency)`,
    );
  }
  declared.set(name, fingerprint(value));
  built.add(value);
  return value;
}

/**
 * Proof `limiter()` built `value`: a hand-written `{ kind: 'limiter', concurrency: 0 }` never
 * passed the checks above, so `job({ limiter })` refuses it rather than defer its runs forever.
 */
export function isLimiter(value: unknown): value is JobLimiter {
  return typeof value === 'object' && value !== null && built.has(value);
}

/** Test seam: forget every declared name, as `resetJobs()` forgets every job. */
export function resetLimiters(): void {
  declared.clear();
}
