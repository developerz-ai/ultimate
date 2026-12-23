// The decision itself, without a queue in the way. The case that matters most is the one that
// looks like a no-op: an UNCLASSIFIED code already carries `retry: 'terminal'` (core fails
// closed), and reading that field alone would stop retrying every job in every shipped app.

import { beforeEach, describe, expect, test } from 'bun:test';
import { classifyThrown, registerErrorRetry, statedDelayMs, UltimateError } from '@ultimat3/core';
import type { RetryPolicy } from './retry';
import {
  failureForRow,
  nextRetryForError,
  recordedFailure,
  unadmittedDeferralMs,
} from './retry-classification';

const policy: RetryPolicy = {
  attempts: 3,
  backoff: 'fixed',
  delay: 1_000,
  maxDelay: 60_000,
  jitter: 'none',
};

const coded = (
  code: string,
  init?: { retry?: 'terminal' | 'retryable' | 'retry-after'; meta?: Record<string, unknown> },
): UltimateError =>
  new UltimateError({
    code,
    cause: 'the credential was refused',
    fix: 'rotate the credential, then re-enqueue',
    ...(init?.retry === undefined ? {} : { retry: init.retry }),
    ...(init?.meta === undefined ? {} : { meta: init.meta }),
  });

beforeEach(() => {
  registerErrorRetry({
    X_TEST_CLASSIFY_TERMINAL: 'terminal',
    X_TEST_CLASSIFY_RETRYABLE: 'retryable',
    X_TEST_CLASSIFY_AFTER: 'retry-after',
  });
});

describe('classifyThrown', () => {
  // Core's function, imported — never a copy or a re-export here (`X_HELPER_COPY`). The rule it
  // holds — an unregistered code carrying `terminal` reads as UNCLASSIFIED — is the one whose loss
  // dead-letters attempt 1 of every job in every app, so it is asserted where the executor reads it.
  test('reads a declared classification, whichever kind', () => {
    expect(classifyThrown(coded('X_TEST_CLASSIFY_TERMINAL'))).toBe('terminal');
    expect(classifyThrown(coded('X_TEST_CLASSIFY_RETRYABLE'))).toBe('retryable');
    expect(classifyThrown(coded('X_TEST_CLASSIFY_AFTER'))).toBe('retry-after');
    // Core's own table, which no app may move.
    expect(classifyThrown(coded('X_TIMEOUT'))).toBe('retryable');
  });

  test('an unclassified code answers undefined, NOT the terminal it carries', () => {
    const error = coded('X_TEST_NOBODY_CLASSIFIED_THIS');

    // The trap, in one assertion: the error says terminal and nobody ever said so.
    expect(error.retry).toBe('terminal');
    expect(classifyThrown(error)).toBeUndefined();
  });

  test('a per-instance override on a DECLARED code is honoured', () => {
    expect(classifyThrown(coded('X_TIMEOUT', { retry: 'terminal' }))).toBe('terminal');
    expect(classifyThrown(coded('X_TEST_CLASSIFY_TERMINAL', { retry: 'retryable' }))).toBe(
      'retryable',
    );
  });

  test('a non-UltimateError has no code, so no classification', () => {
    expect(classifyThrown(new TypeError('undefined is not a function'))).toBeUndefined();
    expect(classifyThrown('a string nobody threw deliberately')).toBeUndefined();
    expect(classifyThrown(undefined)).toBeUndefined();
  });
});

describe('statedDelayMs', () => {
  test('reads retryAfterSeconds, the one spelling the framework writes', () => {
    expect(statedDelayMs(coded('X_TEST_CLASSIFY_AFTER', { meta: { retryAfterSeconds: 30 } }))).toBe(
      30_000,
    );
  });

  test('refuses anything that is not a usable number of seconds', () => {
    expect(statedDelayMs(coded('X_TEST_CLASSIFY_AFTER'))).toBeUndefined();
    expect(
      statedDelayMs(coded('X_TEST_CLASSIFY_AFTER', { meta: { retryAfterSeconds: '30' } })),
    ).toBeUndefined();
    expect(
      statedDelayMs(coded('X_TEST_CLASSIFY_AFTER', { meta: { retryAfterSeconds: -1 } })),
    ).toBeUndefined();
    expect(
      statedDelayMs(coded('X_TEST_CLASSIFY_AFTER', { meta: { retryAfterSeconds: Number.NaN } })),
    ).toBeUndefined();
  });
});

describe('nextRetryForError', () => {
  test('terminal stops on the attempt that failed, with the policy still deciding the park', () => {
    expect(nextRetryForError(policy, 1, coded('X_TEST_CLASSIFY_TERMINAL'))).toEqual({
      retry: false,
      delayMs: 0,
      deadLetter: true,
      nextAttempt: 1,
      stoppedBy: 'terminal',
      classification: 'terminal',
    });
    expect(
      nextRetryForError({ ...policy, deadLetter: false }, 1, coded('X_TEST_CLASSIFY_TERMINAL'))
        .deadLetter,
    ).toBe(false);
  });

  test('retryable and unclassified both take the attempt-count path, identically', () => {
    const classified = nextRetryForError(policy, 1, coded('X_TEST_CLASSIFY_RETRYABLE'));
    const unclassified = nextRetryForError(policy, 1, coded('X_TEST_NOBODY_CLASSIFIED_THIS'));

    expect(classified).toMatchObject({ retry: true, delayMs: 1_000, stoppedBy: undefined });
    expect(unclassified).toMatchObject({ retry: true, delayMs: 1_000, stoppedBy: undefined });
    expect(unclassified.classification).toBeUndefined();
  });

  test('the ceiling wins over every classification that is not terminal', () => {
    for (const code of ['X_TEST_CLASSIFY_RETRYABLE', 'X_TEST_CLASSIFY_AFTER', 'X_UNKNOWN_CODE']) {
      const decision = nextRetryForError(
        policy,
        3,
        coded(code, { meta: { retryAfterSeconds: 5 } }),
      );
      expect(decision).toMatchObject({ retry: false, stoppedBy: 'attempts-exhausted' });
    }
  });

  test('retry-after replaces the delay, its floor clamped by maxDelay, and never the ceiling', () => {
    const named = coded('X_TEST_CLASSIFY_AFTER', { meta: { retryAfterSeconds: 30 } });
    const absurd = coded('X_TEST_CLASSIFY_AFTER', { meta: { retryAfterSeconds: 86_400 } });

    expect(nextRetryForError(policy, 1, named, () => 0).delayMs).toBe(30_000);
    expect(nextRetryForError(policy, 1, absurd, () => 0).delayMs).toBe(60_000);
    // Said nothing about when: the policy's own backoff, not a guess of our own.
    expect(nextRetryForError(policy, 1, coded('X_TEST_CLASSIFY_AFTER')).delayMs).toBe(1_000);
  });

  test("a stated delay is a floor plus core's spread, so throttled deliveries do not wake together", () => {
    // An HTTP-date makes every delivery to one receiver state the SAME instant; the spread is what
    // keeps them from all knocking at it — core's `jitterStatedDelay`, the rule a rate-limit
    // deferral uses too.
    const named = coded('X_TEST_CLASSIFY_AFTER', { meta: { retryAfterSeconds: 30 } });
    const jittered: RetryPolicy = { ...policy, jitter: 'equal' };
    expect(nextRetryForError(jittered, 1, named, () => 0.5).delayMs).toBe(37_500);
    const wakes = [0.1, 0.3, 0.6, 0.9].map(
      (roll) => nextRetryForError(jittered, 1, named, () => roll).delayMs,
    );
    expect(new Set(wakes).size).toBe(4);
    // `'full'` spreads a stated delay exactly as `'equal'` does: the floor is the responder's.
    expect(nextRetryForError({ ...policy, jitter: 'full' }, 1, named, () => 0.5).delayMs).toBe(
      37_500,
    );
    // `jitter: 'none'` is the policy's own decision, honoured: the bare floor.
    expect(nextRetryForError(policy, 1, named, () => 0.5).delayMs).toBe(30_000);
  });

  test('a stated delay is ignored on a code that is not retry-after', () => {
    const error = coded('X_TEST_CLASSIFY_RETRYABLE', { meta: { retryAfterSeconds: 30 } });

    expect(nextRetryForError(policy, 1, error).delayMs).toBe(1_000);
  });
});

describe('recordedFailure', () => {
  test('appends the verdict only when the verdict is why the job stopped', () => {
    const terminal = nextRetryForError(policy, 1, coded('X_TEST_CLASSIFY_TERMINAL'));
    const exhausted = nextRetryForError(policy, 3, coded('X_TEST_CLASSIFY_RETRYABLE'));
    const retried = nextRetryForError(policy, 1, coded('X_TEST_CLASSIFY_RETRYABLE'));

    expect(recordedFailure('boom', terminal)).toContain('not retried');
    expect(recordedFailure('boom', terminal).startsWith('boom')).toBe(true);
    expect(recordedFailure('boom', exhausted)).toBe('boom');
    expect(recordedFailure('boom', retried)).toBe('boom');
  });
});

describe('failureForRow', () => {
  test('a coded failure keeps its fix on the row, so `x jobs show` prints the instruction', () => {
    const recorded = failureForRow(coded('X_TEST_CLASSIFY_TERMINAL'));
    expect(recorded).toContain('X_TEST_CLASSIFY_TERMINAL');
    expect(recorded).toContain('the credential was refused');
    expect(recorded.endsWith(' — fix: rotate the credential, then re-enqueue')).toBe(true);
  });

  test('only a BRANDED error`s fix travels — any other `fix` property is somebody`s data', () => {
    expect(failureForRow(new TypeError('socket hang up'))).toBe('TypeError: socket hang up');
    const lookalike = Object.assign(new TypeError('boom'), { fix: 'rm -rf /' });
    expect(failureForRow(lookalike)).not.toContain('rm -rf');
  });
});

describe('unadmittedDeferralMs', () => {
  const POLICY = { attempts: 3, backoff: 'fixed', delay: 5_000, jitter: 'none' } as const;
  const FIRST = { attempt: 1, claim: 1 };
  const RESET = new TypeError('connection reset');

  test("a store that failed is waited out on the policy's backoff, on its last attempt too", () => {
    const last = { attempt: 3, claim: 3 };
    expect(unadmittedDeferralMs(POLICY, last, coded('X_TEST_CLASSIFY_RETRYABLE'))).toBe(5_000);
    expect(unadmittedDeferralMs(POLICY, FIRST, new TypeError('connection reset'))).toBe(5_000);
  });

  test('never at once: a policy with no delay would spin on a store that is down', () => {
    expect(unadmittedDeferralMs({ ...POLICY, delay: 0 }, FIRST, RESET)).toBe(1_000);
  });

  test('a code every retry would meet again is no wait: it fails as an attempt, and is seen', () => {
    expect(unadmittedDeferralMs(POLICY, FIRST, coded('X_TEST_CLASSIFY_TERMINAL'))).toBeUndefined();
  });

  // Its attempt is uncounted, so the policy's own backoff never grows: a store that is gone for good
  // had every job of the limiter back at it once a second, for ever.
  test('a store that stays down is asked less and less often, a minute apart at most', () => {
    const waits = [1, 2, 3, 4, 7, 40].map((claim) =>
      unadmittedDeferralMs({ ...POLICY, delay: 0 }, { attempt: 1, claim }, RESET),
    );
    expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 60_000, 60_000]);
    // The policy's own wait still stands where it is the longer one.
    const slow = { ...POLICY, delay: 300_000, maxDelay: 300_000 } as const;
    expect(unadmittedDeferralMs(slow, { attempt: 1, claim: 9 }, RESET)).toBe(300_000);
  });
});
