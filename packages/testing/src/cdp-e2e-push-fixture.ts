// The fake profile and the small helpers `cdp-e2e-push.test.ts` and `cdp-e2e-push-races.test.ts`
// share: registrations and versions as Chrome reports them, the calls a test reads back, a refusal
// read as its three fields, and an answer handed out by hand.

import { expect } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import type { Call } from './cdp-e2e-session-fake-fixture';

export const ORIGIN = 'http://app.test';

export const registration = (registrationId: string, scopeURL: string, isDeleted = false) => ({
  registrationId,
  scopeURL,
  isDeleted,
});

export const version = (versionId: string, registrationId: string, status: string) => ({
  versionId,
  registrationId,
  status,
});

/** A profile where only registration `3` is an active worker on the origin. */
export const MIXED = {
  registrations: [
    registration('0', `${ORIGIN}/`, true),
    registration('1', 'http://other.test/'),
    registration('2', `${ORIGIN}/drafts/`),
    registration('3', `${ORIGIN}/app/`),
    registration('4', `${ORIGIN}/x/?token=secret#frag`),
    // Malformed entries are skipped, never a registration named `undefined`.
    { scopeURL: `${ORIGIN}/` },
  ],
  versions: [
    version('10', '0', 'activated'),
    version('11', '1', 'activated'),
    version('12', '2', 'activating'),
    version('13', '3', 'activated'),
    { versionId: '14' },
  ],
};

export const pushes = (calls: readonly Call[]): Call[] =>
  calls.filter((call) => call.method === 'ServiceWorker.deliverPushMessage');

export const enables = (calls: readonly Call[]): Call[] =>
  calls.filter((call) => call.method === 'ServiceWorker.enable');

/** Every continuation queued so far runs: a timer of 0 fires after the microtasks before it. */
export const drained = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

export const refusal = async (
  pending: Promise<void>,
): Promise<{ code: string; cause: string; fix: string }> => {
  try {
    await pending;
  } catch (error) {
    if (!isUltimateError(error)) throw error;
    return { code: error.code, cause: String(error.cause), fix: String(error.fix) };
  }
  return expect.unreachable('the push was delivered');
};

/** One answer the test hands out by hand. */
export const held = (): { answered: Promise<void>; answer: () => void } => {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { answered: promise, answer: () => resolve() };
};
