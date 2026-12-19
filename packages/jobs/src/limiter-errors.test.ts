// A limiter refusal's `fix:` is the edit for the limit that refused, pasteable as written: the
// declaration with that member raised and every other member kept. The why lives in the cause.

import { describe, expect, test } from 'bun:test';
import { LimiterRefusedError, LimiterUnenforceableError } from './limiter-errors';

const declared = { rate: { limit: 10, windowMs: 1_000 }, concurrency: 4 };

/** The fix with its trailing `//` note dropped: what must parse as a call. */
const code = (fix: string): string => fix.split('   //')[0] ?? '';

describe('LimiterRefusedError', () => {
  test('a concurrency refusal raises concurrency, keeping the rate', () => {
    const error = new LimiterRefusedError({
      limiter: 'vendor',
      job: 'sync',
      refusal: 'concurrency',
      retryAfterSeconds: 1,
      declared,
    });
    expect(code(error.fix)).toBe(
      "limiter('vendor', { rate: { limit: 10, windowMs: 1000 }, concurrency: 8 })",
    );
  });

  test('a rate refusal raises the rate, keeping concurrency', () => {
    const error = new LimiterRefusedError({
      limiter: 'vendor',
      job: 'sync',
      refusal: 'rate',
      retryAfterSeconds: 0.5,
      declared: { rate: declared.rate },
      spender: 'call',
    });
    expect(code(error.fix)).toBe("limiter('vendor', { rate: { limit: 20, windowMs: 1000 } })");
    // A call's wait is when to look again, not a promise the budget is free then.
    expect(error.cause).toContain('check again in 0.5s');
    expect(error.cause).not.toContain('reopens');
  });

  test('a raise never passes the declaration ceiling', () => {
    const error = new LimiterRefusedError({
      limiter: 'vendor',
      job: 'sync',
      refusal: 'concurrency',
      retryAfterSeconds: 1,
      declared: { concurrency: 900 },
    });
    expect(code(error.fix)).toBe("limiter('vendor', { concurrency: 1000 })");
  });

  test('at the ceiling there is no raise: the fix defers the work instead', () => {
    const atCeiling = (spender: 'job' | 'call') =>
      new LimiterRefusedError({
        limiter: 'vendor',
        job: 'sync',
        refusal: 'rate',
        retryAfterSeconds: 2,
        declared: { rate: { limit: 1_000, windowMs: 1_000 } },
        spender,
      });
    expect(code(atCeiling('call').fix)).toBe('await Bun.sleep(2000);');
    expect(code(atCeiling('job').fix)).toBe(
      'await job.enqueue(input, { runAt: Date.now() + 2000 });',
    );
    expect(atCeiling('job').fix).toContain('ceiling of 1000');
  });
});

describe('LimiterUnenforceableError', () => {
  test('the fix is the runtime.ts line alone; the alternatives are in the cause', () => {
    const error = new LimiterUnenforceableError({
      limiter: 'vendor',
      job: 'sync',
      driver: 'memory',
      spender: 'call',
    });
    expect(code(error.fix)).toBe('jobs: postgresJobDriver(),');
    expect(error.cause).toContain('without withLimiter');
  });
});
